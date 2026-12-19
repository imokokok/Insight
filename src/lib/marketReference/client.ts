/**
 * Market-reference client — reads the external truth layer for consumers.
 *
 * Consumption rules (from the collaboration standards):
 *  - Read-only from the latest-hour rollup RPC with a bounded
 *    query; NEVER fetch CEX APIs in a request hot path.
 *  - Fail-closed freshness: a rollup row older than `MAX_REF_AGE_HOURS` is
 *    treated as absent — stale market truth is worse than no truth.
 *  - The returned value is EVIDENCE: consumers (pre-trade ML feature, Watch
 *    advisory) must treat null as "no signal", never as zero divergence.
 */

import { z } from 'zod';

import {
  readLatestMarketReference,
  type MarketReferenceSourceSelection,
} from '@/lib/d1/marketReferenceRepository';
import {
  customerEligibleMarketReferenceVenues,
  MARKET_REFERENCE_SOURCE_RIGHTS,
} from '@/lib/dataRights/evidenceRights';
import { TTLCache } from '@/lib/utils/cache';
import { roundTo } from '@/lib/utils/format';
import { createLogger } from '@/lib/utils/logger';

const logger = createLogger('MarketReferenceClient');

type MarketReferenceDatabase = Parameters<typeof readLatestMarketReference>[0];
type MarketReferenceBindingResolver = () => unknown | Promise<unknown>;
let marketReferenceBindingResolver: MarketReferenceBindingResolver | undefined;

/** Install the Worker-only D1 binding lookup. */
export function installMarketReferenceWorkerBindingResolver(
  resolver: MarketReferenceBindingResolver
): void {
  marketReferenceBindingResolver = resolver;
}

function isMarketReferenceDatabase(value: unknown): value is MarketReferenceDatabase {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as Partial<MarketReferenceDatabase>).prepare === 'function' &&
    typeof (value as Partial<MarketReferenceDatabase>).batch === 'function'
  );
}

/** Rollup rows older than this are fail-closed absent (hours). */
export const MAX_REF_AGE_HOURS = 3;
const MARKET_REFERENCE_CACHE_TTL_MS = 5 * 60_000;

const hourlyRefSchema = z.object({
  symbol: z.string(),
  ref_hour: z.string().refine((value) => Number.isFinite(Date.parse(value))),
  ref_price: z.number().finite().positive(),
  exchange_count: z.number().int().nonnegative().nullable(),
  cross_exchange_spread_pct: z.number().finite().nonnegative().nullable(),
  median_bid_ask_spread_pct: z.number().finite().nonnegative().nullable(),
  median_volume: z.number().finite().nonnegative().nullable(),
});

export interface MarketReference {
  symbol: string;
  refHour: string;
  refPrice: number;
  exchangeCount: number;
  crossExchangeSpreadPct: number | null;
  medianBidAskSpreadPct: number | null;
  medianVolume: number | null;
}

export interface MarketReferenceContext {
  divergencePct: number;
  exchangeCount: number;
  crossExchangeSpreadPct: number;
  medianBidAskSpreadPct: number;
  /** Natural log of 1 + median 24h base volume; bounded scale for trees. */
  logVolume: number;
}

const cache = new TTLCache({ maxSize: 64, cleanupIntervalMs: 0 });
const inFlight = new Map<string, Promise<MarketReference | null>>();

function isFresh(ref: MarketReference): boolean {
  const ageHours = (Date.now() - Date.parse(ref.refHour)) / 3600_000;
  return ageHours >= 0 && ageHours < MAX_REF_AGE_HOURS;
}

/** Test hook — clears the module-level cache between tests. */
export function resetMarketReferenceCacheForTests(): void {
  cache.clear();
  inFlight.clear();
}

/**
 * Latest usable hourly reference for a symbol, or null when absent/stale.
 * Stale (>= MAX_REF_AGE_HOURS behind now) is treated as absent — fail-closed.
 */
export async function getMarketReference(symbol: string): Promise<MarketReference | null> {
  const sources: MarketReferenceSourceSelection[] = [];
  for (const venue of customerEligibleMarketReferenceVenues()) {
    const rights = MARKET_REFERENCE_SOURCE_RIGHTS[venue];
    if (
      rights.sourceId !== venue ||
      !rights.agreementReference ||
      (rights.deliveryPolicy !== 'derived-analytics-only' &&
        rights.deliveryPolicy !== 'raw-data-permitted')
    )
      continue;
    sources.push({
      exchange: venue,
      rightsReference: rights.agreementReference,
      deliveryPolicy: rights.deliveryPolicy,
    });
  }
  if (sources.length === 0) return null;
  const key = symbol.toUpperCase();
  // A changed or expired agreement must not reuse a previously cached rollup.
  const cacheKey = JSON.stringify([key, sources]);
  const cached = cache.get<{ ref: MarketReference | null }>(cacheKey);
  if (cached !== null) return cached.ref && isFresh(cached.ref) ? cached.ref : null;
  const pending = inFlight.get(cacheKey);
  if (pending) return pending;

  const request = loadMarketReference(key, sources);
  inFlight.set(cacheKey, request);
  try {
    const ref = await request;
    // Brief negative caching absorbs unsupported-symbol polling and outages.
    const remainingFreshMs = ref
      ? MAX_REF_AGE_HOURS * 3_600_000 - (Date.now() - Date.parse(ref.refHour))
      : 15_000;
    cache.set(
      cacheKey,
      { ref },
      ref ? Math.min(MARKET_REFERENCE_CACHE_TTL_MS, Math.max(0, remainingFreshMs)) : 15_000
    );
    return ref;
  } finally {
    inFlight.delete(cacheKey);
  }
}

async function loadMarketReference(
  key: string,
  sources: MarketReferenceSourceSelection[]
): Promise<MarketReference | null> {
  try {
    const database = await marketReferenceBindingResolver?.();
    if (!isMarketReferenceDatabase(database)) return null;

    const row = await readLatestMarketReference(database, key, sources);
    const parsed = hourlyRefSchema.safeParse(row);
    if (!parsed.success || parsed.data.symbol !== key) return null;
    const ref: MarketReference = {
      symbol: key,
      refHour: parsed.data.ref_hour,
      refPrice: parsed.data.ref_price,
      exchangeCount: parsed.data.exchange_count ?? 0,
      crossExchangeSpreadPct: parsed.data.cross_exchange_spread_pct,
      medianBidAskSpreadPct: parsed.data.median_bid_ask_spread_pct,
      medianVolume: parsed.data.median_volume,
    };
    return isFresh(ref) ? ref : null;
  } catch (error) {
    logger.warn('market reference client failed', {
      symbol: key,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Oracle-vs-market divergence in percent: |consensus - ref| / ref * 100.
 * Null when there is no usable reference (fail-closed, no zero fill) or when
 * the consensus price is unusable.
 */
export async function computeMarketDivergencePct(
  symbol: string,
  consensusPrice: number | null | undefined
): Promise<number | null> {
  return (await computeMarketReferenceContext(symbol, consensusPrice))?.divergencePct ?? null;
}

/**
 * Full market context for the ML feature vector, obtained from the same single
 * cached rollup read as divergence. Null remains explicit missing evidence.
 */
export async function computeMarketReferenceContext(
  symbol: string,
  consensusPrice: number | null | undefined
): Promise<MarketReferenceContext | null> {
  if (typeof consensusPrice !== 'number' || !(consensusPrice > 0)) return null;
  const ref = await getMarketReference(symbol);
  if (!ref) return null;
  return {
    divergencePct: roundTo((Math.abs(consensusPrice - ref.refPrice) / ref.refPrice) * 100, 4),
    exchangeCount: Math.max(0, ref.exchangeCount),
    crossExchangeSpreadPct: roundTo(Math.max(0, ref.crossExchangeSpreadPct ?? 0), 4),
    medianBidAskSpreadPct: roundTo(Math.max(0, ref.medianBidAskSpreadPct ?? 0), 4),
    logVolume: roundTo(Math.log1p(Math.max(0, ref.medianVolume ?? 0)), 4),
  };
}
