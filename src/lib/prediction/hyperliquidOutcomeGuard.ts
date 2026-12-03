/** Read-only HIP-4 outcome-market guard for Hyperliquid testnet.
 * The current Info API documents outcomeMeta as testnet-only. This module
 * supports the machine-readable binary price template only; it does not
 * interpret free-form event prose or call a price quote a true probability.
 */

import { z } from 'zod';

export const HYPERLIQUID_HIP4_PROTOCOL_ID = 'hyperliquid-hip4-outcomes-testnet' as const;
export const HYPERLIQUID_HIP4_INFO_URL = 'https://api.hyperliquid-testnet.xyz/info' as const;

export const HyperliquidOutcomeGuardInputSchema = z.object({
  protocolId: z.literal(HYPERLIQUID_HIP4_PROTOCOL_ID),
  outcomeId: z.coerce.number().int().positive().max(1_000_000_000),
  action: z.enum(['buy_yes', 'buy_no', 'sell_yes', 'sell_no']),
});
export type HyperliquidOutcomeGuardInput = z.infer<typeof HyperliquidOutcomeGuardInputSchema>;
export const HyperliquidOutcomeExactOrderInputSchema = z
  .object({
    guard: HyperliquidOutcomeGuardInputSchema,
    order: z
      .object({
        limitPrice: z
          .string()
          .regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/)
          .max(32),
        size: z
          .string()
          .regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/)
          .max(32),
        clientOrderId: z.string().regex(/^0x[0-9a-fA-F]{32}$/),
        maxNotionalUsd: z.number().finite().positive().max(1_000_000_000),
        maxPriceImpactBps: z.number().finite().min(0).max(10_000),
        expiresAfterSeconds: z.number().int().min(5).max(120).default(30),
      })
      .strict(),
  })
  .strict();
export type HyperliquidOutcomeExactOrderInput = z.infer<
  typeof HyperliquidOutcomeExactOrderInputSchema
>;
export type HyperliquidOutcomeGuardVerdict = 'ALLOW' | 'CAUTION' | 'BLOCK';

type RecordValue = Record<string, unknown>;
type Fetcher = typeof fetch;

export interface HyperliquidOutcomeGuardResult {
  schema: 'insight.hyperliquid-hip4-outcome-guard.v1';
  verdict: HyperliquidOutcomeGuardVerdict;
  protocolId: typeof HYPERLIQUID_HIP4_PROTOCOL_ID;
  action: HyperliquidOutcomeGuardInput['action'];
  evaluatedAt: string;
  scope: {
    venue: 'hyperliquid';
    network: 'hyperliquid:testnet';
    transactionAuthority: 'none';
    valuation: 'venue_implied_quote_not_true_probability';
  };
  market: {
    outcomeId: number;
    name: string;
    description: string;
    templateClass: string | null;
    underlying: string | null;
    expiry: string | null;
    expiryAt: string | null;
    targetPrice: number | null;
    sideNames: string[];
    yesAssetId: number | null;
    noAssetId: number | null;
  };
  quotes: {
    yesBid: number | null;
    yesAsk: number | null;
    yesMid: number | null;
    noBid: number | null;
    noAsk: number | null;
    noMid: number | null;
    selectedSideAsk: number | null;
    selectedSideBid: number | null;
    selectedSideMid: number | null;
    selectedSideAssetId: number | null;
    yesObservedAt: string | null;
    noObservedAt: string | null;
    observedAt: string | null;
    source: 'hyperliquid-info-l2Book' | null;
  };
  checks: Array<{ id: string; status: 'pass' | 'caution' | 'block'; detail: string }>;
  reasons: string[];
  next: { execution: 'not_performed'; priorSeal: string };
}

export class HyperliquidOutcomeGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HyperliquidOutcomeGuardError';
  }
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown, field: string, minimum = 0): number {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(parsed) || parsed < minimum)
    throw new HyperliquidOutcomeGuardError(`Hyperliquid returned invalid ${field}.`);
  return parsed;
}

async function info(body: RecordValue, fetcher: Fetcher, signal?: AbortSignal): Promise<unknown> {
  const timeout = new AbortController();
  const timeoutId = setTimeout(() => timeout.abort(), 8_000);
  try {
    const response = await fetcher(HYPERLIQUID_HIP4_INFO_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
    });
    if (!response.ok)
      throw new HyperliquidOutcomeGuardError('Hyperliquid HIP-4 testnet evidence is unavailable.');
    return await response.json();
  } catch (error) {
    if (error instanceof HyperliquidOutcomeGuardError) throw error;
    throw new HyperliquidOutcomeGuardError('Hyperliquid HIP-4 testnet evidence is unavailable.');
  } finally {
    clearTimeout(timeoutId);
  }
}

function parseDescription(description: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const item of description.split('|')) {
    const separator = item.indexOf(':');
    if (separator <= 0) continue;
    const key = item.slice(0, separator).trim();
    const value = item.slice(separator + 1).trim();
    if (/^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(key) && value.length <= 300) {
      if (values.has(key))
        throw new HyperliquidOutcomeGuardError(`Hyperliquid outcome metadata repeats ${key}.`);
      values.set(key, value);
    }
  }
  return values;
}

function decimalParts(value: string | number): { coefficient: bigint; scale: number } {
  const match = /^(?:([0-9]+)(?:\.([0-9]*))?|\.([0-9]+))(?:[eE]([+-]?[0-9]+))?$/.exec(
    String(value)
  );
  if (!match)
    throw new HyperliquidOutcomeGuardError(
      'A decimal value is invalid for the HIP-4 notional check.'
    );
  const whole = match[1] ?? '0';
  const fraction = match[2] ?? match[3] ?? '';
  const exponent = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(exponent))
    throw new HyperliquidOutcomeGuardError(
      'A decimal exponent is invalid for the HIP-4 notional check.'
    );
  let coefficient = BigInt(`${whole}${fraction}` || '0');
  let scale = fraction.length - exponent;
  if (scale < 0) {
    coefficient *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { coefficient, scale };
}

function compareProductToLimit(left: string, right: string, limit: number): number {
  const leftParts = decimalParts(left);
  const rightParts = decimalParts(right);
  const limitParts = decimalParts(limit);
  const product = {
    coefficient: leftParts.coefficient * rightParts.coefficient,
    scale: leftParts.scale + rightParts.scale,
  };
  const scale = Math.max(product.scale, limitParts.scale);
  const difference =
    product.coefficient * 10n ** BigInt(scale - product.scale) -
    limitParts.coefficient * 10n ** BigInt(scale - limitParts.scale);
  return difference === 0n ? 0 : difference < 0n ? -1 : 1;
}

function expiryMillis(value: string | undefined): number | null {
  if (!value || !/^\d{8}-\d{4}$/.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const hour = Number(value.slice(9, 11));
  const minute = Number(value.slice(11, 13));
  const timestamp = Date.UTC(year, month - 1, day, hour, minute);
  const date = new Date(timestamp);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute
  )
    return null;
  return timestamp;
}

function bestLevel(levels: unknown, field: string): { price: number; size: number } | null {
  if (!Array.isArray(levels) || levels.length === 0) return null;
  const level = levels[0];
  if (!isRecord(level))
    throw new HyperliquidOutcomeGuardError(`Hyperliquid returned invalid ${field}.`);
  const price = finite(level.px, `${field}.px`);
  const size = finite(level.sz, `${field}.sz`);
  if (price > 1 || size <= 0)
    throw new HyperliquidOutcomeGuardError(`Hyperliquid returned out-of-range ${field}.`);
  return { price, size };
}

function parseSideBook(
  value: unknown,
  coin: string,
  side: string
): {
  bid: { price: number; size: number } | null;
  ask: { price: number; size: number } | null;
  time: number;
} {
  if (
    !isRecord(value) ||
    value.coin !== coin ||
    !Array.isArray(value.levels) ||
    value.levels.length !== 2
  ) {
    throw new HyperliquidOutcomeGuardError(`Hyperliquid returned invalid ${side} HIP-4 book data.`);
  }
  return {
    bid: bestLevel(value.levels[0], `${side}Bid`),
    ask: bestLevel(value.levels[1], `${side}Ask`),
    time: finite(value.time, `${side}.time`, 1),
  };
}

function unsupportedOutcomeResult(
  input: HyperliquidOutcomeGuardInput,
  evaluatedAtMs: number,
  market: HyperliquidOutcomeGuardResult['market']
): HyperliquidOutcomeGuardResult {
  return {
    schema: 'insight.hyperliquid-hip4-outcome-guard.v1',
    verdict: 'BLOCK',
    protocolId: HYPERLIQUID_HIP4_PROTOCOL_ID,
    action: input.action,
    evaluatedAt: new Date(evaluatedAtMs).toISOString(),
    scope: {
      venue: 'hyperliquid',
      network: 'hyperliquid:testnet',
      transactionAuthority: 'none',
      valuation: 'venue_implied_quote_not_true_probability',
    },
    market,
    quotes: {
      yesBid: null,
      yesAsk: null,
      yesMid: null,
      noBid: null,
      noAsk: null,
      noMid: null,
      selectedSideAsk: null,
      selectedSideBid: null,
      selectedSideMid: null,
      selectedSideAssetId: null,
      yesObservedAt: null,
      noObservedAt: null,
      observedAt: null,
      source: null,
    },
    checks: [
      {
        id: 'template-review',
        status: 'block',
        detail:
          'Only machine-readable binary price outcomes with reviewed underlying, expiry, and target price are supported.',
      },
    ],
    reasons: ['HIP-4 outcome template is not in the reviewed binary price profile.'],
    next: {
      execution: 'not_performed',
      priorSeal: 'Do not create an execution authorization for an unsupported template.',
    },
  };
}

async function assessSupportedOutcomeBooks(
  input: HyperliquidOutcomeGuardInput,
  evaluatedAtMs: number,
  market: HyperliquidOutcomeGuardResult['market'],
  yesEncoding: number,
  noEncoding: number,
  yesAssetId: number,
  noAssetId: number,
  fetcher: Fetcher,
  signal?: AbortSignal
): Promise<HyperliquidOutcomeGuardResult> {
  const [yesBookValue, noBookValue] = await Promise.all([
    info({ type: 'l2Book', coin: `#${yesEncoding}` }, fetcher, signal),
    info({ type: 'l2Book', coin: `#${noEncoding}` }, fetcher, signal),
  ]);
  const yesBook = parseSideBook(yesBookValue, `#${yesEncoding}`, 'Yes');
  const noBook = parseSideBook(noBookValue, `#${noEncoding}`, 'No');
  const selectedSideName = input.action.endsWith('_yes') ? 'yes' : 'no';
  const selectedBook = selectedSideName === 'yes' ? yesBook : noBook;
  const selectedSideAssetId = selectedSideName === 'yes' ? yesAssetId : noAssetId;
  const checks: HyperliquidOutcomeGuardResult['checks'] = [
    {
      id: 'template-review',
      status: 'pass',
      detail:
        'The metadata is a binary price outcome with a machine-readable underlying, expiry, and target price.',
    },
  ];
  const reasons: string[] = [];
  const bookAgeMs = evaluatedAtMs - selectedBook.time;
  if (bookAgeMs < -60_000 || bookAgeMs > 15_000) {
    checks.push({
      id: 'quote-freshness',
      status: 'block',
      detail: 'The HIP-4 outcome book is stale or has a future timestamp.',
    });
    reasons.push('Outcome quote is outside the 15-second freshness window.');
  } else {
    checks.push({
      id: 'quote-freshness',
      status: 'pass',
      detail: 'The HIP-4 outcome book is within the 15-second freshness window.',
    });
  }
  if (!selectedBook.bid || !selectedBook.ask || selectedBook.bid.price >= selectedBook.ask.price) {
    checks.push({
      id: 'quote-integrity',
      status: 'block',
      detail: 'A two-sided, uncrossed book for the selected outcome side is required.',
    });
    reasons.push('Outcome book has no valid two-sided quote.');
  } else {
    checks.push({
      id: 'quote-integrity',
      status: 'pass',
      detail: 'The selected outcome-side quote is in range and the book is uncrossed.',
    });
  }
  const yesMid = yesBook.bid && yesBook.ask ? (yesBook.bid.price + yesBook.ask.price) / 2 : null;
  const noMid = noBook.bid && noBook.ask ? (noBook.bid.price + noBook.ask.price) / 2 : null;
  const selectedSideBid = selectedBook.bid?.price ?? null;
  const selectedSideAsk = selectedBook.ask?.price ?? null;
  const selectedSideMid =
    selectedBook.bid && selectedBook.ask
      ? (selectedBook.bid.price + selectedBook.ask.price) / 2
      : null;
  if (market.expiryAt !== null && Date.parse(market.expiryAt) <= evaluatedAtMs) {
    checks.push({ id: 'lifecycle', status: 'block', detail: 'The outcome expiry has passed.' });
    reasons.push('Outcome is expired.');
  } else {
    checks.push({
      id: 'lifecycle',
      status: 'pass',
      detail: 'The outcome expiry is in the future.',
    });
  }
  checks.push({
    id: 'settlement-source',
    status: 'caution',
    detail:
      'This priceBinary template settles from the specified HyperCore underlying perp mark at expiry; no independent settlement-source verification is performed here.',
  });
  checks.push({
    id: 'network',
    status: 'caution',
    detail:
      'Outcome metadata and trading are currently exposed as testnet-only by the documented Info API.',
  });
  reasons.push(
    'Displayed outcome prices are venue-implied quotes, not a calibrated real-world probability or prediction by Insight.'
  );
  const verdict: HyperliquidOutcomeGuardVerdict = checks.some((check) => check.status === 'block')
    ? 'BLOCK'
    : 'CAUTION';
  return {
    schema: 'insight.hyperliquid-hip4-outcome-guard.v1',
    verdict,
    protocolId: HYPERLIQUID_HIP4_PROTOCOL_ID,
    action: input.action,
    evaluatedAt: new Date(evaluatedAtMs).toISOString(),
    scope: {
      venue: 'hyperliquid',
      network: 'hyperliquid:testnet',
      transactionAuthority: 'none',
      valuation: 'venue_implied_quote_not_true_probability',
    },
    market,
    quotes: {
      yesBid: yesBook.bid?.price ?? null,
      yesAsk: yesBook.ask?.price ?? null,
      yesMid,
      noBid: noBook.bid?.price ?? null,
      noAsk: noBook.ask?.price ?? null,
      noMid,
      selectedSideAsk,
      selectedSideBid,
      selectedSideMid,
      selectedSideAssetId,
      yesObservedAt: new Date(yesBook.time).toISOString(),
      noObservedAt: new Date(noBook.time).toISOString(),
      observedAt: new Date(selectedBook.time).toISOString(),
      source: 'hyperliquid-info-l2Book',
    },
    checks,
    reasons,
    next: {
      execution: 'not_performed',
      priorSeal:
        'Bind any later testnet order to its exact user authorization and observe it through the venue Info API.',
    },
  };
}

export async function assessHyperliquidOutcomeGuard(
  rawInput: HyperliquidOutcomeGuardInput,
  dependencies: { fetcher?: Fetcher; now?: () => number; signal?: AbortSignal } = {}
): Promise<HyperliquidOutcomeGuardResult> {
  const input = HyperliquidOutcomeGuardInputSchema.parse(rawInput);
  const fetcher = dependencies.fetcher ?? fetch;
  const evaluatedAtMs = (dependencies.now ?? Date.now)();
  const metadata = await info({ type: 'outcomeMeta' }, fetcher, dependencies.signal);
  if (
    !isRecord(metadata) ||
    !Array.isArray(metadata.outcomes) ||
    metadata.outcomes.length > 100_000
  ) {
    throw new HyperliquidOutcomeGuardError('Hyperliquid returned invalid HIP-4 outcome metadata.');
  }
  const rawMarket = metadata.outcomes.find(
    (entry) => isRecord(entry) && Number(entry.outcome) === input.outcomeId
  );
  if (!isRecord(rawMarket))
    throw new HyperliquidOutcomeGuardError('Requested HIP-4 outcome was not found on testnet.');
  if (
    typeof rawMarket.description !== 'string' ||
    rawMarket.description.length > 2_000 ||
    !Array.isArray(rawMarket.sideSpecs)
  ) {
    throw new HyperliquidOutcomeGuardError(
      'Hyperliquid returned incomplete HIP-4 outcome metadata.'
    );
  }
  const description = parseDescription(rawMarket.description);
  const templateClass = description.get('class') ?? null;
  const underlying = description.get('underlying') ?? null;
  const expiry = description.get('expiry') ?? null;
  const expiryAtMs = expiryMillis(expiry ?? undefined);
  const targetPriceRaw = description.get('targetPrice');
  const targetPrice =
    targetPriceRaw === undefined ? null : finite(targetPriceRaw, 'targetPrice', Number.MIN_VALUE);
  const sideNames = rawMarket.sideSpecs
    .slice(0, 4)
    .map((entry) => (isRecord(entry) && typeof entry.name === 'string' ? entry.name : ''));
  const yesIndex = sideNames.findIndex((name) => name.toLowerCase() === 'yes');
  const noIndex = sideNames.findIndex((name) => name.toLowerCase() === 'no');
  const supported =
    templateClass === 'priceBinary' &&
    underlying !== null &&
    expiryAtMs !== null &&
    targetPrice !== null &&
    sideNames.length === 2 &&
    yesIndex >= 0 &&
    noIndex >= 0;
  const yesEncoding = 10 * input.outcomeId + yesIndex;
  const noEncoding = 10 * input.outcomeId + noIndex;
  const yesAssetId = yesIndex >= 0 ? 100_000_000 + yesEncoding : null;
  const noAssetId = noIndex >= 0 ? 100_000_000 + noEncoding : null;
  const market: HyperliquidOutcomeGuardResult['market'] = {
    outcomeId: input.outcomeId,
    name: typeof rawMarket.name === 'string' ? rawMarket.name.slice(0, 160) : 'Unnamed outcome',
    description: rawMarket.description,
    templateClass,
    underlying,
    expiry,
    expiryAt: expiryAtMs === null ? null : new Date(expiryAtMs).toISOString(),
    targetPrice,
    sideNames,
    yesAssetId,
    noAssetId,
  };
  if (!supported) return unsupportedOutcomeResult(input, evaluatedAtMs, market);
  return assessSupportedOutcomeBooks(
    input,
    evaluatedAtMs,
    market,
    yesEncoding,
    noEncoding,
    yesAssetId!,
    noAssetId!,
    fetcher,
    dependencies.signal
  );
}

/** Bind a reviewed testnet assessment to one exact unsigned IOC order action. */
export async function prepareHyperliquidOutcomeIoc(
  rawInput: HyperliquidOutcomeExactOrderInput,
  dependencies: { fetcher?: Fetcher; now?: () => number; signal?: AbortSignal } = {}
) {
  const input = HyperliquidOutcomeExactOrderInputSchema.parse(rawInput);
  const guard = await assessHyperliquidOutcomeGuard(input.guard, dependencies);
  const now = (dependencies.now ?? Date.now)();
  if (!Number.isSafeInteger(now) || now <= 0)
    throw new HyperliquidOutcomeGuardError('Current time is invalid for a Hyperliquid IOC expiry.');
  const price = Number(input.order.limitPrice);
  const size = Number(input.order.size);
  const isBuy = input.guard.action.startsWith('buy_');
  const marketableQuote = isBuy ? guard.quotes.selectedSideAsk : guard.quotes.selectedSideBid;
  const impactBps =
    marketableQuote !== null && marketableQuote > 0
      ? (isBuy
          ? (price - marketableQuote) / marketableQuote
          : (marketableQuote - price) / marketableQuote) * 10_000
      : null;
  const notional = price * size;
  const blockingReasons: string[] = [];
  if (!Number.isFinite(price) || price <= 0 || price > 1)
    blockingReasons.push('IOC limit price must be greater than zero and at most one quote unit.');
  if (!Number.isFinite(size) || size <= 0)
    blockingReasons.push('IOC size must be a positive decimal.');
  if (
    !Number.isFinite(notional) ||
    compareProductToLimit(input.order.limitPrice, input.order.size, input.order.maxNotionalUsd) > 0
  )
    blockingReasons.push('IOC limit notional exceeds maxNotionalUsd.');
  if (guard.verdict === 'BLOCK')
    blockingReasons.push('The HIP-4 guard blocked this outcome market.');
  if (marketableQuote === null || (isBuy ? marketableQuote > price : marketableQuote < price))
    blockingReasons.push(
      `The selected side has no marketable ${isBuy ? 'ask' : 'bid'} within the requested IOC limit.`
    );
  if (impactBps === null || impactBps < 0 || impactBps > input.order.maxPriceImpactBps)
    blockingReasons.push(
      `The requested IOC limit exceeds the selected-side top-${isBuy ? 'ask' : 'bid'} impact bound.`
    );
  const expiresAfter = now + input.order.expiresAfterSeconds * 1000;
  const assetId = guard.quotes.selectedSideAssetId;
  if (assetId === null)
    blockingReasons.push('Outcome side metadata does not identify a valid selected-side asset.');
  const ready = blockingReasons.length === 0 && assetId !== null;
  return {
    schema: 'insight.hyperliquid-hip4-outcome-preflight.v1' as const,
    verdict: ready ? ('READY_TO_SIGN' as const) : ('BLOCK' as const),
    guard,
    requestedOrder: {
      assetId,
      side: input.guard.action.endsWith('_yes') ? ('yes' as const) : ('no' as const),
      isBuy,
      limitPrice: input.order.limitPrice,
      size: input.order.size,
      clientOrderId: input.order.clientOrderId.toLowerCase() as `0x${string}`,
      maxNotionalUsd: input.order.maxNotionalUsd,
    },
    displayedBook: {
      selectedSideQuote: marketableQuote,
      marketableSide: isBuy ? 'ask' : 'bid',
      limitImpactBps: impactBps,
      notionalUsd: Number.isFinite(notional) ? notional : null,
      fullDepthAssessed: false,
    },
    policy: {
      maxPriceImpactBps: input.order.maxPriceImpactBps,
      expiresAfterSeconds: input.order.expiresAfterSeconds,
    },
    blockingReasons,
    unsignedExchangeEnvelope: ready
      ? {
          action: {
            type: 'order' as const,
            orders: [
              {
                a: assetId as number,
                b: isBuy,
                p: input.order.limitPrice,
                s: input.order.size,
                r: false as const,
                t: { limit: { tif: 'Ioc' as const } },
                c: input.order.clientOrderId.toLowerCase() as `0x${string}`,
              },
            ],
            grouping: 'na' as const,
          },
          expiresAfter,
        }
      : null,
    caveats: [
      'This is an unsigned testnet action only; the user-controlled wallet must sign and submit it.',
      'The preflight checks only the currently displayed top level. It cannot guarantee a fill or inspect the complete executable depth.',
      'The selected-side market quote is venue-implied and is not a true event probability.',
    ],
  };
}
