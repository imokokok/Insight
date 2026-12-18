import { z } from 'zod';

import {
  COMMODITY_BENCHMARKS,
  getCommoditySession,
  type Commodity,
  type CommodityCalendar,
} from '../marketSessions/commoditySessions';
import { usEquityCoreSession } from '../marketSessions/usEquityCoreSession';

export const EXPANDED_PERP_CANDIDATES = {
  hyperliquid: ['HYPE', 'SOL', 'XRP', 'DOGE', 'PEPE'],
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

function assertCandidate(venue: ExpandedPerpVenue, asset: string) {
  if (
    !(venue in EXPANDED_PERP_CANDIDATES) ||
    !(EXPANDED_PERP_CANDIDATES[venue] as readonly string[]).includes(asset)
  ) {
    throw new Error('PERP_CANDIDATE_UNAVAILABLE');
  }
}

async function json(fetcher: typeof fetch, url: string, body?: object): Promise<unknown> {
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
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export function parseHyperliquidCandidate(
  asset: string,
  contexts: unknown,
  snapshot: unknown,
  nowMs = Date.now(),
  venue: 'hyperliquid' | 'xyz' = 'hyperliquid',
  commodityCalendar?: CommodityCalendar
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
  return {
    venue,
    asset,
    status: 'REVIEW_REQUIRED' as const,
    assetIndex: index,
    profile,
    context: ctx,
    book: l2,
    bookAgeSeconds: ageSeconds,
    // Cash-market hours are a reference for the index, not xyz trading hours.
    ...(venue === 'xyz' && (asset === 'SP500' || asset === 'XYZ100')
      ? { cashSession: usEquityCoreSession(new Date(nowMs)) }
      : {}),
    ...(venue === 'xyz' && Object.hasOwn(COMMODITY_BENCHMARKS, asset)
      ? {
          benchmarkSession: getCommoditySession(
            asset as Commodity,
            new Date(nowMs),
            commodityCalendar
          ),
        }
      : {}),
    contextObservedAt: null,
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
  nowMs = Date.now()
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
  return {
    venue: 'aster' as const,
    asset,
    status: 'REVIEW_REQUIRED' as const,
    symbol,
    premium: p,
    sourceAgeSeconds: ageSeconds,
  };
}

/** Candidate discovery only. No Telegram market is enabled by this reader. */
export async function readExpandedPerpMarket(
  venue: ExpandedPerpVenue,
  asset: string,
  fetcher: typeof fetch = fetch,
  commodityCalendar?: CommodityCalendar
) {
  assertCandidate(venue, asset);
  if (venue === 'hyperliquid' || venue === 'xyz') {
    const url = 'https://api.hyperliquid.xyz/info';
    const coin = venue === 'xyz' ? `xyz:${asset}` : asset;
    const [contexts, snapshot] = await Promise.all([
      json(fetcher, url, { type: 'metaAndAssetCtxs', ...(venue === 'xyz' ? { dex: 'xyz' } : {}) }),
      json(fetcher, url, { type: 'l2Book', coin }),
    ]);
    return parseHyperliquidCandidate(
      asset,
      contexts,
      snapshot,
      Date.now(),
      venue,
      commodityCalendar
    );
  }
  const base = 'https://fapi.asterdex.com/fapi/v1/';
  const [premium, exchange] = await Promise.all([
    json(fetcher, base + 'premiumIndex?symbol=' + asset + 'USDT'),
    json(fetcher, base + 'exchangeInfo'),
  ]);
  return parseAsterCandidate(asset, premium, exchange);
}
