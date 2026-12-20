/** Read-only market evidence for builder-deployed Hyperliquid perps (HIP-3).
 * DEX and market identity are resolved from Hyperliquid metadata on every
 * request. This is discovery evidence: it never implies that a deployer's
 * oracle or contract specification has passed Insight's per-market review.
 */

export const HYPERLIQUID_HIP3_INFO_URL = 'https://api.hyperliquid.xyz/info' as const;

export interface HyperliquidHip3MarginTier {
  lowerBoundUsd: number;
  maxLeverage: number;
}

export type HyperliquidHip3TradingStatus = 'unverified' | 'halted_or_delisted';

type JsonRecord = Record<string, unknown>;
type Fetcher = typeof fetch;

export interface HyperliquidHip3MarketEvidence {
  schema: 'insight.hyperliquid-hip3-market-evidence.v1';
  status: 'REVIEW_REQUIRED';
  network: 'hyperliquid:mainnet';
  dex: {
    name: string;
    fullName: string | null;
    deployer: string | null;
    oracleUpdater: string | null;
    dexIndex: number;
  };
  market: {
    coin: string;
    qualifiedCoin: string;
    assetIndex: number;
    marketIndex: number;
    sizeDecimals: number;
    maxLeverage: number;
    marginTableId: number | null;
    collateralToken: number | null;
    marginMode: 'strictIsolated' | 'noCross' | null;
    onlyIsolated: boolean | null;
    isDelisted: boolean;
    tradingStatus: HyperliquidHip3TradingStatus;
    tradingStatusSource: 'hyperliquid-info-metaAndAssetCtxs';
    /** Local receipt time for the venue metadata response; Hyperliquid does not include a status timestamp. */
    tradingStatusObservedAt: string;
    marginTiers: HyperliquidHip3MarginTier[] | null;
    marginTierDetailsAvailable: boolean;
  };
  oracleAndPerpetual: {
    markPrice: number;
    oraclePrice: number;
    markOracleDeviationBps: number;
    fundingRate: number;
    openInterest: number;
    dayNotionalVolume: number;
    source: 'hyperliquid-info-metaAndAssetCtxs';
  };
  book: {
    observedAt: string;
    bestBid: number;
    bestBidSize: number;
    bestAsk: number;
    bestAskSize: number;
    spreadBps: number;
    bestBidNotional: number;
    bestAskNotional: number;
    depth: {
      maxLevelsAssessed: number;
      bidLevelsAssessed: number;
      askLevelsAssessed: number;
      bidVisibleNotional: number;
      askVisibleNotional: number;
      bidDeepestPrice: number;
      askDeepestPrice: number;
      bidTruncated: boolean;
      askTruncated: boolean;
    };
  };
  observedAt: string;
  reviewRequirements: string[];
}

export class HyperliquidHip3MarketError extends Error {
  readonly tradingStatus: 'halted_or_delisted' | null;
  readonly tradingStatusObservedAt: string | null;

  constructor(
    message: string,
    details: {
      tradingStatus?: 'halted_or_delisted';
      tradingStatusObservedAt?: string;
    } = {}
  ) {
    super(message);
    this.name = 'HyperliquidHip3MarketError';
    this.tradingStatus = details.tradingStatus ?? null;
    this.tradingStatusObservedAt = details.tradingStatusObservedAt ?? null;
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function number(value: unknown, field: string, allowZero = false): number {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(parsed) || (allowZero ? parsed < 0 : parsed <= 0)) {
    throw new HyperliquidHip3MarketError(`Hyperliquid returned invalid ${field}.`);
  }
  return parsed;
}

function signedNumber(value: unknown, field: string): number {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(parsed))
    throw new HyperliquidHip3MarketError(`Hyperliquid returned invalid ${field}.`);
  return parsed;
}

function marketInput(value: string, field: string): string {
  const normalized = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(normalized)) {
    throw new HyperliquidHip3MarketError(`${field} must be a simple Hyperliquid identifier.`);
  }
  return normalized;
}

async function info(body: JsonRecord, fetcher: Fetcher, signal?: AbortSignal): Promise<unknown> {
  const timeout = new AbortController();
  const timeoutId = setTimeout(() => timeout.abort(), 8_000);
  try {
    const response = await fetcher(HYPERLIQUID_HIP3_INFO_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
    });
    if (!response.ok)
      throw new HyperliquidHip3MarketError('Hyperliquid HIP-3 market evidence is unavailable.');
    if (!response.body)
      throw new HyperliquidHip3MarketError('Hyperliquid returned an empty HIP-3 response.');
    if (typeof response.body.getReader !== 'function') {
      // Compatibility for test/runtime Response implementations without a
      // streaming body; production Workers take the bounded stream path below.
      const text = await response.text();
      if (text.length > 4_000_000)
        throw new HyperliquidHip3MarketError('Hyperliquid HIP-3 response is too large.');
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new HyperliquidHip3MarketError('Hyperliquid returned invalid HIP-3 JSON.');
      }
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let byteLength = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > 4_000_000) {
        await reader.cancel();
        throw new HyperliquidHip3MarketError('Hyperliquid HIP-3 response is too large.');
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    } catch {
      throw new HyperliquidHip3MarketError('Hyperliquid returned invalid HIP-3 JSON.');
    }
  } catch (error) {
    if (error instanceof HyperliquidHip3MarketError) throw error;
    throw new HyperliquidHip3MarketError('Hyperliquid HIP-3 market evidence is unavailable.');
  } finally {
    clearTimeout(timeoutId);
  }
}

const MAX_DEPTH_LEVELS = 20;
const MAX_RESPONSE_LEVELS = 100;
const MAX_MARGIN_TABLES = 10_000;
const MAX_MARGIN_TIERS = 3;

function safeNonnegativeInteger(value: unknown): number | null {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Hyperliquid assigns an implicit single tier to margin table IDs below 50;
 * higher IDs refer to an explicit table in the metadata response. Accept only
 * complete, ordered tables so missing or malformed venue data stays CAUTION.
 */
function parseMarginTiers(
  marginTableId: unknown,
  marginTables: unknown
): HyperliquidHip3MarginTier[] | null {
  const id = safeNonnegativeInteger(marginTableId);
  if (id === null || id === 0) return null;
  if (id < 50) return [{ lowerBoundUsd: 0, maxLeverage: id }];
  if (!Array.isArray(marginTables) || marginTables.length > MAX_MARGIN_TABLES) return null;

  const matches = marginTables.filter(
    (entry) => Array.isArray(entry) && entry.length === 2 && entry[0] === id
  );
  if (matches.length !== 1) return null;
  const table = matches[0]?.[1];
  if (!isRecord(table) || !Array.isArray(table.marginTiers)) return null;
  if (table.marginTiers.length < 1 || table.marginTiers.length > MAX_MARGIN_TIERS) return null;

  const tiers: HyperliquidHip3MarginTier[] = [];
  for (const rawTier of table.marginTiers) {
    if (!isRecord(rawTier)) return null;
    const lowerBoundUsd = safeNonnegativeInteger(rawTier.lowerBound);
    const maxLeverage = safeNonnegativeInteger(rawTier.maxLeverage);
    if (lowerBoundUsd === null || maxLeverage === null || maxLeverage < 1 || maxLeverage > 50) {
      return null;
    }
    const previous = tiers.at(-1);
    if (
      (previous === undefined && lowerBoundUsd !== 0) ||
      (previous !== undefined &&
        (lowerBoundUsd <= previous.lowerBoundUsd || maxLeverage >= previous.maxLeverage))
    ) {
      return null;
    }
    tiers.push({ lowerBoundUsd, maxLeverage });
  }
  return tiers;
}

function parseBookSide(
  value: unknown,
  side: 'bid' | 'ask'
): {
  top: { price: number; size: number };
  levels: number;
  notional: number;
  deepest: number;
  truncated: boolean;
} {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_RESPONSE_LEVELS) {
    throw new HyperliquidHip3MarketError(`Hyperliquid returned an empty HIP-3 ${side} book.`);
  }
  const visible = value.slice(0, MAX_DEPTH_LEVELS);
  let previousPrice: number | null = null;
  let notional = 0;
  const levels = visible.map((entry, index) => {
    if (!isRecord(entry))
      throw new HyperliquidHip3MarketError(`Hyperliquid returned invalid HIP-3 ${side} level.`);
    const price = number(entry.px, `${side}[${index}].px`);
    const size = number(entry.sz, `${side}[${index}].sz`);
    if (
      previousPrice !== null &&
      (side === 'bid' ? price >= previousPrice : price <= previousPrice)
    ) {
      throw new HyperliquidHip3MarketError(
        `Hyperliquid HIP-3 ${side} levels are not price ordered.`
      );
    }
    previousPrice = price;
    notional += price * size;
    if (!Number.isFinite(notional))
      throw new HyperliquidHip3MarketError(`Hyperliquid HIP-3 ${side} depth is invalid.`);
    return { price, size };
  });
  return {
    top: levels[0]!,
    levels: levels.length,
    notional,
    deepest: levels[levels.length - 1]!.price,
    truncated: value.length > MAX_DEPTH_LEVELS,
  };
}

/** Resolve a DEX and instrument against live metadata, then fetch its context and book. */
export async function getHyperliquidHip3MarketEvidence(input: {
  dex: string;
  coin: string;
  now?: () => number;
  fetcher?: Fetcher;
  signal?: AbortSignal;
}): Promise<HyperliquidHip3MarketEvidence> {
  const dexName = marketInput(input.dex, 'dex');
  const coin = marketInput(input.coin, 'coin');
  const fetcher = input.fetcher ?? fetch;
  const now = input.now ?? Date.now;
  const dexes = await info({ type: 'perpDexs' }, fetcher, input.signal);
  if (!Array.isArray(dexes) || dexes.length > 10_000) {
    throw new HyperliquidHip3MarketError('Hyperliquid returned invalid perp DEX metadata.');
  }
  const dexIndex = dexes.findIndex((entry) => isRecord(entry) && entry.name === dexName);
  const dexRecord = dexes[dexIndex];
  if (dexIndex < 1 || !isRecord(dexRecord)) {
    throw new HyperliquidHip3MarketError('Requested builder-deployed perp DEX was not found.');
  }

  const [contextResult, bookResult] = await Promise.allSettled([
    info({ type: 'metaAndAssetCtxs', dex: dexName }, fetcher, input.signal),
    info({ type: 'l2Book', coin: `${dexName}:${coin}` }, fetcher, input.signal),
  ]);
  if (contextResult.status === 'rejected') throw contextResult.reason;
  const contextValue = contextResult.value;
  if (
    !Array.isArray(contextValue) ||
    contextValue.length !== 2 ||
    !isRecord(contextValue[0]) ||
    !Array.isArray(contextValue[0].universe) ||
    contextValue[0].universe.length > 100_000 ||
    !Array.isArray(contextValue[1])
  ) {
    throw new HyperliquidHip3MarketError('Hyperliquid returned invalid HIP-3 market contexts.');
  }
  const meta = contextValue[0];
  const universe = meta.universe as unknown[];
  if (universe.length !== contextValue[1].length)
    throw new HyperliquidHip3MarketError('Hyperliquid HIP-3 market contexts do not align.');
  const marketIndex = universe.findIndex((entry) => isRecord(entry) && entry.name === coin);
  const market = universe[marketIndex];
  const context = contextValue[1][marketIndex];
  if (marketIndex < 0 || !isRecord(market) || !isRecord(context)) {
    throw new HyperliquidHip3MarketError(
      'Requested HIP-3 market was not found in the DEX metadata.'
    );
  }
  const observedAtMs = now();
  if (!Number.isSafeInteger(observedAtMs) || observedAtMs <= 0) {
    throw new HyperliquidHip3MarketError('Hyperliquid HIP-3 status observation time is invalid.');
  }
  const tradingStatusObservedAt = new Date(observedAtMs).toISOString();
  if (market.isDelisted === true) {
    throw new HyperliquidHip3MarketError(
      'Hyperliquid metadata reports the requested HIP-3 market is halted or delisted.',
      { tradingStatus: 'halted_or_delisted', tradingStatusObservedAt }
    );
  }
  if (bookResult.status === 'rejected') {
    throw new HyperliquidHip3MarketError('Hyperliquid HIP-3 order book evidence is unavailable.');
  }
  const bookValue = bookResult.value;
  if (!isRecord(bookValue) || !Array.isArray(bookValue.levels) || bookValue.levels.length !== 2) {
    throw new HyperliquidHip3MarketError('Hyperliquid returned an invalid HIP-3 order book.');
  }
  if (
    bookValue.coin !== `${dexName}:${coin}` ||
    !Number.isSafeInteger(market.szDecimals) ||
    Number(market.szDecimals) < 0 ||
    Number(market.szDecimals) > 18
  ) {
    throw new HyperliquidHip3MarketError(
      'Hyperliquid HIP-3 market or book identity does not match the requested DEX instrument.'
    );
  }
  const bidDepth = parseBookSide(bookValue.levels[0], 'bid');
  const askDepth = parseBookSide(bookValue.levels[1], 'ask');
  const bid = bidDepth.top;
  const ask = askDepth.top;
  if (bid.price >= ask.price)
    throw new HyperliquidHip3MarketError('Hyperliquid HIP-3 book is crossed or locked.');
  const markPrice = number(context.markPx, 'markPx');
  const oraclePrice = number(context.oraclePx, 'oraclePx');
  const bookTime = number(bookValue.time, 'book.time');
  if (bookTime > observedAtMs + 60_000 || observedAtMs - bookTime > 15_000) {
    throw new HyperliquidHip3MarketError('Hyperliquid HIP-3 book timestamp is invalid.');
  }
  const marginTiers = parseMarginTiers(market.marginTableId, meta.marginTables);

  return {
    schema: 'insight.hyperliquid-hip3-market-evidence.v1',
    status: 'REVIEW_REQUIRED',
    network: 'hyperliquid:mainnet',
    dex: {
      name: dexName,
      fullName: typeof dexRecord.fullName === 'string' ? dexRecord.fullName.slice(0, 160) : null,
      deployer:
        typeof dexRecord.deployer === 'string' && /^0x[0-9a-fA-F]{40}$/.test(dexRecord.deployer)
          ? dexRecord.deployer.toLowerCase()
          : null,
      oracleUpdater:
        typeof dexRecord.oracleUpdater === 'string' &&
        /^0x[0-9a-fA-F]{40}$/.test(dexRecord.oracleUpdater)
          ? dexRecord.oracleUpdater.toLowerCase()
          : null,
      dexIndex,
    },
    market: {
      coin,
      qualifiedCoin: `${dexName}:${coin}`,
      assetIndex: 100_000 + dexIndex * 10_000 + marketIndex,
      marketIndex,
      sizeDecimals: number(market.szDecimals, 'szDecimals', true),
      maxLeverage: number(market.maxLeverage, 'maxLeverage'),
      marginTableId:
        Number.isSafeInteger(market.marginTableId) && Number(market.marginTableId) >= 0
          ? Number(market.marginTableId)
          : null,
      collateralToken:
        Number.isSafeInteger(meta.collateralToken) && Number(meta.collateralToken) >= 0
          ? Number(meta.collateralToken)
          : null,
      marginMode:
        market.marginMode === 'strictIsolated' || market.marginMode === 'noCross'
          ? market.marginMode
          : null,
      onlyIsolated: typeof market.onlyIsolated === 'boolean' ? market.onlyIsolated : null,
      isDelisted: market.isDelisted === true,
      // The official Info schema exposes `isDelisted`, but does not document
      // its absence as proof that a HIP-3 market is not temporarily halted.
      tradingStatus: 'unverified',
      tradingStatusSource: 'hyperliquid-info-metaAndAssetCtxs',
      tradingStatusObservedAt,
      marginTiers,
      marginTierDetailsAvailable: marginTiers !== null,
    },
    oracleAndPerpetual: {
      markPrice,
      oraclePrice,
      markOracleDeviationBps: ((markPrice - oraclePrice) / oraclePrice) * 10_000,
      fundingRate: signedNumber(context.funding, 'funding'),
      openInterest: number(context.openInterest, 'openInterest', true),
      dayNotionalVolume: number(context.dayNtlVlm, 'dayNtlVlm', true),
      source: 'hyperliquid-info-metaAndAssetCtxs',
    },
    book: {
      observedAt: new Date(bookTime).toISOString(),
      bestBid: bid.price,
      bestBidSize: bid.size,
      bestAsk: ask.price,
      bestAskSize: ask.size,
      spreadBps: ((ask.price - bid.price) / bid.price) * 10_000,
      bestBidNotional: bid.price * bid.size,
      bestAskNotional: ask.price * ask.size,
      depth: {
        maxLevelsAssessed: MAX_DEPTH_LEVELS,
        bidLevelsAssessed: bidDepth.levels,
        askLevelsAssessed: askDepth.levels,
        bidVisibleNotional: bidDepth.notional,
        askVisibleNotional: askDepth.notional,
        bidDeepestPrice: bidDepth.deepest,
        askDeepestPrice: askDepth.deepest,
        bidTruncated: bidDepth.truncated,
        askTruncated: askDepth.truncated,
      },
    },
    observedAt: new Date(observedAtMs).toISOString(),
    reviewRequirements: [
      'Review this DEX deployer and its market-specific oracle definition before allowing an execution decision.',
      'Confirm the underlying feed, update cadence, divergence and halt/settlement rules from the deployer contract specification.',
      'This exchange-reported mark/oracle pair is not independent oracle consensus or a guarantee of the deployer feed.',
      'Depth is a bounded snapshot of at most 20 levels per side; it is not a fill guarantee or an execution approval.',
      ...(marginTiers === null
        ? ['The complete margin tier schedule could not be resolved from the venue metadata.']
        : []),
    ],
  };
}
