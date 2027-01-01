import { createHash } from 'node:crypto';

import { z } from 'zod';

import {
  commodityHolidayCalendar,
  getCommoditySession,
  type Commodity,
  type CommodityCalendar,
} from '../marketSessions/commoditySessions.ts';
import { usEquityCoreSession } from '../marketSessions/usEquityCoreSession.ts';

import {
  cryptoBenchmarkExpectation,
  fetchCryptoBenchmark,
  fetchXyzBenchmark,
  xyzBenchmarkExpectation,
  type CryptoPerpAsset,
  type XyzPerpAsset,
} from './perpBenchmarks.ts';
import {
  assessPerpEvidence,
  digestPayload,
  type PerpBenchmarkExpectation,
  type PerpBenchmarkObservation,
} from './perpEvidence.ts';

export const EXPANDED_PERP_CANDIDATES = {
  // BTC and ETH are admitted to the evidence reader so the Hyperliquid guard
  // can bind venue + independent Coinbase ticker rows without replacing its
  // leverage and oracle-consensus risk checks.
  hyperliquid: ['BTC', 'ETH', 'HYPE', 'SOL', 'XRP', 'DOGE', 'PEPE'],
  aster: ['HYPE', 'SOL', 'XRP', 'DOGE', 'PEPE'],
  xyz: ['SP500', 'XYZ100', 'GOLD', 'SILVER', 'CL', 'BRENTOIL'],
} as const;
export type ExpandedPerpVenue = keyof typeof EXPANDED_PERP_CANDIDATES;

const num = z
  .string()
  .regex(/^-?\d+(?:\.\d+)?$/)
  .transform(Number)
  .refine(Number.isFinite);
const positive = num.refine((n) => n > 0);
const nonnegative = num.refine((n) => n >= 0);
const market = z.object({
  name: z.string(),
  szDecimals: z.number().int().nonnegative(),
  maxLeverage: z.number().int().positive(),
  isDelisted: z.boolean().optional(),
});
const context = z.object({
  markPx: positive,
  oraclePx: positive,
  funding: num,
  openInterest: nonnegative,
  dayNtlVlm: nonnegative,
});
const bookLevel = z.object({ px: positive, sz: positive, n: z.number().int().nonnegative() });
const book = z.object({
  coin: z.string(),
  time: z.number().int().positive(),
  levels: z.tuple([z.array(bookLevel).max(20), z.array(bookLevel).max(20)]),
});

const HYPERLIQUID_PROVIDER = 'hyperliquid-info-api';
const ASTER_PROVIDER = 'aster-fapi';

function assertCandidate(venue: ExpandedPerpVenue, asset: string) {
  if (
    !(venue in EXPANDED_PERP_CANDIDATES) ||
    !(EXPANDED_PERP_CANDIDATES[venue] as readonly string[]).includes(asset)
  ) {
    throw new Error('PERP_CANDIDATE_UNAVAILABLE');
  }
}

function isCryptoAsset(asset: string): asset is CryptoPerpAsset {
  // BTC and ETH must fetch the independent Coinbase ticker benchmark too: the
  // Hyperliquid guard path admits them to this reader specifically so the
  // evidence contract can bind venue + benchmark rows and reach ALLOW.
  return ['BTC', 'ETH', 'HYPE', 'SOL', 'XRP', 'DOGE', 'PEPE'].includes(asset);
}

function cryptoExpectation(
  asset: CryptoPerpAsset,
  provider: string,
  marketId: string
): PerpBenchmarkExpectation {
  return cryptoBenchmarkExpectation(asset, [provider], [marketId]);
}

export function summaryDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function parseHyperliquidCandidate(
  asset: string,
  contexts: unknown,
  snapshot: unknown,
  nowMs = Date.now(),
  venue: 'hyperliquid' | 'xyz' = 'hyperliquid',
  commodityCalendar?: CommodityCalendar,
  benchmark?: PerpBenchmarkObservation | null,
  rawDigests?: { contexts?: string; book?: string }
) {
  assertCandidate(venue, asset);
  const coin = venue === 'xyz' ? `xyz:${asset}` : asset;
  const [meta, ctxs] = z
    .tuple([
      z.object({ universe: z.array(z.unknown()).max(10000) }),
      z.array(z.unknown()).max(10000),
    ])
    .parse(contexts);
  if (meta.universe.length !== ctxs.length) throw new Error('PERP_CONTEXT_MISMATCH');
  const matching = meta.universe
    .map((m, index) => ({ m, index }))
    .filter(({ m }) => typeof m === 'object' && m !== null && 'name' in m && m.name === coin);
  if (matching.length !== 1) throw new Error('PERP_MARKET_UNAVAILABLE');
  const { m, index } = matching[0]!;
  const profile = market.parse(m);
  if (profile.isDelisted) throw new Error('PERP_MARKET_DELISTED');
  const ctx = context.parse(ctxs[index]);
  const l2 = book.parse(snapshot);
  const [bids, asks] = l2.levels;
  const ageSeconds = (nowMs - l2.time) / 1000;
  if (
    l2.coin !== coin ||
    !bids.length ||
    !asks.length ||
    bids[0]!.px >= asks[0]!.px ||
    ageSeconds < 0 ||
    ageSeconds > 30
  ) {
    throw new Error('PERP_BOOK_UNAVAILABLE');
  }

  const observedAt = new Date(l2.time).toISOString();
  const retrievedAt = new Date(nowMs).toISOString();
  const venueMarketId = `${venue}:perp:${coin}:${index}`;
  const assetIds = [
    `${venue}:market:${coin}`,
    `${venue}:assetIndex:${index}`,
    `${venue}:asset:${asset}`,
  ];
  let cashSession: ReturnType<typeof usEquityCoreSession> | undefined;
  let benchmarkSession: ReturnType<typeof getCommoditySession> | undefined;
  let expectation: PerpBenchmarkExpectation;
  if (venue === 'xyz') {
    if (asset === 'SP500' || asset === 'XYZ100') {
      cashSession = usEquityCoreSession(new Date(nowMs));
      expectation = xyzBenchmarkExpectation(
        asset as XyzPerpAsset,
        [HYPERLIQUID_PROVIDER],
        [venueMarketId],
        { status: cashSession.status, label: 'US cash benchmark session' }
      );
    } else {
      benchmarkSession = getCommoditySession(
        asset as Commodity,
        new Date(nowMs),
        commodityCalendar ?? commodityHolidayCalendar(asset as Commodity)
      );
      expectation = xyzBenchmarkExpectation(
        asset as XyzPerpAsset,
        [HYPERLIQUID_PROVIDER],
        [venueMarketId],
        {
          status: benchmarkSession.effectiveSession,
          label: `${benchmarkSession.benchmark} session`,
        }
      );
    }
  } else {
    expectation = cryptoExpectation(asset as CryptoPerpAsset, HYPERLIQUID_PROVIDER, venueMarketId);
  }

  const rawResponseSummary = {
    source: `${venue} info metaAndAssetCtxs + l2Book`,
    marketId: venueMarketId,
    coin,
    assetIndex: index,
    markPx: ctx.markPx,
    oraclePx: ctx.oraclePx,
    openInterest: ctx.openInterest,
    bestBid: bids[0]!.px,
    bestAsk: asks[0]!.px,
    inputDigests: {
      contexts: rawDigests?.contexts ?? summaryDigest(contexts),
      book: rawDigests?.book ?? summaryDigest(snapshot),
    },
    ...(cashSession ? { cashSession } : {}),
    ...(benchmarkSession ? { benchmarkSession } : {}),
  };
  // The info context response has no source timestamp; the matching l2Book time
  // is the only observable venue time and is labelled as such.
  const assessment = assessPerpEvidence({
    venue: {
      kind: 'venue_market',
      provider: HYPERLIQUID_PROVIDER,
      marketId: venueMarketId,
      assetIds,
      endpoint: 'https://api.hyperliquid.xyz/info',
      method: `POST info ${venue === 'xyz' ? 'metaAndAssetCtxs(dex=xyz)' : 'metaAndAssetCtxs'} + l2Book`,
      schemaVersion: `hyperliquid-${venue}-perp-v1`,
      observedAt,
      retrievedAt,
      rawPayload: JSON.stringify(rawResponseSummary),
      maxAgeSeconds: 30,
    },
    venuePrice: Number(ctx.markPx),
    benchmark: benchmark ?? null,
    expectedBenchmark: expectation,
    nowMs,
  });

  return {
    venue,
    asset,
    status: assessment.status,
    decision: assessment.decision,
    allowEligible: assessment.allowEligible,
    reasons: assessment.reasons,
    freshnessSeconds: assessment.freshnessSeconds,
    sourceEvidence: assessment.sourceEvidence,
    benchmark: assessment.benchmark,
    rawResponseSummary,
    marketId: venueMarketId,
    assetIds,
    assetIndex: index,
    profile,
    context: ctx,
    markPrice: Number(ctx.markPx),
    indexPrice: Number(ctx.oraclePx),
    openInterest: Number(ctx.openInterest),
    book: l2,
    bookAgeSeconds: ageSeconds,
    observedAt,
    retrievedAt,
    observedAtBasis: 'l2Book.time' as const,
    contextObservedAt: observedAt,
    contextObservedAtBasis: 'l2Book.time proxy' as const,
    ...(cashSession ? { cashSession } : {}),
    ...(benchmarkSession ? { benchmarkSession } : {}),
  };
}

const asterPremium = z.object({
  symbol: z.string(),
  markPrice: positive,
  indexPrice: positive,
  lastFundingRate: num,
  time: z.number().int().positive(),
});
const asterSymbol = z.object({
  symbol: z.string(),
  status: z.string(),
  contractType: z.string(),
  requiredMarginPercent: num,
});

export function parseAsterCandidate(
  asset: string,
  premium: unknown,
  exchange: unknown,
  nowMs = Date.now(),
  benchmark?: PerpBenchmarkObservation | null,
  rawDigests?: { premium?: string; exchange?: string }
) {
  assertCandidate('aster', asset);
  const p = asterPremium.parse(premium);
  const symbols = z.object({ symbols: z.array(z.unknown()).max(10000) }).parse(exchange).symbols;
  const matching = symbols.filter(
    (s) => typeof s === 'object' && s !== null && 'symbol' in s && s.symbol === asset + 'USDT'
  );
  if (matching.length !== 1 || p.symbol !== asset + 'USDT')
    throw new Error('PERP_MARKET_UNAVAILABLE');
  const symbol = asterSymbol.parse(matching[0]);
  const ageSeconds = (nowMs - p.time) / 1000;
  if (
    symbol.status !== 'TRADING' ||
    symbol.contractType !== 'PERPETUAL' ||
    symbol.requiredMarginPercent <= 0 ||
    ageSeconds < 0 ||
    ageSeconds > 30
  ) {
    throw new Error('PERP_MARKET_UNAVAILABLE');
  }
  const observedAt = new Date(p.time).toISOString();
  const retrievedAt = new Date(nowMs).toISOString();
  const venueMarketId = `aster:perp:${p.symbol}`;
  const rawResponseSummary = {
    source: 'aster fapi premiumIndex + exchangeInfo',
    symbol: p.symbol,
    markPrice: p.markPrice,
    indexPrice: p.indexPrice,
    status: symbol.status,
    contractType: symbol.contractType,
    inputDigests: {
      premium: rawDigests?.premium ?? summaryDigest(premium),
      exchange: rawDigests?.exchange ?? summaryDigest(exchange),
    },
  };
  const assessment = assessPerpEvidence({
    venue: {
      kind: 'venue_market',
      provider: ASTER_PROVIDER,
      marketId: venueMarketId,
      assetIds: [`aster:market:${p.symbol}`, `aster:asset:${asset}`],
      endpoint: `https://fapi.asterdex.com/fapi/v1/premiumIndex?symbol=${p.symbol}`,
      method: 'GET premiumIndex + exchangeInfo; public perpetual snapshot',
      schemaVersion: 'aster-perp-v1',
      observedAt,
      retrievedAt,
      rawPayload: JSON.stringify(rawResponseSummary),
      maxAgeSeconds: 30,
    },
    venuePrice: Number(p.markPrice),
    benchmark: benchmark ?? null,
    expectedBenchmark: cryptoExpectation(asset as CryptoPerpAsset, ASTER_PROVIDER, venueMarketId),
    nowMs,
  });

  return {
    venue: 'aster' as const,
    asset,
    status: assessment.status,
    decision: assessment.decision,
    allowEligible: assessment.allowEligible,
    reasons: assessment.reasons,
    freshnessSeconds: assessment.freshnessSeconds,
    sourceEvidence: assessment.sourceEvidence,
    benchmark: assessment.benchmark,
    rawResponseSummary,
    marketId: venueMarketId,
    assetIds: [`aster:market:${p.symbol}`, `aster:asset:${asset}`],
    symbol,
    premium: p,
    sourceAgeSeconds: ageSeconds,
    observedAt,
    observedAtBasis: 'premiumIndex.time' as const,
  };
}

export interface ExpandedPerpReadOptions {
  /** Independent reference observation. xyz requires one from the caller. */
  benchmark?: PerpBenchmarkObservation | null;
  nowMs?: number;
}

/** Candidate discovery only. No Telegram market is enabled by this reader. */
export async function readExpandedPerpMarket(
  venue: ExpandedPerpVenue,
  asset: string,
  fetcher: typeof fetch = fetch,
  commodityCalendar?: CommodityCalendar,
  options: ExpandedPerpReadOptions = {}
) {
  assertCandidate(venue, asset);
  const nowMs = options.nowMs ?? Date.now();
  let benchmark = options.benchmark;
  if (benchmark === undefined && venue !== 'xyz' && isCryptoAsset(asset)) {
    benchmark = await fetchCryptoBenchmark(asset, fetcher, nowMs);
  }
  if (benchmark === undefined && venue === 'xyz') {
    benchmark = await fetchXyzBenchmark(asset as XyzPerpAsset, fetcher, nowMs);
  }

  if (venue === 'hyperliquid' || venue === 'xyz') {
    const url = 'https://api.hyperliquid.xyz/info';
    const coin = venue === 'xyz' ? `xyz:${asset}` : asset;
    const [contextsEvidence, snapshotEvidence] = await Promise.all([
      readJsonLegacy(fetcher, url, {
        type: 'metaAndAssetCtxs',
        ...(venue === 'xyz' ? { dex: 'xyz' } : {}),
      }),
      readJsonLegacy(fetcher, url, { type: 'l2Book', coin }),
    ]);
    return parseHyperliquidCandidate(
      asset,
      contextsEvidence.data,
      snapshotEvidence.data,
      nowMs,
      venue,
      commodityCalendar,
      benchmark ?? null,
      { contexts: contextsEvidence.digest, book: snapshotEvidence.digest }
    );
  }

  const base = 'https://fapi.asterdex.com/fapi/v1/';
  const [premiumEvidence, exchangeEvidence] = await Promise.all([
    readJsonLegacy(fetcher, base + 'premiumIndex?symbol=' + asset + 'USDT'),
    readJsonLegacy(fetcher, base + 'exchangeInfo'),
  ]);
  return parseAsterCandidate(
    asset,
    premiumEvidence.data,
    exchangeEvidence.data,
    nowMs,
    benchmark ?? null,
    { premium: premiumEvidence.digest, exchange: exchangeEvidence.digest }
  );
}

async function readJsonLegacy(
  fetcher: typeof fetch,
  url: string,
  body?: object
): Promise<{ data: unknown; digest: string; rawPayload: string }> {
  const response = await fetcher(url, {
    ...(body
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {}),
    signal: AbortSignal.timeout(8000),
    cache: 'no-store',
  });
  if (!response.ok || !response.body) throw new Error('PERP_DATA_UNAVAILABLE');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4_000_000) throw new Error('PERP_RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const rawPayload = Buffer.concat(chunks).toString('utf8');
  return { data: JSON.parse(rawPayload) as unknown, digest: digestPayload(rawPayload), rawPayload };
}
