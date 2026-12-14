import {
  readTursoFeedCadenceLookbackHours,
  refreshTursoFeedCadenceBaselines,
} from '@/lib/turso/price/cadenceRepository';
import { getTursoPriceClient } from '@/lib/turso/price/client';
import { TTLCache } from '@/lib/utils/cache';
import { createLogger } from '@/lib/utils/logger';

import type { SupabaseClient } from '@supabase/supabase-js';

const logger = createLogger('feed-cadence');

export type TursoFeedCadenceMode = 'supabase' | 'turso';

/**
 * Egress retirement (2026-11): the baseline refresh reads the raw stream and
 * the mirrored feed registry from Turso and writes `feed_cadence_baselines`
 * there, because the Supabase RPC path 402s under the restricted project.
 * Code default stays `supabase` so local/tooling behaviour is unchanged; the
 * cron workflow defaults the variable to `turso`. Set
 * TURSO_FEED_CADENCE_MODE=supabase to force the legacy path back on.
 */
export function readTursoFeedCadenceMode(
  value: string | undefined = process.env.TURSO_FEED_CADENCE_MODE
): TursoFeedCadenceMode {
  if (value === undefined || value === '' || value === 'supabase') return 'supabase';
  if (value === 'turso') return value;
  throw new Error('TURSO_FEED_CADENCE_MODE must be supabase or turso');
}

/**
 * Cadence baselines are a collector-produced, non-price input to the pre-trade
 * path. A short cache removes repeat database reads during a warm invocation
 * without masking a failed feed for long; the independent 7-day hard stale
 * backstop remains live on every request.
 */
export const FEED_STALENESS_BASELINE_CACHE_TTL_MS = 60_000;

const baselineCache = new TTLCache({ maxSize: 128, cleanupIntervalMs: 0 });
const baselinesInFlight = new Map<string, Promise<Map<string, number | null>>>();

/** Test seam — clears the warm-instance baseline cache and request coalescer. */
export function resetFeedStalenessBaselineCacheForTests(): void {
  baselineCache.clear();
  baselinesInFlight.clear();
}

/**
 * Multiplier on a feed's observed cadence (p90 data age) beyond which we treat
 * the feed as stale. K = 8 means a feed must be ~8x slower than its normal
 * rhythm before we flag it — slow-but-healthy sources (e.g. API3's ~24h cadence)
 * are never falsely flagged. This is the "放长一点" (lengthen the window) knob:
 * raise it to be even more lenient.
 */
export const CAUTION_STALE_MULTIPLIER = 8;

/**
 * Absolute floor (seconds) below which a feed is NEVER considered stale by the
 * cadence check, regardless of its observed cadence. 1h guards against
 * pathologically low baselines (e.g. a feed whose p90 is a few seconds) from
 * flagging transient blips as stale.
 */
export const STALE_FLOOR_SECONDS = 3600;

/**
 * Hard backstop (seconds): feed data older than this is treated as genuinely
 * stuck and BLOCKs, independent of any observed cadence. 7 days is long enough
 * that no legitimately-slow production oracle hits it, but short enough to stop
 * a completely dead feed from being traded on.
 */
export const HARD_STALE_BLOCK_SECONDS = 604800;

/**
 * Master switch for the cadence-relative CAUTION path.
 *
 * Opt-in (default OFF) until every provider reports a trustworthy oracle age.
 * Several off-chain aggregators (REDSTONE / DIA / REFLECTOR) expose a SOURCE
 * publish time as their `timestamp`, not the oracle's real update time. Their
 * cadence baselines therefore collapse to a few seconds and the path produces
 * misleading always-fresh verdicts. Age resolution (`resolveOracleAgeSeconds`)
 * already returns `null` for those providers so they contribute NO baseline, but
 * the switch keeps the CAUTION branch fully dormant until the remaining
 * provider age signals are verified end-to-end.
 *
 * Enable with `ENABLE_CADENCE_CAUTION=true` once baselines are trustworthy.
 * Read at call time (not module load) so it is configurable per environment and
 * unit-testable.
 */
export function isCadenceCautionEnabled(): boolean {
  return process.env.ENABLE_CADENCE_CAUTION === 'true';
}

/**
 * Cadence-relative staleness test.
 *
 * A feed is stale only if its current oracle age is BOTH:
 *   (a) > K × observed p90 cadence, AND
 *   (b) > the absolute floor (STALE_FLOOR_SECONDS).
 *
 * When no baseline is available (null/zero), returns false — we never flag
 * staleness without observed-cadence evidence. This is what guarantees slow
 * sources are never falsely blocked.
 */
export function isCadenceStale(
  currentAgeSeconds: number,
  baselineP90Seconds: number | null,
  multiplier: number = CAUTION_STALE_MULTIPLIER,
  floorSeconds: number = STALE_FLOOR_SECONDS
): boolean {
  if (!isCadenceCautionEnabled()) return false;
  if (baselineP90Seconds == null || baselineP90Seconds <= 0) return false;
  if (currentAgeSeconds <= floorSeconds) return false;
  return currentAgeSeconds > multiplier * baselineP90Seconds;
}

/**
 * Refresh baselines for every active feed with one set-based database call.
 * The SQL function scans the snapshot window once and updates all matching
 * oracle_feeds rows without PostgREST pagination or per-feed round trips.
 *
 * Returns the number of active feeds written by the database operation.
 */
export async function updateAllFeedStalenessBaselines(supabase: SupabaseClient): Promise<number> {
  if (readTursoFeedCadenceMode() === 'turso') {
    const result = await refreshTursoFeedCadenceBaselines(
      getTursoPriceClient(),
      { lookbackHours: readTursoFeedCadenceLookbackHours() },
      undefined,
      supabase
    );
    logger.info('updateAllFeedStalenessBaselines complete (turso)', {
      updated: result.updated,
      scanned: result.scanned,
    });
    return result.updated;
  }

  const lookbackHours = readTursoFeedCadenceLookbackHours();
  const { data, error } = await supabase.rpc('refresh_oracle_feed_cadence_baselines', {
    p_lookback_hours: lookbackHours,
    p_min_samples: 12,
  });

  if (error) {
    throw new Error(`Feed-cadence baseline RPC failed: ${error.message}`);
  }

  const rawRow = Array.isArray(data) ? data[0] : data;
  const row = rawRow as {
    updated_count?: number | string | null;
    scanned_count?: number | string | null;
  } | null;

  if (!row) {
    throw new Error('Feed-cadence baseline RPC returned no result');
  }

  const updated = Number(row?.updated_count ?? 0);
  const scanned = Number(row?.scanned_count ?? 0);

  if (!Number.isSafeInteger(updated) || updated < 0) {
    throw new Error('Feed-cadence baseline RPC returned an invalid updated count');
  }
  if (!Number.isSafeInteger(scanned) || scanned < 0 || updated > scanned) {
    throw new Error('Feed-cadence baseline RPC returned an invalid scanned count');
  }

  logger.info('updateAllFeedStalenessBaselines complete', { updated, scanned });
  return updated;
}

/**
 * Read precomputed baselines for a symbol into a provider -> p90 map for the
 * pre-trade hot path. Queries by symbol only (chain-agnostic) and takes the MAX
 * p90 per provider, because cadence is roughly chain-independent for the same
 * symbol/provider and the MAX is the most lenient (fewest false positives).
 *
 * Returns an empty map on any failure — NON-BLOCKING: absence of baseline
 * evidence means no cadence CAUTION, but the 7-day absolute block still applies
 * via HARD_STALE_BLOCK_SECONDS.
 */
export async function getFeedStalenessBaselineMap(
  supabase: SupabaseClient,
  symbol: string
): Promise<Map<string, number | null>> {
  const cached = baselineCache.get<Map<string, number | null>>(symbol);
  if (cached !== null) return new Map(cached);

  let request = baselinesInFlight.get(symbol);
  if (!request) {
    request = loadFeedStalenessBaselineMap(supabase, symbol);
    baselinesInFlight.set(symbol, request);
    void request.then(
      () => {
        if (baselinesInFlight.get(symbol) === request) baselinesInFlight.delete(symbol);
      },
      () => {
        if (baselinesInFlight.get(symbol) === request) baselinesInFlight.delete(symbol);
      }
    );
  }

  const result = await request;
  // Do not cache an unavailable baseline: its absence is deliberately
  // non-blocking, and a recovered database should be used immediately.
  if (result.size > 0) {
    baselineCache.set(symbol, new Map(result), FEED_STALENESS_BASELINE_CACHE_TTL_MS);
  }
  // A fresh Map prevents a caller from mutating the warm-instance cache.
  return new Map(result);
}

async function loadFeedStalenessBaselineMap(
  supabase: SupabaseClient,
  symbol: string
): Promise<Map<string, number | null>> {
  const { data, error } = await supabase
    .from('oracle_feeds')
    .select('provider, observed_data_age_p90_s')
    .eq('symbol', symbol)
    .eq('is_active', true);

  if (error || !data) {
    logger.warn('getFeedStalenessBaselineMap failed; staleness will use absolute backstop only', {
      symbol,
      error: error?.message,
    });
    return new Map();
  }

  const map = new Map<string, number | null>();
  for (const r of data) {
    const row = r as { provider: string; observed_data_age_p90_s: number | null };
    const existing = map.get(row.provider);
    const value = row.observed_data_age_p90_s ?? null;
    // Keep the most lenient (largest) baseline per provider.
    if (existing == null || (value != null && value > existing)) {
      map.set(row.provider, value);
    }
  }
  return map;
}
