import { readActiveFeedRegistryFromWorkerIfBound } from '@/lib/d1/feedRegistry';
import type { FeedRegistryProviderStatus } from '@/lib/d1/feedRegistry';
import { type OracleFeed } from '@/lib/supabase/queries';
import { isCrossRequestPromiseError } from '@/lib/utils/inFlightPromise';
import { createLogger } from '@/lib/utils/logger';
import { Blockchain } from '@/types/oracle';

import { resolveOracleFeedBlockchain } from './feedChain';
import { extractBaseSymbol, isUsdDenominatedFeedSymbol } from './oracleDataUtils';

const logger = createLogger('DynamicFeedResolver');

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
// Keep an unavailable D1 registry distinct from a valid empty registry and
// bound repeated reads while the authoritative version remains unavailable.
const REGISTRY_FAILURE_BACKOFF_MS = 30_000;

interface FeedCacheEntry {
  /** Every active feed, keyed by its exact DB symbol and chain. */
  feeds: Map<string, OracleFeed>;
  /** Case-insensitive index into `feeds`, for O(1) lookup/resolution. */
  lookup: Map<string, OracleFeed>;
  timestamp: number;
  /** D1 snapshot freshness deadline; null when the snapshot carries none. */
  freshnessDeadlineMs: number | null;
}

const providerCaches = new Map<string, FeedCacheEntry>();

// ─── Cross-provider aggregate cache ─────────────────────────────────
// A single DB query loads ALL active feeds and derives every aggregate
// view (providers, symbols, per-provider chain counts). This keeps P0
// callers (cron jobs, dashboard SSR, reputation service) from each
// issuing their own per-provider queries, and stays within the 5-minute
// TTL budget already used by `loadFeedsForProvider`.
interface AllFeedsCacheEntry {
  feeds: OracleFeed[];
  registryVersionHash: string;
  providers: string[];
  symbols: string[];
  chainCountByProvider: Map<string, number>;
  timestamp: number;
  freshnessDeadlineMs: number | null;
  /**
   * Providers explicitly included in a forward-only snapshot. Null for full
   * snapshots (or when no snapshot is available), where the registry remains
   * authoritative for every provider.
   */
  includedProviders: ReadonlySet<string> | null;
}

function includedProvidersFromStatuses(
  statuses: readonly FeedRegistryProviderStatus[] | undefined
): ReadonlySet<string> | null {
  if (!statuses) return null;
  return new Set(
    statuses.filter((status) => status.state === 'included').map((status) => status.providerId)
  );
}

let allFeedsCache: AllFeedsCacheEntry | null = null;
let allFeedsFetchPromise: Promise<AllFeedsCacheEntry | null> | null = null;
let cacheGeneration = 0;
let registryFailureUntilMs = 0;

function isAllFeedsCacheStale(): boolean {
  if (!allFeedsCache) return true;
  const nowMs = Date.now();
  return (
    nowMs - allFeedsCache.timestamp > CACHE_TTL_MS ||
    (allFeedsCache.freshnessDeadlineMs !== null && nowMs > allFeedsCache.freshnessDeadlineMs)
  );
}

function buildAllFeedsCacheEntry(
  feeds: OracleFeed[],
  timestamp: number,
  versionHash: string,
  freshnessDeadlineMs: number | null = null,
  includedProviders: ReadonlySet<string> | null = null
): AllFeedsCacheEntry {
  const providerSet = new Set<string>();
  const symbolSet = new Set<string>();
  const chainCountByProvider = new Map<string, Set<number>>();

  for (const feed of feeds) {
    // twap-token rows are address metadata consumed by the TWAP resolver, not
    // an oracle that can cast an independent price vote.
    if (feed.provider !== 'twap-token') providerSet.add(feed.provider);
    symbolSet.add(extractBaseSymbol(feed.symbol).toUpperCase());

    let chainSet = chainCountByProvider.get(feed.provider);
    if (!chainSet) {
      chainSet = new Set<number>();
      chainCountByProvider.set(feed.provider, chainSet);
    }
    // chain_id === 0 means chain-agnostic (Supra/DIA/RedStone); count it as
    // one chain so the metric remains meaningful.
    chainSet.add(feed.chain_id);
  }

  return {
    feeds,
    registryVersionHash: versionHash,
    providers: Array.from(providerSet).sort(),
    symbols: Array.from(symbolSet).sort(),
    chainCountByProvider: new Map(
      Array.from(chainCountByProvider.entries()).map(([provider, chains]) => [
        provider,
        chains.size,
      ])
    ),
    timestamp,
    freshnessDeadlineMs,
    includedProviders,
  };
}

/** Keep aggregate and provider views coherent when a full registry is loaded. */
function hydrateFeedCaches(entry: AllFeedsCacheEntry): void {
  allFeedsCache = entry;
  providerCaches.clear();
  const grouped = new Map<string, OracleFeed[]>();
  for (const feed of entry.feeds) {
    const providerFeeds = grouped.get(feed.provider) ?? [];
    providerFeeds.push(feed);
    grouped.set(feed.provider, providerFeeds);
  }
  for (const [provider, providerFeeds] of grouped) {
    providerCaches.set(
      provider,
      buildProviderCache(providerFeeds, entry.timestamp, entry.freshnessDeadlineMs)
    );
  }
}

/**
 * The D1 feed registry is the sole authoritative source. A missing binding,
 * an unhealthy binding, or a read failure all fail closed: callers observe an
 * empty registry (or the errored bit via the *WithStatus exports) and never
 * fall back to Turso or Supabase.
 */
async function loadAuthoritativeFeedRegistry(): Promise<AllFeedsCacheEntry | null> {
  try {
    const d1Snapshot = await readActiveFeedRegistryFromWorkerIfBound();
    if (!d1Snapshot) return null;
    return buildAllFeedsCacheEntry(
      d1Snapshot.feeds,
      Date.now(),
      d1Snapshot.versionHash,
      d1Snapshot.freshnessDeadlineMs,
      includedProvidersFromStatuses(d1Snapshot.providerStatuses)
    );
  } catch (error) {
    logger.warn(
      'Failed to load authoritative feed registry',
      error instanceof Error ? error : undefined
    );
    return null;
  }
}

async function loadAllActiveFeeds(): Promise<AllFeedsCacheEntry | null> {
  if (allFeedsCache && !isAllFeedsCacheStale()) {
    return allFeedsCache;
  }

  if (Date.now() < registryFailureUntilMs) return null;

  // Deduplicate concurrent callers — the cron job and dashboard SSR may
  // both request this in the same tick. A promise stranded by an earlier
  // Worker request is evicted instead of failing this one.
  if (allFeedsFetchPromise) {
    try {
      return await allFeedsFetchPromise;
    } catch (error) {
      if (!isCrossRequestPromiseError(error)) throw error;
      allFeedsFetchPromise = null;
    }
  }

  const generation = cacheGeneration;
  const fetchPromise: Promise<AllFeedsCacheEntry | null> = (async () => {
    try {
      const entry = await loadAuthoritativeFeedRegistry();
      if (!entry) {
        registryFailureUntilMs = Date.now() + REGISTRY_FAILURE_BACKOFF_MS;
        return null;
      }

      if (generation === cacheGeneration) {
        hydrateFeedCaches(entry);
      }
      logger.debug(`Loaded ${entry.feeds.length} active feeds from authoritative registry`);
      return entry;
    } catch (error) {
      registryFailureUntilMs = Date.now() + REGISTRY_FAILURE_BACKOFF_MS;
      logger.warn(
        'Failed to load all active feeds from authoritative registry',
        error instanceof Error ? error : undefined
      );
      return null;
    } finally {
      if (generation === cacheGeneration) allFeedsFetchPromise = null;
    }
  })();

  allFeedsFetchPromise = fetchPromise;

  return fetchPromise;
}

/**
 * Storage key: the DB symbol verbatim, so two feeds that differ only by
 * letter case (`XAUt` vs `XAUT`) both survive instead of one overwriting the
 * other. Callers that iterate the map see every feed the provider has.
 */
function feedKey(symbol: string, chainId: number): string {
  return `${symbol}-${chainId}`;
}

/** Case-insensitive lookup key for O(1) membership checks and resolution. */
function lookupKey(symbol: string, chainId: number): string {
  return `${symbol.toLowerCase()}-${chainId}`;
}

/**
 * True when the symbol still has lower-case letters, i.e. it is the provider's
 * canonical mixed-case spelling rather than an upper-cased copy of it.
 *
 * RedStone's price API is case-sensitive and returns HTTP 500 for upper-cased
 * mixed-case symbols (`XAUt`, `stETH`, `rETH` all fail as `XAUT`/`STETH`/
 * `RETH`). Discovery can upsert both spellings of the same feed, so when they
 * collide in the case-insensitive index the mixed-case one must win.
 */
function hasCanonicalCasing(symbol: string): boolean {
  return symbol !== symbol.toUpperCase();
}

function buildProviderCache(
  feeds: OracleFeed[],
  timestamp: number,
  freshnessDeadlineMs: number | null = null
): FeedCacheEntry {
  const map = new Map<string, OracleFeed>();
  const lookup = new Map<string, OracleFeed>();
  for (const feed of feeds) {
    map.set(feedKey(feed.symbol, feed.chain_id), feed);
    const key = lookupKey(feed.symbol, feed.chain_id);
    const existing = lookup.get(key);
    if (!existing || (hasCanonicalCasing(feed.symbol) && !hasCanonicalCasing(existing.symbol))) {
      lookup.set(key, feed);
    }
  }
  return { feeds: map, lookup, timestamp, freshnessDeadlineMs };
}

function isCacheStale(provider: string): boolean {
  const cache = providerCaches.get(provider);
  if (!cache) return true;
  const nowMs = Date.now();
  return (
    nowMs - cache.timestamp > CACHE_TTL_MS ||
    (cache.freshnessDeadlineMs !== null && nowMs > cache.freshnessDeadlineMs)
  );
}

async function loadFeedsForProvider(provider: string): Promise<Map<string, OracleFeed>> {
  if (allFeedsCache && !isAllFeedsCacheStale()) {
    // Also replace a removed provider's older cache with an authoritative empty
    // registry. A stale positive entry must not re-enable a deactivated feed.
    const cached = providerCaches.get(provider);
    if (cached?.timestamp === allFeedsCache.timestamp) return cached.feeds;
    const entry = buildProviderCache(
      allFeedsCache.feeds.filter((feed) => feed.provider === provider),
      allFeedsCache.timestamp,
      allFeedsCache.freshnessDeadlineMs
    );
    providerCaches.set(provider, entry);
    return entry.feeds;
  }

  // Batch collection and provider-specific adapters share the same authoritative
  // configured authoritative registry so provider lookup does not reach Supabase.
  const allFeeds = await loadAllActiveFeeds();
  if (allFeeds) {
    const cached = providerCaches.get(provider);
    if (cached?.timestamp === allFeeds.timestamp) return cached.feeds;
    return buildProviderCache(
      allFeeds.feeds.filter((feed) => feed.provider === provider),
      allFeeds.timestamp,
      allFeeds.freshnessDeadlineMs
    ).feeds;
  }
  const cache = providerCaches.get(provider);
  if (cache && !isCacheStale(provider)) {
    return cache.feeds;
  }
  return new Map();
}

export function matchesChainId(feed: OracleFeed, chainId?: number): boolean {
  if (chainId === undefined) return true;
  // Solana shares numeric id 0 with chain-agnostic feeds. Never let a
  // source-bound Solana row match an EVM request through the generic 0 rule.
  if (
    feed.chain_id === 0 &&
    resolveOracleFeedBlockchain(feed) === Blockchain.SOLANA &&
    chainId !== 0
  ) {
    return false;
  }
  // chain_id 0 means the feed is chain-agnostic (e.g. Supra, API-offchain).
  return feed.chain_id === 0 || feed.chain_id === chainId;
}

/**
 * Resolve a feed from the database. Returns null if not found or not server-side.
 * This is the generic version used by all oracle providers.
 */
export async function resolveFeed(
  provider: string,
  symbol: string,
  chainId: number
): Promise<OracleFeed | null> {
  if (typeof window !== 'undefined') return null;

  await loadFeedsForProvider(provider);
  const cache = providerCaches.get(provider);
  return cache?.lookup.get(lookupKey(symbol, chainId)) || null;
}

/**
 * Resolve a feed's address field (the primary identifier).
 * Returns null if not found in database.
 */
export async function resolveFeedAddress(
  provider: string,
  symbol: string,
  chainId: number
): Promise<string | null> {
  const feed = await resolveFeed(provider, symbol, chainId);
  return feed?.address || null;
}

/**
 * Resolve the exact active Registry row for a canonical base symbol.
 * Forward-only publishers project `${base}/USD` (or `${base}-USD`), while
 * runtime clients pass the bare base symbol. Matching on the projected symbol
 * keeps the Registry authoritative instead of letting clients silently fall
 * back to hardcoded identities.
 */
export async function resolveRegisteredFeedByBaseSymbol(
  provider: string,
  baseSymbol: string,
  chainId: number
): Promise<OracleFeed | null> {
  const base = baseSymbol.trim().toUpperCase();
  if (!base) return null;
  const { feeds } = await getActiveFeedsMapWithVersion(provider);
  const candidates = [`${base}/USD`, `${base}-USD`, base];
  for (const candidate of candidates) {
    for (const feed of feeds.values()) {
      if (feed.symbol.toUpperCase() !== candidate) continue;
      if (!matchesChainId(feed, chainId)) continue;
      if (candidate.includes('/') && !isUsdDenominatedFeedSymbol(feed.symbol)) continue;
      return feed;
    }
  }
  return null;
}

/** Read the provider view and its version from the same authoritative snapshot. */
export async function getActiveFeedsMapWithVersion(provider: string): Promise<{
  feeds: Map<string, OracleFeed>;
  registryVersionHash: string | null;
  freshnessDeadlineMs: number | null;
}> {
  const all = await loadAllActiveFeeds();
  if (!all || (all.includedProviders && !all.includedProviders.has(provider))) {
    return { feeds: new Map(), registryVersionHash: null, freshnessDeadlineMs: null };
  }
  const cached = providerCaches.get(provider);
  const entry =
    cached?.timestamp === all.timestamp
      ? cached
      : buildProviderCache(
          all.feeds.filter((feed) => feed.provider === provider),
          all.timestamp,
          all.freshnessDeadlineMs
        );
  return {
    feeds: entry.feeds,
    registryVersionHash: all.registryVersionHash,
    freshnessDeadlineMs: all.freshnessDeadlineMs,
  };
}

/**
 * Get the active-feeds Map for a provider, backed by the 5-minute cache.
 * Keyed by the exact DB symbol and chain, so feeds differing only by letter
 * case are both present; use `resolveFeed` for case-insensitive lookup.
 *
 * Exposed so hot-path callers can check membership / iterate without
 * allocating a new array on every request.
 */
export async function getActiveFeedsMap(provider: string): Promise<Map<string, OracleFeed>> {
  return loadFeedsForProvider(provider);
}

/**
 * Synchronous, cache-only check for whether a provider currently has an active
 * feed for a symbol. Reads the already-warm in-memory caches (populated by
 * `loadFeedsForProvider` / `loadAllActiveFeeds`) WITHOUT triggering an async DB
 * load, so it is safe to call from a synchronous context such as
 * `BaseOracleClient.isSymbolSupported` (which is a sync method).
 *
 * Returns false when the cache is cold so the caller can fall back to its
 * curated static symbol list. Used by RedStone's `isSymbolSupported` override:
 * RedStone symbols are case-sensitive (e.g. `etrUSD_FUNDAMENTAL`), and the
 * active-feed registry is the authoritative source for them, so a DB-backed
 * check lets discovered (and mixed-case) feeds count as supported even though
 * they are absent from the all-uppercase static list.
 */
export function isSymbolActiveInCacheSync(provider: string, symbol: string): boolean {
  const normalized = extractBaseSymbol(symbol).toUpperCase();

  // Per-provider cache (case-insensitive index). RedStone feeds are
  // chain-agnostic (chain_id=0), so check the chain-0 key.
  const providerCache = providerCaches.get(provider);
  if (providerCache && !isCacheStale(provider)) {
    if (providerCache.lookup.has(lookupKey(symbol, 0))) return true;
  }

  // Cross-provider aggregate cache — warmed by getAllActiveFeedsByProvider,
  // which resolveProvidersForSymbol awaits before iterating providers.
  if (allFeedsCache && !isAllFeedsCacheStale()) {
    return allFeedsCache.feeds.some(
      (f) => f.provider === provider && extractBaseSymbol(f.symbol).toUpperCase() === normalized
    );
  }

  return false;
}

/**
 * Get the complete active feed rows from the shared registry cache. Unlike
 * the grouped oracle-provider view below, this preserves sync-only rows such
 * as `twap-token` for catalog consumers that expose every active registry
 * provider.
 */
export async function getAllActiveFeedRowsWithStatus(): Promise<{
  feeds: readonly OracleFeed[];
  errored: boolean;
}> {
  const entry = await loadAllActiveFeeds();
  return entry ? { feeds: entry.feeds, errored: false } : { feeds: [], errored: true };
}

/**
 * Get all active feeds grouped by provider, backed by the single
 * cross-provider cache (`loadAllActiveFeeds`). This lets callers that
 * need every provider's feeds (e.g. snapshot collection, which
 * previously called `getActiveFeeds(provider)` N times = N DB queries)
 * pay a single DB round-trip instead.
 *
 * Returns an empty Map when the authoritative registry is unavailable. Callers that need
 * to distinguish that case must use getAllActiveFeedsByProviderWithStatus.
 */
export async function getAllActiveFeedsByProvider(): Promise<Map<string, OracleFeed[]>> {
  return (await getAllActiveFeedsByProviderWithStatus()).feeds;
}

/** Same aggregate view with an explicit failure bit for observability callers.
 * An empty database is a successful empty Map; a database failure is not. */
export async function getAllActiveFeedsByProviderWithStatus(): Promise<{
  feeds: Map<string, OracleFeed[]>;
  errored: boolean;
  registryVersionHash: string | null;
  freshnessDeadlineMs?: number | null;
  /**
   * Providers explicitly included in a forward-only snapshot, or null when the
   * snapshot is a full registry. Callers deciding whether an empty provider
   * list means "deactivated" must treat providers outside this set as omitted
   * (not yet verified), not as deactivated.
   */
  includedProviders?: ReadonlySet<string> | null;
}> {
  const entry = await loadAllActiveFeeds();
  const result = new Map<string, OracleFeed[]>();
  if (!entry) {
    return {
      feeds: result,
      errored: true,
      registryVersionHash: null,
      freshnessDeadlineMs: null,
      includedProviders: null,
    };
  }
  for (const feed of entry.feeds) {
    if (feed.provider === 'twap-token') continue;
    let list = result.get(feed.provider);
    if (!list) {
      list = [];
      result.set(feed.provider, list);
    }
    list.push(feed);
  }
  return {
    feeds: result,
    errored: false,
    registryVersionHash: entry.registryVersionHash,
    freshnessDeadlineMs: entry.freshnessDeadlineMs,
    includedProviders: entry.includedProviders,
  };
}

/**
 * Invalidate every feed-registry cache. The generation guard also prevents an
 * older in-flight DB read from repopulating a stale entry after invalidation.
 */
export function invalidateAllFeedsCache(): void {
  cacheGeneration++;
  allFeedsCache = null;
  allFeedsFetchPromise = null;
  providerCaches.clear();
  registryFailureUntilMs = 0;
}
