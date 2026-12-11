/** Read-only HIP-4 outcome-market guard for Hyperliquid mainnet and testnet.
 * It inspects bounded books for any validated two-sided outcome; only reviewed
 * price templates can pass the structured settlement-profile check.
 */

import { z } from 'zod';

export const HYPERLIQUID_HIP4_PROTOCOL_ID = 'hyperliquid-hip4-outcomes-testnet' as const;
export const HYPERLIQUID_HIP4_INFO_URL = 'https://api.hyperliquid-testnet.xyz/info' as const;
export const HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID = 'hyperliquid-hip4-outcomes-mainnet' as const;
export const HYPERLIQUID_HIP4_MAINNET_INFO_URL = 'https://api.hyperliquid.xyz/info' as const;
const MAX_BOOK_LEVELS = 20;
const MAX_RESPONSE_LEVELS = 100;
type HyperliquidHip4ProtocolId =
  | typeof HYPERLIQUID_HIP4_PROTOCOL_ID
  | typeof HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID;
type HyperliquidNetwork = 'hyperliquid:testnet' | 'hyperliquid:mainnet';

export const HyperliquidOutcomeGuardInputSchema = z.object({
  protocolId: z.enum([HYPERLIQUID_HIP4_PROTOCOL_ID, HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID]),
  outcomeId: z.coerce.number().int().positive().max(1_000_000_000),
  action: z.enum([
    'buy_yes',
    'buy_no',
    'sell_yes',
    'sell_no',
    'buy_side_0',
    'buy_side_1',
    'sell_side_0',
    'sell_side_1',
  ]),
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
  protocolId: HyperliquidHip4ProtocolId;
  action: HyperliquidOutcomeGuardInput['action'];
  evaluatedAt: string;
  scope: {
    venue: 'hyperliquid';
    network: HyperliquidNetwork;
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
    settlementRule:
      | 'perp_mark_at_expiry'
      | 'perp_mark_at_expiry_bucket'
      | 'perp_seconds_twap_ending_at_time'
      | null;
    bucketIndex: 0 | 1 | 2 | null;
    priceThresholds: { lower: number; upper: number } | null;
    settlementSeconds: number | null;
    priceDescription: string | null;
    sideNames: string[];
    supportedSettlementProfile: boolean;
    yesAssetId: number | null;
    noAssetId: number | null;
  };
  quotes: {
    side0Bid: number | null;
    side0Ask: number | null;
    side0Mid: number | null;
    side1Bid: number | null;
    side1Ask: number | null;
    side1Mid: number | null;
    side0ObservedAt: string | null;
    side1ObservedAt: string | null;
    selectedSideIndex: 0 | 1 | null;
    selectedSideName: string | null;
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
    selectedSideDepth: {
      bids: Array<{ price: string; size: string }>;
      asks: Array<{ price: string; size: string }>;
      truncated: { bids: boolean; asks: boolean };
    } | null;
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

function infoUrl(protocolId: HyperliquidHip4ProtocolId): string {
  return protocolId === HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID
    ? HYPERLIQUID_HIP4_MAINNET_INFO_URL
    : HYPERLIQUID_HIP4_INFO_URL;
}

function networkFor(protocolId: HyperliquidHip4ProtocolId): HyperliquidNetwork {
  return protocolId === HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID
    ? 'hyperliquid:mainnet'
    : 'hyperliquid:testnet';
}

async function info(
  protocolId: HyperliquidHip4ProtocolId,
  body: RecordValue,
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
      throw new HyperliquidOutcomeGuardError('Hyperliquid HIP-4 evidence is unavailable.');
    return await response.json();
  } catch (error) {
    if (error instanceof HyperliquidOutcomeGuardError) throw error;
    throw new HyperliquidOutcomeGuardError('Hyperliquid HIP-4 evidence is unavailable.');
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

function decimalText(parts: { coefficient: bigint; scale: number }): string {
  if (parts.scale <= 0) return (parts.coefficient * 10n ** BigInt(-parts.scale)).toString();
  const digits = parts.coefficient.toString().padStart(parts.scale + 1, '0');
  const whole = digits.slice(0, -parts.scale) || '0';
  const fraction = digits.slice(-parts.scale).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

function addDecimalStrings(left: string, right: string): string {
  const a = decimalParts(left);
  const b = decimalParts(right);
  const scale = Math.max(a.scale, b.scale);
  return decimalText({
    coefficient:
      a.coefficient * 10n ** BigInt(scale - a.scale) +
      b.coefficient * 10n ** BigInt(scale - b.scale),
    scale,
  });
}

function compareDecimalStrings(left: string, right: string): number {
  const a = decimalParts(left);
  const b = decimalParts(right);
  const scale = Math.max(a.scale, b.scale);
  const difference =
    a.coefficient * 10n ** BigInt(scale - a.scale) - b.coefficient * 10n ** BigInt(scale - b.scale);
  return difference === 0n ? 0 : difference < 0n ? -1 : 1;
}

function subtractDecimalStrings(left: string, right: string): string {
  const a = decimalParts(left);
  const b = decimalParts(right);
  const scale = Math.max(a.scale, b.scale);
  const difference =
    a.coefficient * 10n ** BigInt(scale - a.scale) - b.coefficient * 10n ** BigInt(scale - b.scale);
  if (difference < 0n) throw new HyperliquidOutcomeGuardError('Depth arithmetic underflowed.');
  return decimalText({ coefficient: difference, scale });
}

function analyzeDisplayedDepth(
  guard: HyperliquidOutcomeGuardResult,
  input: HyperliquidOutcomeExactOrderInput,
  isBuy: boolean
) {
  const depth = guard.quotes.selectedSideDepth;
  const levels = isBuy ? (depth?.asks ?? []) : (depth?.bids ?? []);
  const marketable = levels.filter((level) =>
    isBuy
      ? compareDecimalStrings(level.price, input.order.limitPrice) <= 0
      : compareDecimalStrings(level.price, input.order.limitPrice) >= 0
  );
  let availableSize = '0';
  let remainingSize = input.order.size;
  let requestedNotional = 0;
  for (const level of marketable) {
    availableSize = addDecimalStrings(availableSize, level.size);
    if (compareDecimalStrings(remainingSize, '0') > 0) {
      const consumed =
        compareDecimalStrings(level.size, remainingSize) >= 0 ? remainingSize : level.size;
      requestedNotional += Number(level.price) * Number(consumed);
      remainingSize = subtractDecimalStrings(remainingSize, consumed);
    }
  }
  const requestedSize = input.order.size;
  const fullyCoversRequestedSize = compareDecimalStrings(availableSize, requestedSize) >= 0;
  const requestedSizeNumber = Number(requestedSize);
  const estimatedVwap =
    fullyCoversRequestedSize && requestedSizeNumber > 0
      ? requestedNotional / requestedSizeNumber
      : null;
  const bestPrice = isBuy ? guard.quotes.selectedSideAsk : guard.quotes.selectedSideBid;
  const estimatedImpactBps =
    estimatedVwap !== null && bestPrice !== null && bestPrice > 0
      ? (isBuy
          ? (estimatedVwap - bestPrice) / bestPrice
          : (bestPrice - estimatedVwap) / bestPrice) * 10_000
      : null;
  return {
    levelsAssessed: levels.length,
    marketableLevels: marketable.length,
    availableSize,
    requestedSize,
    fullyCoversRequestedSize,
    truncated: isBuy ? (depth?.truncated.asks ?? false) : (depth?.truncated.bids ?? false),
    estimatedVwap,
    estimatedImpactBps,
  };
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

type OutcomeBookLevel = { price: number; size: number; priceText: string; sizeText: string };

function parseBookSide(levels: unknown, field: string, side: 'bid' | 'ask') {
  if (!Array.isArray(levels) || levels.length > MAX_RESPONSE_LEVELS) {
    throw new HyperliquidOutcomeGuardError(`Hyperliquid returned invalid ${field}.`);
  }
  const bounded = levels.slice(0, MAX_BOOK_LEVELS);
  const parsed: OutcomeBookLevel[] = [];
  for (let index = 0; index < bounded.length; index += 1) {
    const level = bounded[index];
    if (!isRecord(level))
      throw new HyperliquidOutcomeGuardError(`Hyperliquid returned invalid ${field}.`);
    const price = finite(level.px, `${field}[${index}].px`, Number.MIN_VALUE);
    const size = finite(level.sz, `${field}[${index}].sz`, Number.MIN_VALUE);
    if (price > 1)
      throw new HyperliquidOutcomeGuardError(`Hyperliquid returned out-of-range ${field}.`);
    const priceText = String(level.px);
    const sizeText = String(level.sz);
    const previous = parsed[index - 1];
    if (previous && (side === 'bid' ? price >= previous.price : price <= previous.price)) {
      throw new HyperliquidOutcomeGuardError(`Hyperliquid returned unordered ${field}.`);
    }
    parsed.push({ price, size, priceText, sizeText });
  }
  return { levels: parsed, truncated: levels.length > MAX_BOOK_LEVELS };
}

function parseSideBook(
  value: unknown,
  coin: string,
  side: string
): {
  bids: OutcomeBookLevel[];
  asks: OutcomeBookLevel[];
  bidsTruncated: boolean;
  asksTruncated: boolean;
  bid: OutcomeBookLevel | null;
  ask: OutcomeBookLevel | null;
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
  const bids = parseBookSide(value.levels[0], `${side}Bid`, 'bid');
  const asks = parseBookSide(value.levels[1], `${side}Ask`, 'ask');
  return {
    bids: bids.levels,
    asks: asks.levels,
    bidsTruncated: bids.truncated,
    asksTruncated: asks.truncated,
    bid: bids.levels[0] ?? null,
    ask: asks.levels[0] ?? null,
    time: finite(value.time, `${side}.time`, 1),
  };
}

function actionSideIndex(
  action: HyperliquidOutcomeGuardInput['action'],
  sideNames: string[]
): 0 | 1 {
  const side = action.slice(action.indexOf('_') + 1);
  if (side === 'side_0') return 0;
  if (side === 'side_1') return 1;
  const expected = side === 'yes' ? 'yes' : 'no';
  const index = sideNames.findIndex(
    (name) => name.replace(/^template:/i, '').toLowerCase() === expected
  );
  if (index < 0)
    throw new HyperliquidOutcomeGuardError(
      `This outcome uses custom sides; select side_0 or side_1 instead of ${expected}.`
    );
  return index as 0 | 1;
}

async function assessOutcomeBooks(
  input: HyperliquidOutcomeGuardInput,
  evaluatedAtMs: number,
  market: HyperliquidOutcomeGuardResult['market'],
  side0Encoding: number,
  side1Encoding: number,
  protocolId: HyperliquidHip4ProtocolId,
  fetcher: Fetcher,
  signal?: AbortSignal
): Promise<HyperliquidOutcomeGuardResult> {
  const [side0BookValue, side1BookValue] = await Promise.all([
    info(protocolId, { type: 'l2Book', coin: `#${side0Encoding}` }, fetcher, signal),
    info(protocolId, { type: 'l2Book', coin: `#${side1Encoding}` }, fetcher, signal),
  ]);
  const side0Book = parseSideBook(side0BookValue, `#${side0Encoding}`, market.sideNames[0]!);
  const side1Book = parseSideBook(side1BookValue, `#${side1Encoding}`, market.sideNames[1]!);
  const sideIndex = actionSideIndex(input.action, market.sideNames);
  const selectedBook = sideIndex === 0 ? side0Book : side1Book;
  const selectedSideName = market.sideNames[sideIndex]!;
  const selectedSideAssetId = 100_000_000 + (sideIndex === 0 ? side0Encoding : side1Encoding);
  const yesIndex = market.sideNames.findIndex(
    (name) => name.replace(/^template:/i, '').toLowerCase() === 'yes'
  );
  const noIndex = market.sideNames.findIndex(
    (name) => name.replace(/^template:/i, '').toLowerCase() === 'no'
  );
  const books = [side0Book, side1Book] as const;
  const sideMid = (book: (typeof books)[number]) =>
    book.bid && book.ask ? (book.bid.price + book.ask.price) / 2 : null;
  const checks: HyperliquidOutcomeGuardResult['checks'] = [
    {
      id: 'template-review',
      status: market.supportedSettlementProfile ? 'pass' : 'caution',
      detail: market.supportedSettlementProfile
        ? 'This outcome matches a reviewed structured price template; its venue settlement is still not independently verified.'
        : 'The outcome has two validated venue sides, but its template or settlement rule needs review.',
    },
  ];
  const reasons: string[] = [];
  if (!market.supportedSettlementProfile)
    reasons.push(
      'Outcome quote is available, but its template settlement rule is not in the reviewed profile.'
    );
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
  const side0Mid = sideMid(side0Book);
  const side1Mid = sideMid(side1Book);
  const selectedSideBid = selectedBook.bid?.price ?? null;
  const selectedSideAsk = selectedBook.ask?.price ?? null;
  const selectedSideMid =
    selectedBook.bid && selectedBook.ask
      ? (selectedBook.bid.price + selectedBook.ask.price) / 2
      : null;
  if (market.expiryAt !== null && Date.parse(market.expiryAt) <= evaluatedAtMs) {
    checks.push({ id: 'lifecycle', status: 'block', detail: 'The outcome expiry has passed.' });
    reasons.push('Outcome is expired.');
  } else if (market.expiryAt !== null) {
    checks.push({
      id: 'lifecycle',
      status: 'pass',
      detail: 'The outcome expiry is in the future.',
    });
  } else {
    checks.push({
      id: 'lifecycle',
      status: 'caution',
      detail: 'This template does not expose a validated expiry in the machine-readable profile.',
    });
  }
  checks.push({
    id: 'settlement-source',
    status: 'caution',
    detail:
      market.settlementRule === 'perp_seconds_twap_ending_at_time'
        ? `This binaryPrice template uses the venue-defined ${market.settlementSeconds}-second TWAP of ${market.priceDescription} price ending at its specified time; this service does not independently verify that feed or settlement.`
        : market.settlementRule === 'perp_mark_at_expiry_bucket'
          ? `This priceBucket outcome uses bucket ${market.bucketIndex} and its metadata thresholds against the underlying perp mark at expiry; this service does not independently verify the venue settlement.`
          : market.settlementRule === 'perp_mark_at_expiry'
            ? 'This priceBinary outcome resolves from the underlying perp mark at expiry; this service does not independently verify the venue settlement.'
            : 'This outcome template and its settlement rule have not been reviewed by Insight; verify the venue rules before relying on the displayed quote.',
  });
  checks.push({
    id: 'network',
    status: 'pass',
    detail: `${networkFor(protocolId)} was selected explicitly and both metadata and order books were read from its matching Info API.`,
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
    protocolId,
    action: input.action,
    evaluatedAt: new Date(evaluatedAtMs).toISOString(),
    scope: {
      venue: 'hyperliquid',
      network: networkFor(protocolId),
      transactionAuthority: 'none',
      valuation: 'venue_implied_quote_not_true_probability',
    },
    market,
    quotes: {
      side0Bid: side0Book.bid?.price ?? null,
      side0Ask: side0Book.ask?.price ?? null,
      side0Mid,
      side1Bid: side1Book.bid?.price ?? null,
      side1Ask: side1Book.ask?.price ?? null,
      side1Mid,
      side0ObservedAt: new Date(side0Book.time).toISOString(),
      side1ObservedAt: new Date(side1Book.time).toISOString(),
      selectedSideIndex: sideIndex,
      selectedSideName,
      yesBid: yesIndex < 0 ? null : (books[yesIndex].bid?.price ?? null),
      yesAsk: yesIndex < 0 ? null : (books[yesIndex].ask?.price ?? null),
      yesMid: yesIndex < 0 ? null : sideMid(books[yesIndex]),
      noBid: noIndex < 0 ? null : (books[noIndex].bid?.price ?? null),
      noAsk: noIndex < 0 ? null : (books[noIndex].ask?.price ?? null),
      noMid: noIndex < 0 ? null : sideMid(books[noIndex]),
      selectedSideAsk,
      selectedSideBid,
      selectedSideMid,
      selectedSideAssetId,
      yesObservedAt: yesIndex < 0 ? null : new Date(books[yesIndex].time).toISOString(),
      noObservedAt: noIndex < 0 ? null : new Date(books[noIndex].time).toISOString(),
      observedAt: new Date(selectedBook.time).toISOString(),
      source: 'hyperliquid-info-l2Book',
      selectedSideDepth: {
        bids: selectedBook.bids.map(({ priceText, sizeText }) => ({
          price: priceText,
          size: sizeText,
        })),
        asks: selectedBook.asks.map(({ priceText, sizeText }) => ({
          price: priceText,
          size: sizeText,
        })),
        truncated: { bids: selectedBook.bidsTruncated, asks: selectedBook.asksTruncated },
      },
    },
    checks,
    reasons,
    next: {
      execution: 'not_performed',
      priorSeal:
        'Bind any later order to its exact user authorization and matching network reference, then observe it through the same network Info API.',
    },
  };
}

function parsePriceThresholds(description: Map<string, string>) {
  const parts = description.get('priceThresholds')?.split(',');
  if (
    parts?.length !== 2 ||
    !parts.every((value) => /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value)) ||
    compareDecimalStrings(parts[0]!, parts[1]!) >= 0
  ) {
    return null;
  }
  return {
    lower: finite(parts[0], 'priceThresholds.lower', Number.MIN_VALUE),
    upper: finite(parts[1], 'priceThresholds.upper', Number.MIN_VALUE),
  };
}

function hasValidSettlementFields(
  templateClass: string | null,
  targetPrice: number | null,
  priceThresholds: { lower: number; upper: number } | null,
  bucketIndex: 0 | 1 | 2 | null,
  settlementSeconds: number | null,
  priceDescription: string | null
): boolean {
  if (templateClass === 'priceBinary') return targetPrice !== null;
  if (templateClass === 'priceBucket') return priceThresholds !== null && bucketIndex !== null;
  if (templateClass !== 'template:binaryPrice') return false;
  return (
    targetPrice !== null &&
    settlementSeconds !== null &&
    Number.isSafeInteger(settlementSeconds) &&
    settlementSeconds > 0 &&
    settlementSeconds <= 31_536_000 &&
    priceDescription !== null &&
    priceDescription.trim().length > 0 &&
    priceDescription.length <= 100
  );
}

function parseOutcomeMarket(metadata: unknown, outcomeId: number) {
  if (
    !isRecord(metadata) ||
    !Array.isArray(metadata.outcomes) ||
    metadata.outcomes.length > 100_000
  ) {
    throw new HyperliquidOutcomeGuardError('Hyperliquid returned invalid HIP-4 outcome metadata.');
  }
  const matchingMarkets = metadata.outcomes.filter(
    (entry) => isRecord(entry) && Number(entry.outcome) === outcomeId
  );
  if (matchingMarkets.length !== 1 || !isRecord(matchingMarkets[0])) {
    throw new HyperliquidOutcomeGuardError(
      'Requested HIP-4 outcome was not found on the selected network.'
    );
  }
  const rawMarket = matchingMarkets[0];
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
  const templateId =
    typeof rawMarket.name === 'string' && rawMarket.name.startsWith('template:')
      ? rawMarket.name
      : null;
  const templateClass = description.get('class') ?? templateId;
  const isRecurringPriceBinary = templateClass === 'priceBinary';
  const isRecurringPriceBucket = templateClass === 'priceBucket';
  const isTemplateBinaryPrice = templateClass === 'template:binaryPrice';
  const underlyingRaw = description.get(isTemplateBinaryPrice ? 'perp' : 'underlying') ?? null;
  const underlying =
    underlyingRaw && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(underlyingRaw)
      ? underlyingRaw
      : null;
  const expiry = description.get(isTemplateBinaryPrice ? 'time' : 'expiry') ?? null;
  const expiryAtMs = expiryMillis(expiry ?? undefined);
  const targetPriceRaw = description.get(isTemplateBinaryPrice ? 'threshold' : 'targetPrice');
  const targetPrice =
    targetPriceRaw !== undefined && /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(targetPriceRaw)
      ? finite(targetPriceRaw, 'targetPrice', Number.MIN_VALUE)
      : null;
  const priceThresholds = parsePriceThresholds(description);
  const bucketIndexRaw = description.get('index');
  const bucketIndex =
    bucketIndexRaw !== undefined && /^[0-2]$/.test(bucketIndexRaw)
      ? (Number(bucketIndexRaw) as 0 | 1 | 2)
      : null;
  const settlementSecondsRaw = description.get('seconds');
  const settlementSeconds =
    settlementSecondsRaw !== undefined &&
    /^(?:0|[1-9][0-9]*)$/.test(settlementSecondsRaw) &&
    Number.isSafeInteger(Number(settlementSecondsRaw))
      ? Number(settlementSecondsRaw)
      : null;
  const priceDescription = description.get('priceDescription') ?? null;
  const settlementRule = isRecurringPriceBinary
    ? 'perp_mark_at_expiry'
    : isRecurringPriceBucket
      ? 'perp_mark_at_expiry_bucket'
      : isTemplateBinaryPrice
        ? 'perp_seconds_twap_ending_at_time'
        : null;
  if (
    rawMarket.sideSpecs.length !== 2 ||
    rawMarket.sideSpecs.some(
      (entry) =>
        !isRecord(entry) ||
        typeof entry.name !== 'string' ||
        entry.name.trim().length === 0 ||
        entry.name.length > 100
    )
  ) {
    throw new HyperliquidOutcomeGuardError(
      'HIP-4 outcome must expose exactly two named sides before it can be assessed.'
    );
  }
  const sideNames = rawMarket.sideSpecs.map((entry) => (entry as RecordValue).name as string);
  const normalizedSideNames = sideNames.map((name) =>
    name.replace(/^template:/i, '').toLowerCase()
  );
  if (new Set(normalizedSideNames).size !== 2) {
    throw new HyperliquidOutcomeGuardError('HIP-4 outcome side names must be distinct.');
  }
  const yesIndex = normalizedSideNames.findIndex((name) => name === 'yes');
  const noIndex = normalizedSideNames.findIndex((name) => name === 'no');
  const validRuleFields = hasValidSettlementFields(
    templateClass,
    targetPrice,
    priceThresholds,
    bucketIndex,
    settlementSeconds,
    priceDescription
  );
  const supportedSettlementProfile =
    (isRecurringPriceBinary || isRecurringPriceBucket || isTemplateBinaryPrice) &&
    underlying !== null &&
    expiryAtMs !== null &&
    validRuleFields &&
    sideNames.length === 2 &&
    yesIndex >= 0 &&
    noIndex >= 0;
  const side0Encoding = 10 * outcomeId;
  const side1Encoding = side0Encoding + 1;
  const yesAssetId = yesIndex >= 0 ? 100_000_000 + 10 * outcomeId + yesIndex : null;
  const noAssetId = noIndex >= 0 ? 100_000_000 + 10 * outcomeId + noIndex : null;
  const market: HyperliquidOutcomeGuardResult['market'] = {
    outcomeId,
    name: typeof rawMarket.name === 'string' ? rawMarket.name.slice(0, 160) : 'Unnamed outcome',
    description: rawMarket.description,
    templateClass,
    underlying,
    expiry,
    expiryAt: expiryAtMs === null ? null : new Date(expiryAtMs).toISOString(),
    targetPrice,
    settlementRule,
    bucketIndex: isRecurringPriceBucket ? bucketIndex : null,
    priceThresholds: isRecurringPriceBucket ? priceThresholds : null,
    settlementSeconds,
    priceDescription,
    sideNames,
    supportedSettlementProfile,
    yesAssetId,
    noAssetId,
  };
  return { market, side0Encoding, side1Encoding };
}

export async function assessHyperliquidOutcomeGuard(
  rawInput: HyperliquidOutcomeGuardInput,
  dependencies: { fetcher?: Fetcher; now?: () => number; signal?: AbortSignal } = {}
): Promise<HyperliquidOutcomeGuardResult> {
  const input = HyperliquidOutcomeGuardInputSchema.parse(rawInput);
  const fetcher = dependencies.fetcher ?? fetch;
  const evaluatedAtMs = (dependencies.now ?? Date.now)();
  const metadata = await info(
    input.protocolId,
    { type: 'outcomeMeta' },
    fetcher,
    dependencies.signal
  );
  const parsed = parseOutcomeMarket(metadata, input.outcomeId);
  return assessOutcomeBooks(
    input,
    evaluatedAtMs,
    parsed.market,
    parsed.side0Encoding,
    parsed.side1Encoding,
    input.protocolId,
    fetcher,
    dependencies.signal
  );
}

/** Bind a reviewed selected-network assessment to one unsigned IOC action. */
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
  const depthAssessment = analyzeDisplayedDepth(guard, input, isBuy);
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
  if (!guard.market.supportedSettlementProfile)
    blockingReasons.push('The settlement template is not in the reviewed profile.');
  if (marketableQuote === null || (isBuy ? marketableQuote > price : marketableQuote < price))
    blockingReasons.push(
      `The selected side has no marketable ${isBuy ? 'ask' : 'bid'} within the requested IOC limit.`
    );
  if (impactBps === null || impactBps < 0 || impactBps > input.order.maxPriceImpactBps)
    blockingReasons.push(
      `The requested IOC limit exceeds the selected-side top-${isBuy ? 'ask' : 'bid'} impact bound.`
    );
  if (!depthAssessment.fullyCoversRequestedSize) {
    blockingReasons.push(
      `The bounded ${depthAssessment.levelsAssessed}-level ${isBuy ? 'ask' : 'bid'} snapshot does not cover the requested IOC size within its limit.`
    );
  }
  if (
    depthAssessment.fullyCoversRequestedSize &&
    (depthAssessment.estimatedImpactBps === null ||
      depthAssessment.estimatedImpactBps < 0 ||
      depthAssessment.estimatedImpactBps > input.order.maxPriceImpactBps)
  ) {
    blockingReasons.push('Estimated visible-depth VWAP exceeds the requested price-impact bound.');
  }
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
      depthAssessment,
      visibleDepthCoversSize: depthAssessment.fullyCoversRequestedSize,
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
      `This is an unsigned ${guard.scope.network} action only; the user-controlled wallet must sign and submit it.`,
      'The preflight scans at most 20 levels from one book snapshot. A passing depth check is not a fill guarantee, and truncated depth is not treated as complete.',
      'The selected-side market quote is venue-implied and is not a true event probability.',
    ],
  };
}
