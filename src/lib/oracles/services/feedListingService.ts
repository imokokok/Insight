import {
  readActiveFeedRegistryFromWorkerIfBound,
  FeedRegistryUnavailableError,
} from '@/lib/d1/feedRegistry';

export { FeedRegistryUnavailableError };
import { resolveHourlySnapshotsD1Database } from '@/lib/d1/hourlySnapshotsRepository';

export interface FeedListFilters {
  provider?: string;
  symbol?: string;
  category?: string;
  chainId?: number;
  isActive?: boolean;
  limit: number;
  offset: number;
}

export interface ListedFeed {
  id: string;
  provider: string;
  symbol: string;
  chain_id: number;
  address: string | null;
  name: string;
  decimals: number | null;
  category: string;
  is_active: boolean;
  consecutive_failures: number;
  last_success_at: string | null;
  last_failure_at: string | null;
  source: string | null;
  network: string | null;
  quote_type: string | null;
}

/**
 * List feeds exclusively from the D1 feed registry — the single authoritative
 * source (see AGENTS.md "Feed registry policy"). The legacy Supabase
 * `oracle_feeds` read path is retired: an absent or unhealthy registry
 * binding fails closed, it never falls back to a legacy store.
 *
 * Health columns (`consecutive_failures`, `last_success_at`,
 * `last_failure_at`) are legacy `oracle_feeds` observability fields; the
 * registry does not track feed health, so they are served as neutral defaults.
 */
export async function listOracleFeeds(
  filters: FeedListFilters
): Promise<{ feeds: ListedFeed[]; total: number }> {
  const snapshot = await readActiveFeedRegistryFromWorkerIfBound();
  if (!snapshot) {
    throw new FeedRegistryUnavailableError('registry binding absent or unloaded');
  }

  const mapped = snapshot.feeds.map((row) => {
    const metadata =
      row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
        ? (row.metadata as Record<string, unknown>)
        : {};
    return {
      id: row.id ?? `${row.provider}:${row.symbol}:${row.chain_id}`,
      provider: row.provider,
      symbol: row.symbol,
      chain_id: row.chain_id,
      address: row.address ?? null,
      name: row.name,
      decimals: row.decimals ?? null,
      category: row.category,
      is_active: row.is_active !== false,
      consecutive_failures: 0,
      last_success_at: null,
      last_failure_at: null,
      source: typeof row.source === 'string' ? row.source : null,
      network:
        typeof metadata.solanaNetwork === 'string'
          ? metadata.solanaNetwork
          : typeof metadata.network === 'string'
            ? metadata.network
            : null,
      quote_type: typeof metadata.quoteType === 'string' ? metadata.quoteType : null,
    } satisfies ListedFeed;
  });

  const filtered = mapped.filter((row) => {
    if (filters.provider !== undefined && row.provider !== filters.provider) return false;
    if (filters.symbol !== undefined && row.symbol !== filters.symbol) return false;
    if (filters.category !== undefined && row.category !== filters.category) return false;
    if (filters.chainId !== undefined && row.chain_id !== filters.chainId) return false;
    if (filters.isActive !== undefined && row.is_active !== filters.isActive) return false;
    return true;
  });

  filtered.sort((a, b) => {
    if (a.symbol !== b.symbol) return a.symbol.localeCompare(b.symbol);
    if (a.chain_id !== b.chain_id) return a.chain_id - b.chain_id;
    return a.id.localeCompare(b.id);
  });

  const feeds = filtered.slice(filters.offset, filters.offset + filters.limit);
  return { feeds, total: filtered.length };
}

export interface FeedFreshnessFilters {
  provider?: string;
  symbol?: string;
  category?: string;
}

export interface FeedFreshnessEntry {
  feedId: string;
  provider: string;
  symbol: string;
  chainId: number;
  name: string;
  category: string;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  secondsSinceLastSuccess: number | null;
  secondsSinceLastFailure: number | null;
  status: 'fresh' | 'stale' | 'outdated' | 'never';
}

/** Freshness read window: two hourly collection cycles. */
const FRESHNESS_WINDOW_MS = 48 * 60 * 60 * 1000;

interface RegistrySnapshotRow {
  provider: string;
  symbol: string;
  chain_id: number;
  snapshot_hour: string;
  is_success: boolean;
}

/**
 * Feed freshness computed exclusively from the D1 feed registry plus D1
 * hourly snapshots (see AGENTS.md "Feed registry policy"). The legacy
 * Supabase `oracle_feeds` health columns are retired: the registry does not
 * track feed health, so `consecutiveFailures` is always 0 and failure times
 * derive from failed hourly snapshots inside the freshness window.
 */
export async function getRegistryFeedFreshness(
  filters: FeedFreshnessFilters
): Promise<FeedFreshnessEntry[]> {
  const snapshot = await readActiveFeedRegistryFromWorkerIfBound();
  if (!snapshot) {
    throw new FeedRegistryUnavailableError('registry binding absent or unloaded');
  }

  const feeds = snapshot.feeds.filter((row) => {
    if (row.is_active === false) return false;
    if (filters.provider !== undefined && row.provider !== filters.provider) return false;
    if (filters.symbol !== undefined && row.symbol !== filters.symbol) return false;
    if (filters.category !== undefined && row.category !== filters.category) return false;
    return true;
  });

  const now = Date.now();
  const windowStart = new Date(now - FRESHNESS_WINDOW_MS).toISOString();

  let recentRows: RegistrySnapshotRow[] = [];
  try {
    const db = await resolveHourlySnapshotsD1Database();
    const result = await db
      .prepare(
        `SELECT provider, symbol, chain_id, snapshot_hour, is_success
         FROM hourly_price_snapshots
         WHERE snapshot_hour >= ?
         ORDER BY snapshot_hour ASC`
      )
      .bind(windowStart)
      .all<Record<string, unknown>>();
    if (result.success && Array.isArray(result.results)) {
      recentRows = result.results.map((raw) => ({
        provider: String(raw.provider ?? ''),
        symbol: String(raw.symbol ?? ''),
        chain_id: Number(raw.chain_id ?? 0),
        snapshot_hour: String(raw.snapshot_hour ?? ''),
        is_success: raw.is_success === 1 || raw.is_success === true,
      }));
    }
  } catch {
    // Snapshots unavailable: fall through with an empty window so every feed
    // reports 'never' rather than failing the whole endpoint.
    recentRows = [];
  }

  const lastSuccess = new Map<string, string>();
  const lastFailure = new Map<string, string>();
  for (const row of recentRows) {
    const key = `${row.provider}|${row.symbol}|${row.chain_id}`;
    const bucket = row.is_success ? lastSuccess : lastFailure;
    const current = bucket.get(key);
    if (!current || current < row.snapshot_hour) bucket.set(key, row.snapshot_hour);
  }

  return feeds.map((feed) => {
    const key = `${feed.provider}|${feed.symbol}|${feed.chain_id}`;
    const successIso = lastSuccess.get(key) ?? null;
    const failureIso = lastFailure.get(key) ?? null;
    const successMs = successIso ? Date.parse(successIso) : null;
    const failureMs = failureIso ? Date.parse(failureIso) : null;
    const secondsSinceLastSuccess =
      successMs !== null ? Math.max(0, Math.round((now - successMs) / 1000)) : null;
    const secondsSinceLastFailure =
      failureMs !== null ? Math.max(0, Math.round((now - failureMs) / 1000)) : null;

    let status: FeedFreshnessEntry['status'] = 'never';
    if (secondsSinceLastSuccess !== null) {
      if (secondsSinceLastSuccess < 3600) status = 'fresh';
      else if (secondsSinceLastSuccess < 86400) status = 'stale';
      else status = 'outdated';
    }

    return {
      feedId: feed.id ?? `${feed.provider}:${feed.symbol}:${feed.chain_id}`,
      provider: feed.provider,
      symbol: feed.symbol,
      chainId: feed.chain_id,
      name: feed.name,
      category: feed.category,
      consecutiveFailures: 0,
      lastSuccessAt: successIso,
      lastFailureAt: failureIso,
      secondsSinceLastSuccess,
      secondsSinceLastFailure,
      status,
    };
  });
}
