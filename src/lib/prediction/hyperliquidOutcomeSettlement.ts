/** Same-venue HIP-4 settlement cross-checks; this does not independently verify the oracle. */

import {
  HYPERLIQUID_HIP4_INFO_URL,
  HYPERLIQUID_HIP4_MAINNET_INFO_URL,
  HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID,
} from './hyperliquidOutcomeGuard';

import type { HYPERLIQUID_HIP4_PROTOCOL_ID } from './hyperliquidOutcomeGuard';

type ProtocolId = typeof HYPERLIQUID_HIP4_PROTOCOL_ID | typeof HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID;
type JsonRecord = Record<string, unknown>;
type Fetcher = typeof fetch;
type SettlementStatus = 'RULE_CROSSCHECKED' | 'MISMATCH' | 'VENUE_REPORTED_ONLY' | 'NOT_SETTLED';

export class HyperliquidOutcomeSettlementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HyperliquidOutcomeSettlementError';
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function infoUrl(protocolId: ProtocolId): string {
  return protocolId === HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID
    ? HYPERLIQUID_HIP4_MAINNET_INFO_URL
    : HYPERLIQUID_HIP4_INFO_URL;
}

async function info(
  body: JsonRecord,
  protocolId: ProtocolId,
  fetcher: Fetcher,
  signal?: AbortSignal
): Promise<unknown> {
  const timeout = new AbortController();
  const timeoutId = setTimeout(() => timeout.abort(), 8_000);
  try {
    const response = await fetcher(infoUrl(protocolId), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
    });
    if (!response.ok)
      throw new HyperliquidOutcomeSettlementError(
        'Hyperliquid HIP-4 settlement evidence is unavailable.'
      );
    const text = await response.text();
    if (text.length > 2_000_000)
      throw new HyperliquidOutcomeSettlementError(
        'Hyperliquid HIP-4 settlement response is too large.'
      );
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new HyperliquidOutcomeSettlementError(
        'Hyperliquid returned invalid HIP-4 settlement JSON.'
      );
    }
  } catch (error) {
    if (error instanceof HyperliquidOutcomeSettlementError) throw error;
    throw new HyperliquidOutcomeSettlementError(
      'Hyperliquid HIP-4 settlement evidence is unavailable.'
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

function decimalParts(value: unknown, field: string): { coefficient: bigint; scale: number } {
  if (
    typeof value !== 'string' ||
    value.length > 64 ||
    !/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value)
  ) {
    throw new HyperliquidOutcomeSettlementError(`Hyperliquid returned an invalid ${field}.`);
  }
  const [whole, fraction = ''] = value.split('.');
  return { coefficient: BigInt(`${whole}${fraction}`), scale: fraction.length };
}

function compareDecimals(left: unknown, right: unknown, field: string): number {
  const a = decimalParts(left, field);
  const b = decimalParts(right, field);
  const scale = Math.max(a.scale, b.scale);
  const delta =
    a.coefficient * 10n ** BigInt(scale - a.scale) - b.coefficient * 10n ** BigInt(scale - b.scale);
  return delta === 0n ? 0 : delta < 0n ? -1 : 1;
}

function descriptionFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const component of text.split('|')) {
    const separator = component.indexOf(':');
    if (separator <= 0) continue;
    const key = component.slice(0, separator).trim();
    const value = component.slice(separator + 1).trim();
    if (fields.has(key) || key.length > 64 || value.length > 512) {
      throw new HyperliquidOutcomeSettlementError(
        'HIP-4 description contains duplicate or oversized fields.'
      );
    }
    fields.set(key, value);
  }
  return fields;
}

function settlementPrice(details: unknown): string | null {
  if (typeof details !== 'string' || details.length > 2_000) return null;
  for (const item of details.split('|')) {
    const separator = item.indexOf(':');
    if (separator > 0 && item.slice(0, separator).trim() === 'price')
      return item.slice(separator + 1).trim();
  }
  return null;
}

function validPriceText(value: string | null | undefined): value is string {
  return (
    value !== null &&
    value !== undefined &&
    value.length <= 64 &&
    /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value)
  );
}

function validExpiry(value: string | undefined): boolean {
  if (value === undefined || !/^\d{8}-\d{4}$/.test(value)) return false;
  const [year, month, day, hour, minute] = [
    Number(value.slice(0, 4)),
    Number(value.slice(4, 6)),
    Number(value.slice(6, 8)),
    Number(value.slice(9, 11)),
    Number(value.slice(11, 13)),
  ];
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute
  );
}

function outcomeSideNames(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 10) return null;
  const names: string[] = [];
  for (const side of value) {
    if (!isRecord(side) || typeof side.name !== 'string' || side.name.length > 100) return null;
    names.push(side.name);
  }
  return names;
}

function expectedYesFraction(description: string, price: string): '0' | '1' | null {
  const fields = descriptionFields(description);
  if (fields.get('class') === 'priceBinary') {
    const threshold = fields.get('targetPrice');
    if (
      !validPriceText(price) ||
      !validPriceText(threshold) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(fields.get('underlying') ?? '') ||
      !validExpiry(fields.get('expiry'))
    )
      return null;
    return compareDecimals(price, threshold, 'price') > 0 ? '1' : '0';
  }
  if (fields.get('class') === 'priceBucket') {
    const pair = fields.get('priceThresholds')?.split(',');
    const index = fields.get('index');
    if (
      !validPriceText(price) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(fields.get('underlying') ?? '') ||
      !validExpiry(fields.get('expiry')) ||
      pair?.length !== 2 ||
      !validPriceText(pair[0]) ||
      !validPriceText(pair[1]) ||
      compareDecimals(pair[0], pair[1], 'priceThresholds') >= 0 ||
      index === undefined ||
      !/^[0-2]$/.test(index)
    )
      return null;
    const lower = compareDecimals(price, pair[0], 'priceThresholds.lower');
    const upper = compareDecimals(price, pair[1], 'priceThresholds.upper');
    const inBucket =
      index === '0' ? lower < 0 : index === '1' ? lower >= 0 && upper < 0 : upper >= 0;
    return inBucket ? '1' : '0';
  }
  return null;
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined)
      throw new HyperliquidOutcomeSettlementError('Assessment contains a non-JSON value.');
    return encoded;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',')}}`;
}

async function sha256(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return `0x${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** Compare venue settlement to the current metadata and the documented recurring price rule. */
export async function verifyHyperliquidOutcomeSettlement(input: {
  protocolId: ProtocolId;
  outcomeId: number;
  fetcher?: Fetcher;
  now?: () => number;
  signal?: AbortSignal;
}) {
  if (
    !Number.isSafeInteger(input.outcomeId) ||
    input.outcomeId < 1 ||
    input.outcomeId > 1_000_000_000
  ) {
    throw new HyperliquidOutcomeSettlementError(
      'outcomeId must be a positive Hyperliquid outcome id.'
    );
  }
  const fetcher = input.fetcher ?? fetch;
  const [settledValue, metadataValue] = await Promise.all([
    info(
      { type: 'settledOutcome', outcome: input.outcomeId },
      input.protocolId,
      fetcher,
      input.signal
    ),
    info({ type: 'outcomeMeta' }, input.protocolId, fetcher, input.signal),
  ]);
  if (
    !isRecord(metadataValue) ||
    !Array.isArray(metadataValue.outcomes) ||
    metadataValue.outcomes.length > 100_000
  ) {
    throw new HyperliquidOutcomeSettlementError(
      'Hyperliquid returned invalid HIP-4 outcome metadata.'
    );
  }
  const current = metadataValue.outcomes.find(
    (entry) => isRecord(entry) && Number(entry.outcome) === input.outcomeId
  );
  const nowMs = (input.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0)
    throw new HyperliquidOutcomeSettlementError('Observation time is invalid.');
  if (settledValue !== null && !isRecord(settledValue)) {
    throw new HyperliquidOutcomeSettlementError(
      'Hyperliquid returned an invalid settled-outcome response.'
    );
  }

  let status: SettlementStatus = 'NOT_SETTLED';
  let match: {
    status: SettlementStatus;
    expectedYesFraction: string | null;
    observedYesFraction: string | null;
    price: string | null;
    reason: string;
  } = {
    status,
    expectedYesFraction: null,
    observedYesFraction: null,
    price: null,
    reason: 'Hyperliquid did not return a settled-outcome record.',
  };
  let venue: {
    name: string | null;
    description: string | null;
    settleFraction: string | null;
    details: string | null;
  } | null = null;
  let metadataMatched = false;
  if (isRecord(settledValue)) {
    if (
      !isRecord(settledValue.spec) ||
      Number(settledValue.spec.outcome) !== input.outcomeId ||
      typeof settledValue.spec.name !== 'string' ||
      typeof settledValue.spec.description !== 'string' ||
      typeof settledValue.settleFraction !== 'string' ||
      settledValue.settleFraction.length > 64
    ) {
      throw new HyperliquidOutcomeSettlementError(
        'Hyperliquid returned incomplete settled-outcome fields.'
      );
    }
    venue = {
      name: settledValue.spec.name.slice(0, 200),
      description: settledValue.spec.description.slice(0, 2_000),
      settleFraction: settledValue.settleFraction,
      details:
        typeof settledValue.details === 'string' ? settledValue.details.slice(0, 2_000) : null,
    };
    const sideNames = outcomeSideNames(settledValue.spec.sideSpecs);
    metadataMatched =
      isRecord(current) &&
      current.name === settledValue.spec.name &&
      current.description === settledValue.spec.description &&
      JSON.stringify(outcomeSideNames(current.sideSpecs)) === JSON.stringify(sideNames);
    if (!metadataMatched) {
      status = 'MISMATCH';
      match = {
        status,
        expectedYesFraction: null,
        observedYesFraction: venue.settleFraction,
        price: settlementPrice(settledValue.details),
        reason: 'Settled-outcome spec does not match current outcome metadata.',
      };
    } else {
      const price = settlementPrice(settledValue.details);
      const expected = price === null ? null : expectedYesFraction(venue.description!, price);
      if (expected === null || price === null) {
        status = 'VENUE_REPORTED_ONLY';
        match = {
          status,
          expectedYesFraction: null,
          observedYesFraction: venue.settleFraction,
          price,
          reason:
            'No documented recurring price rule and price detail were available for an arithmetic cross-check.',
        };
      } else {
        const fractionComparison = compareDecimals(
          venue.settleFraction,
          expected,
          'settleFraction'
        );
        const fractionInRange =
          compareDecimals(venue.settleFraction, '0', 'settleFraction') >= 0 &&
          compareDecimals(venue.settleFraction, '1', 'settleFraction') <= 0;
        status = fractionInRange && fractionComparison === 0 ? 'RULE_CROSSCHECKED' : 'MISMATCH';
        match = {
          status,
          expectedYesFraction: expected,
          observedYesFraction: venue.settleFraction,
          price,
          reason:
            status === 'RULE_CROSSCHECKED'
              ? 'Venue-reported price details and settleFraction are arithmetically consistent with the documented recurring price rule.'
              : 'Venue-reported settleFraction does not match the documented recurring price rule applied to its price detail.',
        };
      }
    }
  }
  const network =
    input.protocolId === HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID
      ? 'hyperliquid:mainnet'
      : 'hyperliquid:testnet';
  const assessment = {
    schema: 'insight.hyperliquid-hip4-settlement-assessment.v1',
    protocolId: input.protocolId,
    network,
    outcomeId: input.outcomeId,
    status,
    independence: 'same_venue' as const,
    metadataMatched,
    market:
      isRecord(current) && typeof current.description === 'string'
        ? {
            name: typeof current.name === 'string' ? current.name.slice(0, 200) : null,
            description: current.description.slice(0, 2_000),
          }
        : null,
    venue,
    ruleCheck: match,
  };
  const digest = await sha256(assessment);
  return {
    ...assessment,
    observedAt: new Date(nowMs).toISOString(),
    digest: { algorithm: 'sha256' as const, digest },
    caveats: [
      'Hyperliquid Info API supplied both settledOutcome and outcomeMeta; this same-venue arithmetic cross-check is not independent oracle or event-source verification.',
      'A digest lets PriorSeal bind the exact assessment bytes but does not authenticate their source or re-run this verifier.',
      'Generic template and event outcomes remain venue-reported only until their specified source and resolution procedure are checked independently.',
    ],
  };
}
