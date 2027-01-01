/**
 * Registry/publication and snapshot stale check shared by the Cloudflare
 * Worker cron route and its unit tests. Mirrors the thresholds in
 * scripts/feed-operations-watch.mts so the CF Cron Trigger and the retained
 * manual workflow dispatch agree on health semantics.
 */
export const FEED_OPERATIONS_WATCH_QUERY = `SELECT v.published_at_ms, v.source_cutoff_utc,
  (SELECT snapshot_hour FROM hourly_price_snapshots ORDER BY snapshot_hour DESC LIMIT 1) AS snapshot_hour
  FROM feed_registry_state s JOIN feed_registry_versions v
    ON v.registry_key = s.registry_key AND v.version = s.active_version
  WHERE s.registry_key = 'active-oracle-feeds'`;

const REGISTRY_STALE_AFTER_SECONDS = 7200;
const SNAPSHOT_STALE_AFTER_SECONDS = 10800;

export interface FeedOperationsHealthRow {
  published_at_ms?: unknown;
  source_cutoff_utc?: unknown;
  snapshot_hour?: unknown;
}

export interface FeedOperationsHealth {
  status: 'healthy' | 'stale';
  publicationAgeSeconds: number | null;
  sourceAgeSeconds: number | null;
  snapshotAgeSeconds: number | null;
  registryStale: boolean;
  snapshotStale: boolean;
}

export function computeFeedOperationsHealth(
  row: FeedOperationsHealthRow | undefined,
  nowMs: number
): FeedOperationsHealth {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('Invalid health clock');
  const published = row?.published_at_ms;
  const snapshot = typeof row?.snapshot_hour === 'string' ? Date.parse(row.snapshot_hour) : null;
  const sourceCutoff =
    typeof row?.source_cutoff_utc === 'string' ? Date.parse(row.source_cutoff_utc) : null;
  const age = (value: unknown): number | null => {
    if (value == null) return null;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > nowMs)
      throw new Error('Invalid health timestamp');
    return Math.floor((nowMs - value) / 1000);
  };
  const publicationAgeSeconds = age(published);
  const sourceAgeSeconds = age(sourceCutoff);
  const snapshotAgeSeconds = age(snapshot);
  const registryStale =
    publicationAgeSeconds === null ||
    publicationAgeSeconds > REGISTRY_STALE_AFTER_SECONDS ||
    sourceAgeSeconds === null ||
    sourceAgeSeconds > REGISTRY_STALE_AFTER_SECONDS;
  const snapshotStale =
    snapshotAgeSeconds === null || snapshotAgeSeconds > SNAPSHOT_STALE_AFTER_SECONDS;
  return {
    status: registryStale || snapshotStale ? 'stale' : 'healthy',
    publicationAgeSeconds,
    sourceAgeSeconds,
    snapshotAgeSeconds,
    registryStale,
    snapshotStale,
  };
}
