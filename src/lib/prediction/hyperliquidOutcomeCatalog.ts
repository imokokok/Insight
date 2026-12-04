/** Read-only, paged discovery for Hyperliquid HIP-4 outcomes and templates. */

import {
  HYPERLIQUID_HIP4_INFO_URL,
  HYPERLIQUID_HIP4_MAINNET_INFO_URL,
  HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID,
} from './hyperliquidOutcomeGuard';

import type { HYPERLIQUID_HIP4_PROTOCOL_ID } from './hyperliquidOutcomeGuard';

type ProtocolId = typeof HYPERLIQUID_HIP4_PROTOCOL_ID | typeof HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID;
type JsonRecord = Record<string, unknown>;
type Fetcher = typeof fetch;
const MAX_OUTCOMES = 100_000;
const MAX_TEMPLATES = 500;
const MAX_PAGE_SIZE = 200;

export class HyperliquidOutcomeCatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HyperliquidOutcomeCatalogError';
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
      throw new HyperliquidOutcomeCatalogError('Hyperliquid HIP-4 catalog is unavailable.');
    const text = await response.text();
    if (text.length > 20_000_000)
      throw new HyperliquidOutcomeCatalogError('Hyperliquid HIP-4 response is too large.');
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new HyperliquidOutcomeCatalogError('Hyperliquid returned invalid HIP-4 JSON.');
    }
  } catch (error) {
    if (error instanceof HyperliquidOutcomeCatalogError) throw error;
    throw new HyperliquidOutcomeCatalogError('Hyperliquid HIP-4 catalog is unavailable.');
  } finally {
    clearTimeout(timeoutId);
  }
}

function descriptionFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const component of text.split('|')) {
    const separator = component.indexOf(':');
    if (separator <= 0) continue;
    const key = component.slice(0, separator).trim();
    const value = component.slice(separator + 1).trim();
    if (key.length > 64 || value.length > 512 || fields.has(key)) {
      throw new HyperliquidOutcomeCatalogError(
        'Hyperliquid returned ambiguous HIP-4 description fields.'
      );
    }
    fields.set(key, value);
  }
  return fields;
}

function validDateTime(value: string | undefined): boolean {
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

function validPositiveDecimal(value: string | undefined): boolean {
  return (
    value !== undefined &&
    value.length <= 64 &&
    /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value) &&
    compareDecimalText(value, '0') > 0
  );
}

function compareDecimalText(left: string, right: string): number {
  const [leftWhole, leftFraction = ''] = left.split('.');
  const [rightWhole, rightFraction = ''] = right.split('.');
  const scale = Math.max(leftFraction.length, rightFraction.length);
  const a =
    BigInt(leftWhole) * 10n ** BigInt(scale) +
    BigInt((leftFraction + '0'.repeat(scale)).slice(0, scale) || '0');
  const b =
    BigInt(rightWhole) * 10n ** BigInt(scale) +
    BigInt((rightFraction + '0'.repeat(scale)).slice(0, scale) || '0');
  return a === b ? 0 : a < b ? -1 : 1;
}

function priceClass(name: string, description: string): string {
  const fields = descriptionFields(description);
  const className = fields.get('class');
  if (
    className === 'priceBinary' &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(fields.get('underlying') ?? '') &&
    validDateTime(fields.get('expiry')) &&
    validPositiveDecimal(fields.get('targetPrice'))
  ) {
    return 'SUPPORTED_PRICE_BINARY';
  }
  if (className === 'priceBucket') {
    const pair = fields.get('priceThresholds')?.split(',');
    const index = fields.get('index');
    if (
      /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(fields.get('underlying') ?? '') &&
      validDateTime(fields.get('expiry')) &&
      pair?.length === 2 &&
      pair.every((value) => validPositiveDecimal(value)) &&
      compareDecimalText(pair[0]!, pair[1]!) < 0 &&
      index !== undefined &&
      /^[0-2]$/.test(index)
    ) {
      return 'SUPPORTED_PRICE_BUCKET';
    }
  }
  if (
    name === 'template:binaryPrice' &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(fields.get('perp') ?? '') &&
    validDateTime(fields.get('time')) &&
    validPositiveDecimal(fields.get('threshold')) &&
    /^(?:[1-9][0-9]*)$/.test(fields.get('seconds') ?? '') &&
    Number(fields.get('seconds')) <= 31_536_000 &&
    typeof fields.get('priceDescription') === 'string' &&
    fields.get('priceDescription')!.length > 0 &&
    fields.get('priceDescription')!.length <= 100
  ) {
    return 'SUPPORTED_TEMPLATE_BINARY_PRICE';
  }
  if (name.startsWith('template:')) return 'TEMPLATE_REVIEW_REQUIRED';
  return 'REVIEW_REQUIRED';
}

function templateRole(role: unknown): { kind: string; parent: string | null; sideNames: string[] } {
  if (role === 'question') return { kind: 'question', parent: null, sideNames: [] };
  if (
    isRecord(role) &&
    isRecord(role.standaloneOutcome) &&
    Array.isArray(role.standaloneOutcome.sideNames)
  ) {
    if (
      role.standaloneOutcome.sideNames.length > 10 ||
      !role.standaloneOutcome.sideNames.every(
        (item) => typeof item === 'string' && item.length <= 100
      )
    ) {
      throw new HyperliquidOutcomeCatalogError(
        'Hyperliquid returned invalid standalone-outcome side names.'
      );
    }
    const sideNames = role.standaloneOutcome.sideNames as string[];
    return { kind: 'standaloneOutcome', parent: null, sideNames };
  }
  if (
    isRecord(role) &&
    isRecord(role.questionOutcome) &&
    typeof role.questionOutcome.parent === 'string'
  ) {
    return {
      kind: 'questionOutcome',
      parent: role.questionOutcome.parent.slice(0, 100),
      sideNames: [],
    };
  }
  throw new HyperliquidOutcomeCatalogError(
    'Hyperliquid returned an unsupported outcome-template role.'
  );
}

function parseTemplates(value: unknown) {
  if (!Array.isArray(value) || value.length > MAX_TEMPLATES) {
    throw new HyperliquidOutcomeCatalogError(
      'Hyperliquid returned invalid HIP-4 outcome templates.'
    );
  }
  const ids = new Set<string>();
  return value.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(entry.id) ||
      typeof entry.name !== 'string' ||
      typeof entry.description !== 'string' ||
      entry.name.length > 400 ||
      entry.description.length > 20_000 ||
      !Array.isArray(entry.keywords) ||
      entry.keywords.length > 200
    ) {
      throw new HyperliquidOutcomeCatalogError(
        'Hyperliquid returned invalid HIP-4 template metadata.'
      );
    }
    if (ids.has(entry.id))
      throw new HyperliquidOutcomeCatalogError(
        'Hyperliquid returned duplicate HIP-4 template ids.'
      );
    ids.add(entry.id);
    const keywords = entry.keywords.map((item) => {
      if (
        !Array.isArray(item) ||
        item.length !== 2 ||
        typeof item[0] !== 'string' ||
        typeof item[1] !== 'string' ||
        item[0].length > 100 ||
        item[1].length > 100
      ) {
        throw new HyperliquidOutcomeCatalogError(
          'Hyperliquid returned invalid HIP-4 template keywords.'
        );
      }
      return { name: item[0], type: item[1] };
    });
    return {
      id: entry.id,
      role: templateRole(entry.role),
      name: entry.name,
      description: entry.description,
      keywords,
      support:
        entry.id === 'binaryPrice'
          ? ('SUPPORTED_WITH_REVIEW' as const)
          : ('REVIEW_REQUIRED' as const),
    };
  });
}

export async function listHyperliquidOutcomeCatalog(input: {
  protocolId: ProtocolId;
  offset: number;
  limit: number;
  search?: string;
  fetcher?: Fetcher;
  now?: () => number;
  signal?: AbortSignal;
}) {
  if (
    !Number.isSafeInteger(input.offset) ||
    input.offset < 0 ||
    input.offset > MAX_OUTCOMES ||
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > MAX_PAGE_SIZE
  ) {
    throw new HyperliquidOutcomeCatalogError(
      'HIP-4 catalog pagination is outside the supported bounds.'
    );
  }
  const search = input.search?.trim().toLocaleLowerCase('en-US') ?? '';
  if (search.length > 64)
    throw new HyperliquidOutcomeCatalogError('search must be at most 64 characters.');
  const fetcher = input.fetcher ?? fetch;
  const [metadataValue, templateValue] = await Promise.all([
    info({ type: 'outcomeMeta' }, input.protocolId, fetcher, input.signal),
    info({ type: 'outcomeTemplates' }, input.protocolId, fetcher, input.signal),
  ]);
  if (
    !isRecord(metadataValue) ||
    !Array.isArray(metadataValue.outcomes) ||
    metadataValue.outcomes.length > MAX_OUTCOMES
  ) {
    throw new HyperliquidOutcomeCatalogError(
      'Hyperliquid returned invalid HIP-4 outcome metadata.'
    );
  }
  const ids = new Set<number>();
  const outcomes = metadataValue.outcomes.map((entry) => {
    if (
      !isRecord(entry) ||
      !Number.isSafeInteger(entry.outcome) ||
      Number(entry.outcome) < 1 ||
      Number(entry.outcome) > 1_000_000_000 ||
      typeof entry.name !== 'string' ||
      entry.name.length > 200 ||
      typeof entry.description !== 'string' ||
      entry.description.length > 2_000 ||
      !Array.isArray(entry.sideSpecs) ||
      entry.sideSpecs.length > 10
    ) {
      throw new HyperliquidOutcomeCatalogError(
        'Hyperliquid returned invalid HIP-4 outcome fields.'
      );
    }
    const outcome = Number(entry.outcome);
    if (ids.has(outcome))
      throw new HyperliquidOutcomeCatalogError('Hyperliquid returned duplicate HIP-4 outcome ids.');
    ids.add(outcome);
    const sideNames = entry.sideSpecs.map((side) => {
      if (!isRecord(side) || typeof side.name !== 'string' || side.name.length > 100) {
        throw new HyperliquidOutcomeCatalogError(
          'Hyperliquid returned invalid HIP-4 side metadata.'
        );
      }
      return side.name;
    });
    const name = entry.name.slice(0, 200);
    const description = entry.description;
    return {
      outcomeId: outcome,
      name,
      description,
      templateId: name.startsWith('template:') ? name.slice('template:'.length) : null,
      supportClass: priceClass(name, description),
      sideNames,
      sideAssets: sideNames.map((sideName, sideIndex) => ({
        sideIndex,
        sideName,
        assetId: 100_000_000 + 10 * outcome + sideIndex,
      })),
    };
  });
  const templates = parseTemplates(templateValue);
  const filtered = search
    ? outcomes.filter((outcome) =>
        `${outcome.name} ${outcome.description}`.toLocaleLowerCase('en-US').includes(search)
      )
    : outcomes;
  const nowMs = (input.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0)
    throw new HyperliquidOutcomeCatalogError('Observation time is invalid.');
  const network =
    input.protocolId === HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID
      ? 'hyperliquid:mainnet'
      : 'hyperliquid:testnet';
  return {
    schema: 'insight.hyperliquid-hip4-outcome-catalog.v1' as const,
    protocolId: input.protocolId,
    network,
    status: 'DISCOVERY_ONLY' as const,
    observedAt: new Date(nowMs).toISOString(),
    pagination: {
      offset: input.offset,
      limit: input.limit,
      total: filtered.length,
      hasMore: input.offset + input.limit < filtered.length,
    },
    outcomes: filtered.slice(input.offset, input.offset + input.limit),
    templates,
    caveats: [
      'Outcome quotes are not included in the catalog; request the separate guard for bounded selected-network order-book context.',
      'Template text and event rules are venue metadata. They are not independently verified or approved by Insight.',
      'Supported price classes are eligible for structured parsing only; they remain subject to settlement-source review and are not execution approval.',
    ],
  };
}
