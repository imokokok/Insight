import { FEED_REGISTRY_KEY } from '@/lib/d1/feedRegistry';
import { resolveInsightTimeseriesD1Database } from '@/lib/d1/insightTimeseriesD1';
import { TTLCache } from '@/lib/utils/cache';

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
  symbol: string
): Promise<Map<string, number | null>> {
  const cached = baselineCache.get<Map<string, number | null>>(symbol);
  if (cached !== null) return new Map(cached);

  let request = baselinesInFlight.get(symbol);
  if (!request) {
    request = loadFeedStalenessBaselineMap(symbol);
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

async function loadFeedStalenessBaselineMap(symbol: string): Promise<Map<string, number | null>> {
  const db = await resolveInsightTimeseriesD1Database();
  const result = await db
    .prepare(
      [
        'SELECT r.provider_id AS provider_id, b.p90_seconds AS p90_seconds, b.calculated_at_ms AS calculated_at_ms',
        'FROM feed_registry_state s',
        'JOIN feed_registry_rows r ON r.registry_key = s.registry_key AND r.version = s.active_version',
        'LEFT JOIN feed_cadence_baselines b ON b.provider_id = r.provider_id',
        '  AND b.network_id = r.network_id AND b.natural_key = r.natural_key',
        '  AND (b.registry_version = r.version OR EXISTS (',
        '    SELECT 1 FROM feed_registry_rows previous',
        '    WHERE previous.registry_key = s.registry_key AND previous.version = b.registry_version',
        '      AND previous.provider_id = r.provider_id AND previous.network_id = r.network_id',
        '      AND previous.natural_key = r.natural_key',
        "      AND json_extract(previous.projection_json, '$.symbol') = json_extract(r.projection_json, '$.symbol')",
        "      AND json_extract(previous.projection_json, '$.source') = json_extract(r.projection_json, '$.source')",
        '  ))',
        "WHERE s.registry_key = ? AND CAST(json_extract(r.projection_json, '$.symbol') AS TEXT) = ?",
      ].join(' ')
    )
    .bind(FEED_REGISTRY_KEY, symbol)
    .all<{ provider_id: string; p90_seconds: number | null; calculated_at_ms: number }>();
  if (!result.success || !Array.isArray(result.results)) {
    throw new Error('Feed cadence baseline read failed');
  }

  const maxBaselineAgeMs = 26 * 60 * 60 * 1000;
  const nowMs = Date.now();
  const map = new Map<string, number | null>();
  for (const row of result.results) {
    const provider = String(row.provider_id ?? '');
    if (!provider) continue;
    const value =
      row.p90_seconds != null &&
      row.p90_seconds > 0 &&
      Number.isFinite(row.calculated_at_ms) &&
      nowMs - row.calculated_at_ms <= maxBaselineAgeMs
        ? row.p90_seconds
        : null;
    const existing = map.get(provider);
    // Keep the most lenient (largest) baseline per provider.
    if (existing == null || (value != null && value > existing)) {
      map.set(provider, value);
    }
  }
  return map;
}
