import { type OracleFeed } from '@/lib/supabase/queries';
import { getAdminQueries } from '@/lib/supabase/server';
import {
  getTursoPriceClient,
  readTursoFeedRegistryPolicy,
  readTursoPriceWriteMode,
} from '@/lib/turso/price/client';
import {
  canonicalRegistry,
  publishTursoFeedRegistry,
  readTursoFeedRegistry,
} from '@/lib/turso/price/controlPlaneRepository';
import { ensureTursoPriceSchema } from '@/lib/turso/price/schema';
import { createLogger } from '@/lib/utils/logger';
import { Blockchain } from '@/types/oracle';

import { resolveOracleFeedBlockchain } from './feedChain';
import { extractBaseSymbol } from './oracleDataUtils';

const logger = createLogger('DynamicFeedResolver');

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
// A database outage used to be represented as an empty registry, which made
// the snapshot collector skip every candidate and repeatedly retried the same
// failed read for every feed. Keep fallback reads available, but bound retry
// pressure while the registry dependency is unavailable.
const REGISTRY_FAILURE_BACKOFF_MS = 30_000;
// A single transient registry read failure used to abort the whole 15-minute
// snapshot run, which permanently lost that slot (there is no backfill). Retry
// twice inside the same run before declaring the registry unavailable.
const FEED_REGISTRY_RETRY_DELAYS_MS = [2_000, 5_000] as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readActiveFeedsWithRetry(): Promise<{
  feeds: OracleFeed[];
  errored: boolean;
}> {
  const queries = getAdminQueries();
  let result = await queries.getOracleFeedsWithStatus('');

  for (const delayMs of FEED_REGISTRY_RETRY_DELAYS_MS) {
    if (!result.errored) return result;
    logger.warn(`Failed to get oracle feeds; retrying in ${delayMs}ms`, {
      retryDelayMs: delayMs,
    });
    await sleep(delayMs);
    result = await queries.getOracleFeedsWithStatus('');
  }

  return result;
}

interface FeedCacheEntry {
  /** Every active feed, keyed by its exact DB symbol and chain. */
  feeds: Map<string, OracleFeed>;
  /** Case-insensitive index into `feeds`, for O(1) lookup/resolution. */
  lookup: Map<string, OracleFeed>;
  timestamp: number;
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
}

let allFeedsCache: AllFeedsCacheEntry | null = null;
let allFeedsFetchPromise: Promise<AllFeedsCacheEntry | null> | null = null;
let cacheGeneration = 0;
let registryFailureUntilMs = 0;

function isAllFeedsCacheStale(): boolean {
  if (!allFeedsCache) return true;
  return Date.now() - allFeedsCache.timestamp > CACHE_TTL_MS;
}

function buildAllFeedsCacheEntry(feeds: OracleFeed[], timestamp: number): AllFeedsCacheEntry {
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
    registryVersionHash: canonicalRegistry(feeds).versionHash,
    providers: Array.from(providerSet).sort(),
    symbols: Array.from(symbolSet).sort(),
    chainCountByProvider: new Map(
      Array.from(chainCountByProvider.entries()).map(([provider, chains]) => [
        provider,
        chains.size,
      ])
    ),
    timestamp,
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
    providerCaches.set(provider, buildProviderCache(providerFeeds, entry.timestamp));
  }
}

/**
 * In primary mode, the mirrored registry keeps intake independent from a
 * Supabase read. A stale mirror is deliberately rejected: configuration
 * changes such as a deliberate feed deactivation must take effect within the
 * operator-selected maximum age.
 */
async function loadFreshTursoFeedRegistry(): Promise<AllFeedsCacheEntry | null> {
  if (readTursoPriceWriteMode() !== 'primary') return null;
  try {
    const client = getTursoPriceClient();
    await ensureTursoPriceSchema(client);
    const snapshot = await readTursoFeedRegistry(client);
    if (!snapshot) return null;
    const { maxAgeMs } = readTursoFeedRegistryPolicy();
    const ageMs = Date.now() - snapshot.publishedAtMs;
    if (ageMs < 0 || ageMs > maxAgeMs) {
      logger.warn('Turso feed registry mirror is stale', { ageMs, maxAgeMs });
      return null;
    }
    return buildAllFeedsCacheEntry(snapshot.feeds, Date.now());
  } catch (error) {
    // Turso is the primary dependency in this mode. Preserve the Supabase
    // fallback for a bounded recovery attempt, but never let a mirror failure
    // crash unrelated server paths.
    logger.warn(
      'Failed to load Turso feed registry mirror',
      error instanceof Error ? error : undefined
    );
    return null;
  }
}

async function publishFreshTursoFeedRegistry(feeds: OracleFeed[]): Promise<void> {
  if (readTursoPriceWriteMode() !== 'primary') return;
  try {
    const client = getTursoPriceClient();
    await ensureTursoPriceSchema(client);
    await publishTursoFeedRegistry(client, feeds);
  } catch (error) {
    // Supabase remains authoritative for the registry. A mirror write failure
    // must not discard a successful authoritative read or prevent capture.
    logger.warn(
      'Failed to publish Turso feed registry mirror',
      error instanceof Error ? error : undefined
    );
  }
}

async function loadAllActiveFeeds(): Promise<AllFeedsCacheEntry | null> {
  if (allFeedsCache && !isAllFeedsCacheStale()) {
    return allFeedsCache;
  }

  const mirrored = await loadFreshTursoFeedRegistry();
  if (mirrored) {
    hydrateFeedCaches(mirrored);
    logger.debug(`Loaded ${mirrored.feeds.length} active feeds from Turso registry mirror`);
    return mirrored;
  }

  if (Date.now() < registryFailureUntilMs) return null;

  // Deduplicate concurrent callers — the cron job and dashboard SSR may
  // both request this in the same tick.
  if (allFeedsFetchPromise) return allFeedsFetchPromise;

  const generation = cacheGeneration;
  const fetchPromise: Promise<AllFeedsCacheEntry | null> = (async () => {
    try {
      // Empty provider string returns all active feeds (see getOracleFeeds).
      // Retries twice inside this run before the failure is cached.
      const result = await readActiveFeedsWithRetry();
      if (result.errored) {
        registryFailureUntilMs = Date.now() + REGISTRY_FAILURE_BACKOFF_MS;
        return null;
      }
      const feeds = result.feeds;
      const entry = buildAllFeedsCacheEntry(feeds, Date.now());

      // Bootstrap or refresh the Turso mirror only after the complete,
      // authoritative Supabase read succeeds. Cold GitHub/Vercel processes
      // subsequently use Turso and no longer issue a registry query each run.
      await publishFreshTursoFeedRegistry(feeds);

      if (generation === cacheGeneration) {
        // The complete registry already contains each provider's rows. Reuse
        // it for exact-feed validation instead of loading every provider again.
        hydrateFeedCaches(entry);
      }
      logger.debug(
        `Loaded ${feeds.length} active feeds across ${entry.providers.length} providers`
      );
      return entry;
    } catch (error) {
      registryFailureUntilMs = Date.now() + REGISTRY_FAILURE_BACKOFF_MS;
      logger.warn(
        'Failed to load all active feeds from database',
        error instanceof Error ? error : undefined
      );
      // Don't cache null on error so the next call can retry.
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

function buildProviderCache(feeds: OracleFeed[], timestamp: number): FeedCacheEntry {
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
  return { feeds: map, lookup, timestamp };
}

function isCacheStale(provider: string): boolean {
  const cache = providerCaches.get(provider);
  if (!cache) return true;
  return Date.now() - cache.timestamp > CACHE_TTL_MS;
}

async function loadFeedsForProvider(provider: string): Promise<Map<string, OracleFeed>> {
  if (allFeedsCache && !isAllFeedsCacheStale()) {
    // Also replace a removed provider's older cache with an authoritative empty
    // registry. A stale positive entry must not re-enable a deactivated feed.
    const cached = providerCaches.get(provider);
    if (cached?.timestamp === allFeedsCache.timestamp) return cached.feeds;
    const entry = buildProviderCache(
      allFeedsCache.feeds.filter((feed) => feed.provider === provider),
      allFeedsCache.timestamp
    );
    providerCaches.set(provider, entry);
    return entry.feeds;
  }

  // Provider-specific resolver paths (notably individual upstream adapters)
  // must enjoy the same control-plane independence as batch collection. A
  // fresh full mirror can answer this exact request without a Supabase query.
  const mirrored = await loadFreshTursoFeedRegistry();
  if (mirrored) {
    hydrateFeedCaches(mirrored);
    return providerCaches.get(provider)?.feeds ?? new Map();
  }

  const cache = providerCaches.get(provider);
  if (cache && !isCacheStale(provider)) {
    return cache.feeds;
  }
  if (Date.now() < registryFailureUntilMs) return new Map();

  const map = new Map<string, OracleFeed>();
  const lookup = new Map<string, OracleFeed>();
  const generation = cacheGeneration;
  const aggregateAtStart = allFeedsCache;

  try {
    const queries = getAdminQueries();
    const feeds = await queries.getOracleFeeds(provider);

    for (const feed of feeds) {
      map.set(feedKey(feed.symbol, feed.chain_id), feed);

      const key = lookupKey(feed.symbol, feed.chain_id);
      const existing = lookup.get(key);
      if (!existing || (hasCanonicalCasing(feed.symbol) && !hasCanonicalCasing(existing.symbol))) {
        lookup.set(key, feed);
      }
    }

    if (generation === cacheGeneration && allFeedsCache === aggregateAtStart) {
      providerCaches.set(provider, { feeds: map, lookup, timestamp: Date.now() });
    } else if (allFeedsCache && !isAllFeedsCacheStale()) {
      return loadFeedsForProvider(provider);
    }
    logger.debug(`Loaded ${map.size} feeds for ${provider} from database`);
  } catch (error) {
    registryFailureUntilMs = Date.now() + REGISTRY_FAILURE_BACKOFF_MS;
    logger.warn(
      `Failed to load feeds for ${provider} from database`,
      error instanceof Error ? error : undefined
    );
    // Don't cache an empty map on error so the next call can retry.
  }

  return map;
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

// ─── Cross-provider aggregates (backed by `loadAllActiveFeeds`) ──────
// These are used by callers that previously hard-coded the full provider
// list (sync-feeds cron, daily-report cron, dashboard SSR) or the full
// symbol list (reputation service). Each falls back to `fallback` when
// the DB is unreachable or empty, preserving the "DB-first, hard-coded
// fallback" contract documented in project_memory.

/**
 * Get the list of providers that currently have at least one active feed
 * in the database. Returns `fallback` (typically `Object.values(OracleProvider)`)
 * when the DB is unreachable or returns no rows.
 */
export async function getActiveProviders<T extends string>(fallback: readonly T[]): Promise<T[]> {
  const entry = await loadAllActiveFeeds();
  if (!entry || entry.providers.length === 0) return [...fallback];
  // Preserve fallback ordering: keep only providers that exist in the DB,
  // in the order they appear in `fallback`. Unknown DB providers (e.g.
  // 'twap-token' which is a sync-only pseudo-provider) are appended at
  // the end in sorted order.
  const seen = new Set<string>(entry.providers);
  const ordered: T[] = [];
  const remaining: T[] = [];
  for (const p of fallback) {
    if (seen.has(p)) ordered.push(p);
  }
  for (const p of entry.providers) {
    if (!fallback.includes(p as T)) remaining.push(p as T);
  }
  return [...ordered, ...remaining.sort()];
}

/**
 * Get the distinct set of base symbols across all active feeds.
 * Returns `fallback` when the DB is unreachable or returns no rows.
 */
export async function getAllActiveSymbols(fallback: readonly string[]): Promise<string[]> {
  const entry = await loadAllActiveFeeds();
  if (!entry || entry.symbols.length === 0) return [...fallback];
  return [...entry.symbols];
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
 * need every provider's feeds (e.g. the daily-report cron, which
 * previously called `getActiveFeeds(provider)` N times = N DB queries)
 * pay a single DB round-trip instead.
 *
 * Returns an empty Map when the DB is unreachable.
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
}> {
  const entry = await loadAllActiveFeeds();
  const result = new Map<string, OracleFeed[]>();
  if (!entry) return { feeds: result, errored: true, registryVersionHash: null };
  for (const feed of entry.feeds) {
    if (feed.provider === 'twap-token') continue;
    let list = result.get(feed.provider);
    if (!list) {
      list = [];
      result.set(feed.provider, list);
    }
    list.push(feed);
  }
  return { feeds: result, errored: false, registryVersionHash: entry.registryVersionHash };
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
