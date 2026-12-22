/**
 * Shared oracle price-snapshot collection logic.
 *
 * Extracted from `src/app/api/cron/daily-report/route.ts` so the same pipeline
 * runs from BOTH the Vercel cron route AND the GitHub Actions
 * `scripts/collect-snapshot.ts` job. The GH Actions job escapes Vercel's 60s
 * serverless timeout and runs at the 30-minute cadence, dual-writing to
 * `hourly_price_snapshots` (upsert, for the daily report) and a
 * policy-controlled `price_snapshots` history for ML/anomaly detection.
 *
 * The route's behaviour is unchanged: `collectSnapshot()` performs exactly the
 * steps the old GET handler did (fetch → consensus → build inputs → upsert
 * hourly → feed health → deactivate stale). The fine-grained `price_snapshots`
 * insert is intentionally left to the script caller so the route's writes stay
 * identical to before.
 */
import { calculateConsensusPrice, type ConsensusPriceInput } from '@/lib/analytics/consensusPrice';
import { fetchPriceWithDatabase } from '@/lib/oracles/base/databaseOperations';
import { getDefaultFactory } from '@/lib/oracles/factory';
import { resolveOracleAgeSeconds } from '@/lib/oracles/oracleAge';
import { getAllActiveFeedsByProviderWithStatus } from '@/lib/oracles/utils/dynamicFeedResolver';
import { resolveOracleFeedBlockchain } from '@/lib/oracles/utils/feedChain';
import { extractBaseSymbol, isUsdDenominatedFeedSymbol } from '@/lib/oracles/utils/oracleDataUtils';
import { getRpcUsage, rpcUsageSince } from '@/lib/oracles/utils/rpcClientWithFallback';
import { flushRpcMetadataCache, primeRpcMetadataCache } from '@/lib/oracles/utils/rpcMetadataCache';
import {
  type SnapshotBatchPriceClient,
  type SnapshotBatchPriceRequest,
} from '@/lib/oracles/utils/snapshotBatch';
import { REPORT_ASSETS, REPORT_PROVIDERS } from '@/lib/reports/constants';
import {
  isFeedReservePlanAssetSymbol,
  isUnboundP1AssetSymbol,
} from '@/lib/reports/feedReserveSymbols';
import { upsertHourlySnapshots } from '@/lib/reports/hourlySnapshotPersistence';
import { oracleSourceMetadataSchema } from '@/lib/reports/types';
import type { HourlySnapshotInput } from '@/lib/reports/types';
import { type OracleFeed } from '@/lib/supabase/queries';
import { getAdminQueries } from '@/lib/supabase/server';
import { mapWithConcurrency } from '@/lib/utils/concurrency';
import { createLogger } from '@/lib/utils/logger';
import { calculateMedian } from '@/lib/utils/statistics';
import { Blockchain, OracleProvider, type PriceData } from '@/types/oracle';
import { FailureMode } from '@/types/oracle/signals';

const logger = createLogger('DailyReportSnapshot');

// Bound parallel upstream oracle fetches so the daily cron does not fan out
// hundreds of simultaneous HTTP/RPC requests + DB writes, which previously
// saturated the event loop and tripped upstream rate limits.
const REPORT_FETCH_CONCURRENCY = 8;
// Rotate non-report feeds instead of issuing thousands of extra calls per tick.
const ADDITIONAL_HEALTH_LIMIT = 100;
const ADDITIONAL_HEALTH_TIMEOUT_MS = 10_000;
// Report and health collection both defer P1 assets until a market-specific
// identity and consumer binding is available.
const reportAssets = REPORT_ASSETS.filter((symbol) => !isUnboundP1AssetSymbol(symbol));
const reportSymbols = new Set<string>(reportAssets);

function lastHealthCheck(feed: OracleFeed): number {
  return Math.max(
    Date.parse(feed.last_success_at ?? '') || 0,
    Date.parse(feed.last_failure_at ?? '') || 0
  );
}

// DECIMAL(24, 8) max absolute value
const MAX_SNAPSHOT_PRICE = 9_999_999_999_999_999.99999999;
// DECIMAL(10, 4) max absolute value
const MAX_DEVIATION_PCT = 9_999.9999;

/**
 * Keep the selector for migration reporting while using the canonical
 * snapshot stream as the only retained price history.
 *
 * `price_snapshots` retains every collected core-asset observation; adaptive
 * feeds retain an hourly baseline plus material changes. `price_records` is
 * intentionally not migrated; current source row counts are zero.
 */
export function selectPriceRecordsForPersistence(
  prices: PriceData[],
  snapshotTs: Date
): PriceData[] {
  const isHourlyCheckpoint = snapshotTs.getUTCMinutes() === 0;
  if (isHourlyCheckpoint) return prices;

  return prices.filter(
    (price) =>
      price.metadataFallback === true ||
      price.dataSource === 'fallback' ||
      (price.failureMode !== undefined && price.failureMode !== FailureMode.NONE)
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function sanitizePriceForSnapshot(
  price: number
): { valid: true; price: number } | { valid: false; reason: string } {
  if (!isFiniteNumber(price) || price <= 0) {
    return { valid: false, reason: 'price is not a positive finite number' };
  }
  if (price > MAX_SNAPSHOT_PRICE) {
    return { valid: false, reason: `price ${price} exceeds DECIMAL(24,8) range` };
  }
  return { valid: true, price };
}

function sanitizeDeviationPct(value: number): number {
  if (!isFiniteNumber(value)) return 0;
  return Math.max(-MAX_DEVIATION_PCT, Math.min(MAX_DEVIATION_PCT, value));
}

export interface BatchResultItem {
  provider: string;
  symbol: string;
  chain?: string;
  // Numeric chain_id of the feed this result was sampled from, used to
  // update feed health against the correct DB row.
  feedChainId?: number;
  // The feed's actual `symbol` as stored in oracle_feeds (e.g. api3 stores
  // "BTC/USD" while chainlink stores "BTC"). Health updates must match the
  // DB row by this exact symbol — passing the base symbol (REPORT_ASSETS)
  // would silently no-op for providers that suffix the quote currency,
  // leaving broken feeds' consecutive_failures stuck at 0 so they never
  // auto-deactivate. Falls back to `symbol` when the result did not come
  // from a matched DB feed (unseeded-provider fallback path).
  feedSymbol?: string;
  /** Address of the exact registry feed queried for this result. */
  feedAddress?: string;
  registryVersionHash?: string;
  /** Adapter read duration, including cache and feed-health bookkeeping. */
  latencyMs?: number;
  price: PriceData | null;
  error: string | null;
  skipped: boolean;
  /** Non-report feed sampled only for lifecycle health. */
  healthOnly?: boolean;
}

async function fetchBatchPrices(
  includeAdditionalHealthChecks: boolean,
  reuseRpcMetadata: boolean
): Promise<{ results: BatchResultItem[]; registryErrored: boolean }> {
  const factory = getDefaultFactory();
  const queries: {
    provider: OracleProvider;
    symbol: string;
    chain?: Blockchain;
    feedChainId?: number;
    feedSymbol?: string;
    feedAddress?: string;
    registryVersionHash?: string;
    healthOnly?: boolean;
  }[] = [];
  const skipped: BatchResultItem[] = [];

  // Load ALL active feeds in a single DB query (cached 5 minutes) instead
  // of issuing one `getActiveFeeds(provider)` call per provider. The
  // previous loop fanned out to N parallel DB queries on every cron tick.
  const feedRegistry = await getAllActiveFeedsByProviderWithStatus();
  const activeFeedsByProvider = feedRegistry.feeds;

  // Preserve each provider's registry order while matching report assets in
  // constant time instead of scanning its feeds once per asset.
  const reportFeedsByProvider = new Map<OracleProvider, Map<string, OracleFeed[]>>();
  for (const provider of REPORT_PROVIDERS) {
    const feedsBySymbol = new Map<string, OracleFeed[]>();
    for (const feed of activeFeedsByProvider.get(provider) ?? []) {
      const baseSymbol = extractBaseSymbol(feed.symbol).toUpperCase();
      if (!reportSymbols.has(baseSymbol) || !isUsdDenominatedFeedSymbol(feed.symbol)) continue;
      const matches = feedsBySymbol.get(baseSymbol) ?? [];
      matches.push(feed);
      feedsBySymbol.set(baseSymbol, matches);
    }
    reportFeedsByProvider.set(provider, feedsBySymbol);
  }

  for (const symbol of reportAssets) {
    for (const provider of REPORT_PROVIDERS) {
      const upperSymbol = symbol.toUpperCase();
      const client = factory.getClient(provider);

      // Match every active feed for this symbol across ALL chains so
      // multi-chain providers (e.g. API3 on BSC/Polygon/Arbitrum) are
      // sampled per-chain instead of only on the client's default chain.
      //
      // We trust the DB as the source of truth: sync-feeds cron verifies
      // each feed by probing a live price before upserting is_active=true,
      // and auto-deactivates feeds with 3+ consecutive failures. So if a
      // feed is active in the DB, it should be safe to query. We do NOT
      // gate on client.isSymbolSupported(symbol, chain) here because the
      // hardcoded per-chain support lists (e.g. API3_AVAILABLE_PAIRS) can
      // lag behind the DB — the discovery cron may find new feeds that
      // aren't yet reflected in the constants file, and filtering them
      // out would block legitimate, verified feeds from being sampled.
      const matchedFeeds = reportFeedsByProvider.get(provider)?.get(upperSymbol) ?? [];

      if (matchedFeeds.length > 0) {
        for (const feed of matchedFeeds) {
          queries.push({
            provider,
            symbol,
            chain: resolveOracleFeedBlockchain(feed),
            feedChainId: feed.chain_id,
            feedSymbol: feed.symbol,
            feedAddress: feed.address,
            registryVersionHash: feedRegistry.registryVersionHash ?? undefined,
          });
        }
      } else if (feedRegistry.errored) {
        // The registry could not be read at all. Only in that degraded state
        // may the collector fall back to the client-level curated list. A
        // successful registry read with zero active feeds is authoritative:
        // it can mean discovery deliberately failed closed for that provider
        // (for example an unavailable official endpoint), and querying a
        // stale static list would create false report failures.
        if (client.isSymbolSupported(symbol)) {
          queries.push({ provider, symbol });
        } else {
          skipped.push({
            provider,
            symbol,
            price: null,
            error: 'Symbol not supported by provider',
            skipped: true,
          });
        }
      } else {
        // The registry loaded successfully, but this provider has no active
        // matching feed. It was either never discovered, deliberately left
        // inactive, or auto-deactivated after persistent failures. Skip it
        // instead of recording a false fetch failure.
        skipped.push({
          provider,
          symbol,
          price: null,
          error: 'Symbol not in active feeds',
          skipped: true,
        });
      }
    }
  }

  const healthFeeds = Array.from(activeFeedsByProvider.values())
    .flat()
    .filter(
      (feed) =>
        REPORT_PROVIDERS.includes(feed.provider as OracleProvider) &&
        isUsdDenominatedFeedSymbol(feed.symbol) &&
        !reportSymbols.has(extractBaseSymbol(feed.symbol).toUpperCase()) &&
        isFeedReservePlanAssetSymbol(extractBaseSymbol(feed.symbol)) &&
        !isUnboundP1AssetSymbol(extractBaseSymbol(feed.symbol))
    )
    .sort(
      (a, b) =>
        lastHealthCheck(a) - lastHealthCheck(b) ||
        `${a.provider}:${a.symbol}:${a.chain_id}`.localeCompare(
          `${b.provider}:${b.symbol}:${b.chain_id}`
        )
    )
    .slice(0, includeAdditionalHealthChecks ? ADDITIONAL_HEALTH_LIMIT : 0);
  for (const feed of healthFeeds) {
    queries.push({
      provider: feed.provider as OracleProvider,
      symbol: extractBaseSymbol(feed.symbol).toUpperCase(),
      chain: resolveOracleFeedBlockchain(feed),
      feedChainId: feed.chain_id,
      feedSymbol: feed.symbol,
      feedAddress: feed.address,
      registryVersionHash: feedRegistry.registryVersionHash ?? undefined,
      healthOnly: true,
    });
  }

  logger.info(
    `Price batch: ${queries.length} queries, ${skipped.length} unsupported pairs skipped`
  );

  const rpcBefore = getRpcUsage();
  const preloaded = reuseRpcMetadata ? await primeRpcMetadataCache() : 0;

  type SnapshotQuery = (typeof queries)[number];
  const fetchOne = async ({
    provider,
    symbol,
    chain,
    feedChainId,
    feedSymbol,
    feedAddress,
    registryVersionHash,
    healthOnly,
  }: SnapshotQuery): Promise<BatchResultItem> => {
    const startedAt = performance.now();
    const latencyMs = () => Math.round(performance.now() - startedAt);
    try {
      const price = await fetchPriceWithDatabase(
        provider,
        symbol,
        chain,
        true,
        true,
        healthOnly ? AbortSignal.timeout(ADDITIONAL_HEALTH_TIMEOUT_MS) : undefined,
        feedSymbol
      );
      const check = sanitizePriceForSnapshot(price.price);
      if (!check.valid) {
        logger.warn(`Price validation failed for ${provider}/${symbol}: ${check.reason}`);
        return {
          provider,
          symbol,
          feedChainId,
          feedSymbol,
          feedAddress,
          registryVersionHash,
          healthOnly,
          price: null,
          error: `Price validation failed: ${check.reason}`,
          skipped: false,
          latencyMs: latencyMs(),
        };
      }
      return {
        provider,
        symbol,
        feedChainId,
        feedSymbol,
        feedAddress,
        registryVersionHash,
        healthOnly,
        price,
        error: null,
        skipped: false,
        latencyMs: latencyMs(),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.warn(`Price fetch failed for ${provider}/${symbol}: ${message}`);
      return {
        provider,
        symbol,
        feedChainId,
        feedSymbol,
        feedAddress,
        registryVersionHash,
        healthOnly,
        price: null,
        error: message,
        skipped: false,
        latencyMs: latencyMs(),
      };
    }
  };

  const hasSnapshotBatchCapability = (client: unknown): client is SnapshotBatchPriceClient =>
    !!client &&
    typeof client === 'object' &&
    'getSnapshotPricesBatch' in client &&
    typeof client.getSnapshotPricesBatch === 'function';
  const validEvmAddress = (address: string | undefined): address is `0x${string}` =>
    typeof address === 'string' && /^0x[0-9a-f]{40}$/i.test(address);
  const isSnapshotBatchEligible = (query: SnapshotQuery): boolean => {
    if (!query.chain || query.feedChainId === undefined) return false;
    switch (query.provider) {
      case OracleProvider.CHAINLINK:
        return query.chain === Blockchain.SOLANA || validEvmAddress(query.feedAddress);
      case OracleProvider.PYTH:
        return query.chain === Blockchain.SOLANA;
      case OracleProvider.STORK:
        return (
          query.chain === Blockchain.BNB_CHAIN ||
          query.chain === Blockchain.BASE ||
          query.chain === Blockchain.HYPEREVM
        );
      case OracleProvider.TWAP:
        return true;
      default:
        return false;
    }
  };

  type IndexedQuery = { index: number; query: SnapshotQuery };
  type FetchTask =
    | { kind: 'single'; entry: IndexedQuery }
    | { kind: 'batch'; entries: IndexedQuery[] };
  const batchGroups = new Map<string, IndexedQuery[]>();
  const tasks: FetchTask[] = [];
  for (const [index, query] of queries.entries()) {
    // A batch is deliberately limited to active registry feeds with an
    // explicit chain. The generic/fallback query path below retains all
    // existing database gates and client behaviour for every other source.
    if (isSnapshotBatchEligible(query)) {
      const key = `${query.provider}:${query.feedChainId}:${query.healthOnly ? 'health' : 'report'}`;
      const entries = batchGroups.get(key) ?? [];
      entries.push({ index, query });
      batchGroups.set(key, entries);
    } else {
      tasks.push({ kind: 'single', entry: { index, query } });
    }
  }
  const multicallPlan = Array.from(batchGroups.values()).reduce(
    (plan, entries) => {
      const provider = entries[0]?.query.provider;
      if (provider) plan[provider] = (plan[provider] ?? 0) + entries.length;
      return plan;
    },
    {} as Record<string, number>
  );
  if (batchGroups.size > 0) {
    logger.info('Snapshot Multicall plan', {
      batches: batchGroups.size,
      feeds: Object.values(multicallPlan).reduce((total, count) => total + count, 0),
      byProvider: multicallPlan,
    });
  }
  for (const entries of batchGroups.values()) tasks.push({ kind: 'batch', entries });

  const taskResults = await mapWithConcurrency(tasks, REPORT_FETCH_CONCURRENCY, async (task) => {
    if (task.kind === 'single') {
      return [{ index: task.entry.index, result: await fetchOne(task.entry.query) }];
    }
    const first = task.entries[0].query;
    const client = factory.getClient(first.provider);
    if (!hasSnapshotBatchCapability(client)) {
      return Promise.all(
        task.entries.map(async (entry) => ({
          index: entry.index,
          result: await fetchOne(entry.query),
        }))
      );
    }
    const startedAt = performance.now();
    const requestById = new Map<string, IndexedQuery>();
    const requests: SnapshotBatchPriceRequest[] = task.entries.map((entry) => {
      const id = `snapshot-${entry.index}`;
      requestById.set(id, entry);
      return {
        id,
        symbol: entry.query.symbol,
        chain: entry.query.chain!,
        // TWAP does not consume the registry address. For Chainlink it pins
        // the aggregate read to the exact active feed we just selected.
        feedAddress: validEvmAddress(entry.query.feedAddress) ? entry.query.feedAddress : undefined,
      };
    });
    try {
      const batch = await client.getSnapshotPricesBatch(
        requests,
        first.healthOnly ? AbortSignal.timeout(ADDITIONAL_HEALTH_TIMEOUT_MS) : undefined
      );
      const resultById = new Map(batch.map((result) => [result.id, result]));
      return task.entries.map((entry) => {
        const id = `snapshot-${entry.index}`;
        const outcome = resultById.get(id);
        const latencyMs = Math.round(performance.now() - startedAt);
        if (!outcome) {
          return {
            index: entry.index,
            result: {
              provider: entry.query.provider,
              symbol: entry.query.symbol,
              feedChainId: entry.query.feedChainId,
              feedSymbol: entry.query.feedSymbol,
              feedAddress: entry.query.feedAddress,
              registryVersionHash: entry.query.registryVersionHash,
              healthOnly: entry.query.healthOnly,
              price: null,
              error: 'Missing Multicall batch result',
              skipped: false,
              latencyMs,
            } satisfies BatchResultItem,
          };
        }
        const check = outcome.price ? sanitizePriceForSnapshot(outcome.price.price) : null;
        return {
          index: entry.index,
          result: {
            provider: entry.query.provider,
            symbol: entry.query.symbol,
            feedChainId: entry.query.feedChainId,
            feedSymbol: entry.query.feedSymbol,
            feedAddress: entry.query.feedAddress,
            registryVersionHash: entry.query.registryVersionHash,
            healthOnly: entry.query.healthOnly,
            price: check?.valid ? outcome.price : null,
            error:
              outcome.error?.message ??
              (check && !check.valid ? `Price validation failed: ${check.reason}` : null),
            skipped: false,
            latencyMs,
          } satisfies BatchResultItem,
        };
      });
    } catch (error) {
      // This protects the collector if an adapter capability itself throws
      // before producing per-feed fallback results. Use the unmodified path.
      logger.warn('Snapshot Multicall batch setup failed; using individual reads', {
        provider: first.provider,
        chain: first.chain,
        error: error instanceof Error ? error.message : String(error),
      });
      return Promise.all(
        task.entries.map(async (entry) => ({
          index: entry.index,
          result: await fetchOne(entry.query),
        }))
      );
    }
  });
  const fetched = taskResults
    .flat()
    .sort((a, b) => a.index - b.index)
    .map(({ result }) => result);

  const persisted = reuseRpcMetadata ? await flushRpcMetadataCache() : 0;
  logger.info('Snapshot RPC resource usage', {
    metadataPreloaded: preloaded,
    metadataPersisted: persisted,
    rpc: rpcUsageSince(rpcBefore),
  });
  return { results: [...fetched, ...skipped], registryErrored: feedRegistry.errored };
}

const PROVIDER_SOURCE_FIELDS = [
  'source',
  'dataSource',
  'decimals',
  'roundId',
  'answeredInRound',
  'version',
  'startedAt',
  'priceId',
  'exponent',
  'conf',
  'publishTime',
  'dapiName',
  'proxyAddress',
  'pairIndex',
  'dataAge',
  'feedId',
  'numOracles',
  'verificationLevel',
  'poolAddress',
  'feeTier',
  'tick',
  'twapInterval',
  'twapPrice',
  'spotPrice',
  'liquidity',
  'failureMode',
] as const satisfies readonly (keyof PriceData)[];

const VERIFICATION_SOURCE_FIELDS = [
  'type',
  'contractAddress',
  'chainId',
  'method',
  'blockNumber',
  'feedHash',
  'sourceTimestamp',
  'valueExponent',
  'assetId',
  'maxStalenessSeconds',
  'priceDeviationPercent',
  'quoteType',
  'quorumStatus',
  'signatureScheme',
  'recoveryId',
] as const satisfies readonly (keyof NonNullable<PriceData['verification']>)[];

function addSourceValue(
  target: Record<string, string | number | boolean | null>,
  key: string,
  value: unknown
): void {
  if (typeof value === 'string') {
    const bounded = value.trim();
    if (bounded.length > 0 && bounded.length <= 256) target[key] = bounded;
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    target[key] = value;
  } else if (typeof value === 'boolean') {
    target[key] = value;
  }
}

function buildOracleSourceMetadata(item: BatchResultItem): HourlySnapshotInput['sourceMetadata'] {
  const metadata: Record<string, string | number | boolean | null> = {};
  addSourceValue(metadata, 'feedSymbol', item.feedSymbol);
  addSourceValue(metadata, 'feedAddress', item.feedAddress);
  addSourceValue(metadata, 'registryVersionHash', item.registryVersionHash);

  if (item.price) {
    for (const field of PROVIDER_SOURCE_FIELDS) {
      addSourceValue(metadata, field, item.price[field]);
    }
    if (item.price.verification) {
      for (const field of VERIFICATION_SOURCE_FIELDS) {
        addSourceValue(metadata, `verification.${field}`, item.price.verification[field]);
      }
    }
  }

  // No signatures, signer payloads, checksums, or unbounded adapter payloads
  // are retained in this long-lived aggregate. These fields are enough to
  // identify the feed and interpret provider-native rounds/scales.
  const keys = Object.keys(metadata);
  while (keys.length > 0) {
    const parsed = oracleSourceMetadataSchema.safeParse(metadata);
    if (parsed.success) return parsed.data;
    delete metadata[keys.pop()!];
  }
  return null;
}

/**
 * Collapse multiple chains/feeds from one provider to one independent provider
 * vote. The provider price is the median of its successful feeds; freshness and
 * confidence metadata are combined conservatively.
 */
export function buildProviderConsensusInputs(items: BatchResultItem[]): ConsensusPriceInput[] {
  const byProvider = new Map<string, PriceData[]>();

  for (const item of items) {
    if (!item.price || item.price.price <= 0 || !Number.isFinite(item.price.price)) continue;
    // A shadow-only observation is valuable for feed-health and divergence
    // monitoring, but it has not passed the source-overlap / promotion review
    // required to influence strict historical consensus. Keep the raw snapshot
    // row elsewhere in this collector; exclude it only from this aggregate.
    if (item.price.countsTowardOracleQuorum === false) continue;
    const prices = byProvider.get(item.provider) ?? [];
    prices.push(item.price);
    byProvider.set(item.provider, prices);
  }

  return Array.from(byProvider, ([provider, prices]) => {
    const ingestionTimestamps = prices
      .map((price) => price.ingestionTimestamp)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    const confidences = prices
      .map((price) => price.confidence)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    const dataAges = prices
      .map((price) => resolveOracleAgeSeconds(price))
      .filter((value): value is number => value !== null);

    return {
      provider,
      price: calculateMedian(prices.map((price) => price.price)),
      timestamp: Math.min(...prices.map((price) => price.timestamp)),
      ingestionTimestamp:
        ingestionTimestamps.length > 0 ? Math.min(...ingestionTimestamps) : undefined,
      dataAgeSeconds: dataAges.length > 0 ? Math.max(...dataAges) : undefined,
      confidence: confidences.length > 0 ? Math.min(...confidences) : undefined,
    };
  });
}

function calculateConsensusBySymbol(results: BatchResultItem[]): Record<string, { price: number }> {
  const bySymbol = new Map<string, BatchResultItem[]>();

  for (const item of results) {
    if (item.healthOnly || !item.price || item.price.price <= 0) continue;
    const list = bySymbol.get(item.symbol) ?? [];
    list.push(item);
    bySymbol.set(item.symbol, list);
  }

  const consensusBySymbol: Record<string, { price: number }> = {};

  for (const [symbol, items] of bySymbol) {
    const inputs = buildProviderConsensusInputs(items);

    try {
      const consensus = calculateConsensusPrice(inputs, 'weighted_median', `${symbol}/USD`);
      if (consensus.price > 0) {
        consensusBySymbol[symbol] = { price: consensus.price };
      }
    } catch {
      logger.warn(`Failed to calculate consensus for ${symbol}`);
    }
  }

  return consensusBySymbol;
}

/**
 * Map raw batch-fetch results into the `HourlySnapshotInput` rows that
 * `upsertHourlySnapshots` consumes.
 *
 * Extracted from the route handler so the most intricate pure logic —
 * consensus-price gating, deviation calculation + clamping, data-age, and
 * success determination — is unit-testable without booting the full cron
 * pipeline (DB, oracle factory, network). `now` is injectable for deterministic
 * `dataAgeSeconds` assertions in tests.
 */
export function buildSnapshotInputs(
  results: BatchResultItem[],
  consensusBySymbol: Record<string, { price: number }>,
  snapshotHour: Date,
  now: number = Date.now()
): HourlySnapshotInput[] {
  return results
    .filter((item) => !item.skipped && !item.healthOnly)
    .map((item): HourlySnapshotInput => {
      const rawConsensus = item.symbol ? consensusBySymbol[item.symbol] : undefined;
      const consensusPrice =
        rawConsensus && rawConsensus.price > 0 && rawConsensus.price <= MAX_SNAPSHOT_PRICE
          ? rawConsensus.price
          : null;

      let deviationPct: number | null = null;
      if (consensusPrice && item.price && item.price.price > 0) {
        const rawDeviation = ((item.price.price - consensusPrice) / consensusPrice) * 100;
        deviationPct = sanitizeDeviationPct(rawDeviation);
        if (rawDeviation !== deviationPct) {
          logger.warn(
            `Deviation clamped for ${item.provider}/${item.symbol}: ${rawDeviation} -> ${deviationPct}`
          );
        }
      }

      // Use the shared oracle-age resolver so snapshot writes and live
      // pre-trade agree on what "age" means. It prefers an explicit per-oracle
      // `dataAge`, trusts `item.price.timestamp` only for on-chain providers
      // (their timestamp IS the oracle update time), and returns null for
      // off-chain aggregators whose `timestamp` is a publish time — so their
      // cadence baseline stays null instead of being fabricated as "seconds old".
      const dataAgeSeconds = item.price ? resolveOracleAgeSeconds(item.price, now) : null;

      const priceCheck = item.price ? sanitizePriceForSnapshot(item.price.price) : null;
      const isSuccess = item.error === null && priceCheck?.valid === true;

      return {
        snapshotHour,
        provider: item.provider as OracleProvider,
        symbol: item.symbol,
        chainId: item.feedChainId ?? 0,
        price: priceCheck?.valid ? priceCheck.price : 0,
        consensusPrice,
        deviationPct,
        latencyMs:
          item.latencyMs !== undefined && Number.isFinite(item.latencyMs) && item.latencyMs >= 0
            ? item.latencyMs
            : null,
        dataAgeSeconds,
        confidence: item.price?.confidence ?? null,
        isSuccess,
        errorMessage: item.error,
        sourceMetadata: buildOracleSourceMetadata(item),
      };
    });
}

/**
 * Collapse snapshot inputs to at most ONE row per
 * `(provider, symbol, chain_id)` — the unique key of `hourly_price_snapshots`
 * (`hourly_price_snapshots_hour_provider_symbol_chain_uq`, migration 0017).
 *
 * WHY this is needed: `oracle_feeds` is keyed per feed
 * (`provider, symbol, chain_id`), so a single asset can have several ACTIVE
 * feeds that all resolve to the SAME base symbol at the snapshot layer — e.g.
 * RedStone's chain-agnostic "ETH" and "ETH/USDC" both collapse to base "ETH" on
 * `chain_id = 0` (via `extractBaseSymbol`). `fetchBatchPrices` legitimately
 * pushes one query per matched feed, so without this collapse `upsert(...)`
 * inside `upsertHourlySnapshots` would target the same unique row twice in a
 * single statement and PostgreSQL throws
 * "ON CONFLICT DO UPDATE command cannot affect row a second time", failing the
 * whole collection run. This is a latent bug exposed when feed discovery started
 * producing quote-suffixed chain-agnostic feeds.
 *
 * The chosen row keeps the most useful price: prefer a successful fetch; among
 * successes the first seen wins (prices for the same asset are near-identical,
 * so the row *identity* — not the exact value — is what must stay stable). A
 * failed row is still kept when no success exists, so the hourly table still
 * records the failure signal for that (provider, asset, chain).
 *
 * Feed health (`buildFeedHealthUpdates`) is computed from the RAW `results`
 * array, so every sampled feed is still updated. Consensus first collapses the
 * raw rows to one median vote per provider, preventing multi-chain providers
 * from receiving extra weight.
 *
 * Pure + deterministic → unit-testable without DB or network.
 */
export function dedupeHourlySnapshotInputs(inputs: HourlySnapshotInput[]): HourlySnapshotInput[] {
  const best = new Map<string, HourlySnapshotInput>();
  for (const input of inputs) {
    const key = `${input.provider}|${input.symbol}|${input.chainId}`;
    const current = best.get(key);
    // Prefer a successful row; once we hold a success, keep the first one
    // (stable, near-identical asset price keeps the upserted row identity fixed).
    if (!current || (!current.isSuccess && input.isSuccess)) {
      best.set(key, input);
    }
  }
  return [...best.values()];
}

/**
 * Map raw batch-fetch results into the feed-health update payload consumed by
 * `batchUpdateFeedHealth`.
 *
 * Extracted from the route handler so the symbol-matching logic is unit-
 * testable. Each result carries the `feedChainId` and `feedSymbol` of the DB
 * feed it was sampled from (populated in `fetchBatchPrices`), so health is
 * updated against the correct DB row.
 *
 * CRITICAL: `feedSymbol` (the feed's actual stored symbol, e.g. api3's
 * "BTC/USD") must be used — not the base `symbol` from REPORT_ASSETS — because
 * `batch_update_feed_health` matches the oracle_feeds row by exact symbol.
 * Passing the base symbol ("BTC") for a provider that stores "BTC/USD" would
 * match no row, leaving consecutive_failures stuck at 0 so broken feeds can
 * never auto-deactivate. Falls back to `symbol` only for results that did not
 * come from a matched DB feed (unseeded-provider fallback path).
 */
export function buildFeedHealthUpdates(
  results: BatchResultItem[]
): Array<{ provider: string; symbol: string; chainId: number; isSuccess: boolean }> {
  return results
    .filter((r) => !r.skipped)
    .map((r) => ({
      provider: r.provider,
      symbol: r.feedSymbol ?? r.symbol,
      chainId: r.feedChainId ?? 0,
      isSuccess: r.error === null && r.price !== null,
    }));
}

/** Error carrying the pipeline stage that failed, for structured logging. */
export class SnapshotCollectionError extends Error {
  readonly stage: string;
  constructor(stage: string, message: string) {
    super(message);
    this.name = 'SnapshotCollectionError';
    this.stage = stage;
  }
}

export interface SnapshotCollectionResult {
  snapshotDate: string;
  snapshotHour: Date;
  /** Precise run timestamp; the script uses this as `price_snapshots.snapshot_ts`. */
  snapshotTs: Date;
  results: BatchResultItem[];
  inputs: HourlySnapshotInput[];
  /** Selected rich observations, held for post-capture best-effort persistence when requested. */
  priceRecords: PriceData[];
  /**
   * One normalized health observation per probed feed. The Actions collector
   * passes these to the post-commit lifecycle step; normal API callers keep
   * the existing immediate path.
   */
  healthUpdates: Array<{ provider: string; symbol: string; chainId: number; isSuccess: boolean }>;
  insertedHourly: number;
  updatedHealth: number;
  deactivated: number;
}

export const DEFAULT_SNAPSHOT_SLOT_INTERVAL_MS = 30 * 60 * 1000;
const LEGACY_SNAPSHOT_SLOT_INTERVAL_MS = 15 * 60 * 1000;

function assertSnapshotSlotInterval(intervalMs: number): void {
  if (
    intervalMs !== DEFAULT_SNAPSHOT_SLOT_INTERVAL_MS &&
    intervalMs !== LEGACY_SNAPSHOT_SLOT_INTERVAL_MS
  ) {
    throw new SnapshotCollectionError(
      'invalid_slot_interval',
      `snapshot slot interval must be 900000 or 1800000ms; received ${intervalMs}`
    );
  }
}

/**
 * Return the stable collection slot used as the fine-grained
 * snapshot natural key. Dispatcher-provided schedule times survive retries;
 * manual/fallback runs are deterministically bucketed by their start time.
 */
export function resolveSnapshotSlot(
  scheduledFor?: string,
  now: Date = new Date(),
  intervalMs = DEFAULT_SNAPSHOT_SLOT_INTERVAL_MS
): Date {
  assertSnapshotSlotInterval(intervalMs);
  const scheduled = scheduledFor ? new Date(scheduledFor) : null;
  const base = scheduled && Number.isFinite(scheduled.getTime()) ? scheduled : now;
  return new Date(Math.floor(base.getTime() / intervalMs) * intervalMs);
}

/**
 * Strict slot resolution for scheduled runs. The runner clock is never used as
 * a fallback: a delayed dispatch that fell back to `new Date()` wrote a later
 * slot than the scheduler intended (observed at 2026-11-04 09:00/10:00).
 */
export function resolveRequiredSnapshotSlot(
  scheduledFor: string | undefined,
  now: Date = new Date(),
  intervalMs = DEFAULT_SNAPSHOT_SLOT_INTERVAL_MS
): Date {
  if (!scheduledFor || scheduledFor.trim() === '') {
    throw new SnapshotCollectionError(
      'missing_scheduled_for',
      'scheduled_for is required to resolve the snapshot slot'
    );
  }
  if (!Number.isFinite(new Date(scheduledFor).getTime())) {
    throw new SnapshotCollectionError(
      'invalid_scheduled_for',
      `scheduled_for is not a parseable timestamp: ${scheduledFor}`
    );
  }
  return resolveSnapshotSlot(scheduledFor, now, intervalMs);
}

/**
 * Run the full snapshot collection pipeline:
 *   fetch all active feeds → consensus → build inputs → upsert hourly
 *   snapshots → update feed health → auto-deactivate stale feeds.
 *
 * Mirrors the previous `GET /api/cron/daily-report` handler exactly. Does NOT
 * write `price_snapshots` (the fine-grained table) — that is the caller's
 * responsibility, so the Vercel route's writes stay unchanged while the GH
 * Actions script adds the 15-min append on top.
 *
 * Throws `SnapshotCollectionError` if the hourly upsert fails (matching the
 * route's previous 500-on-upsert-failure behaviour); feed-health/deactivate
 * are skipped in that case, exactly as before.
 */
export async function collectSnapshot(
  snapshotTs: Date = resolveSnapshotSlot(),
  options: {
    includeAdditionalHealthChecks?: boolean;
    reuseRpcMetadata?: boolean;
    /**
     * Let a trusted caller atomically commit hourly + fine-grained evidence
     * before applying the non-critical feed-health lifecycle. This removes a
     * commit/WAL flush from the high-frequency Actions path while preserving
     * the existing API-route behaviour by default.
     */
    deferDurableSnapshotWrites?: boolean;
    /**
     * Keep the rich Supabase cache out of the intake critical path. Trusted
     * callers persist this returned batch only after Turso durably owns the
     * raw slot.
     */
    deferPriceRecordPersistence?: boolean;
  } = {}
): Promise<SnapshotCollectionResult> {
  const now = snapshotTs;
  const snapshotDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    .toISOString()
    .split('T')[0];
  const snapshotHour = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours())
  );

  const { results, registryErrored } = await fetchBatchPrices(
    options.includeAdditionalHealthChecks ?? true,
    options.reuseRpcMetadata ?? false
  );
  const prices = results.flatMap((result) => (result.price ? [result.price] : []));
  const priceRecords = selectPriceRecordsForPersistence(prices, snapshotTs);
  if (options.deferPriceRecordPersistence) {
    logger.info('Deferred rich price-record cache persistence until after raw capture', {
      observations: prices.length,
      selected: priceRecords.length,
    });
  } else {
    await persistSelectedPriceRecords(priceRecords, prices.length, snapshotTs);
  }
  const consensusBySymbol = calculateConsensusBySymbol(results);

  const inputs = buildSnapshotInputs(results, consensusBySymbol, snapshotHour);
  // Collapse to one row per (provider, symbol, chain_id) BEFORE the upsert so a
  // single asset backed by several active feeds (e.g. RedStone chain-agnostic
  // "ETH" + "ETH/USDC") can't violate hourly_price_snapshots' unique key and
  // crash the whole run. See dedupeHourlySnapshotInputs for the full rationale.
  const hourlyInputs = dedupeHourlySnapshotInputs(inputs);
  const healthUpdates = buildFeedHealthUpdates(results);

  const successCount = inputs.filter((i) => i.isSuccess).length;
  const failedCount = inputs.length - successCount;
  const skippedCount = results.filter((r) => r.skipped).length;
  logger.info(
    `Price batch completed for ${snapshotDate}: ${successCount} success, ${failedCount} failed, ${skippedCount} skipped out of ${results.length}`
  );

  // Fail closed instead of committing an empty slot. Once this run commits, the
  // Turso lease marks the slot completed and the fallback probes stop looking.
  // Keeping the run failed leaves the slot recoverable by the next probe.
  if (registryErrored && successCount === 0) {
    throw new SnapshotCollectionError(
      'feed_registry_unavailable',
      'Oracle feed registry remained unavailable after retries and no price succeeded; not committing an empty slot'
    );
  }

  if (options.deferDurableSnapshotWrites) {
    logger.info('Deferred durable snapshot writes for atomic collection-slot commit', {
      hourlyRows: hourlyInputs.length,
      healthRows: healthUpdates.length,
    });
    return {
      snapshotDate,
      snapshotHour,
      snapshotTs,
      results,
      inputs: hourlyInputs,
      priceRecords,
      healthUpdates,
      insertedHourly: 0,
      updatedHealth: 0,
      deactivated: 0,
    };
  }

  let insertedHourly = 0;
  try {
    insertedHourly = await upsertHourlySnapshots(hourlyInputs);
    logger.info(`Upserted ${insertedHourly} hourly snapshots for ${snapshotDate}`);
  } catch (upsertError) {
    const error = upsertError instanceof Error ? upsertError : new Error(String(upsertError));
    logger.error(`Failed to upsert hourly snapshots for ${snapshotDate}: ${error.message}`, error, {
      sampleInputs: inputs.slice(0, 5).map((i) => ({
        provider: i.provider,
        symbol: i.symbol,
        chainId: i.chainId,
        price: i.price,
        consensusPrice: i.consensusPrice,
        deviationPct: i.deviationPct,
      })),
    });
    throw new SnapshotCollectionError('upsert_snapshots', error.message);
  }

  const { updatedHealth, deactivated } = await applyFeedHealthLifecycle(healthUpdates);

  return {
    snapshotDate,
    snapshotHour,
    snapshotTs,
    results,
    inputs: hourlyInputs,
    priceRecords,
    healthUpdates,
    insertedHourly,
    updatedHealth,
    deactivated,
  };
}

/** Rich price records are excluded; canonical snapshot persistence completes first. */
export async function persistSelectedPriceRecords(
  records: PriceData[],
  observationCount: number,
  snapshotTs: Date
): Promise<number> {
  logger.info('Skipped noncanonical price_records cache write', {
    observations: observationCount,
    selected: records.length,
    canonicalSnapshotTime: snapshotTs.toISOString(),
  });
  return 0;
}

/**
 * Apply the intentionally non-critical feed-health side effects after the
 * snapshot evidence transaction has committed. Failures remain isolated from
 * snapshot collection exactly as they were before the slot-commit path.
 */
export async function applyFeedHealthLifecycle(
  healthUpdates: Array<{ provider: string; symbol: string; chainId: number; isSuccess: boolean }>
): Promise<{ updatedHealth: number; deactivated: number }> {
  const adminQueries = getAdminQueries();

  // This lifecycle is deliberately a non-critical side effect. Preserve that
  // contract even when an incomplete rolling deployment (or an unavailable
  // service-role query facade) cannot supply the admin query implementation.
  if (!adminQueries) {
    logger.warn('Feed-health lifecycle unavailable (non-critical)');
    return { updatedHealth: 0, deactivated: 0 };
  }

  // Newer deployments complete health mutation and threshold deactivation in
  // one RPC transaction. Keep the compatibility path below for a rolling
  // deploy or a partial database rollout: health remains non-critical and a
  // failure here must never make the evidence collector fail.
  if (typeof adminQueries.applyFeedHealthAndDeactivate === 'function') {
    try {
      const { updated, deactivated } = await adminQueries.applyFeedHealthAndDeactivate(
        healthUpdates,
        3
      );
      logger.info(`Updated feed health for ${updated} feeds`);
      if (deactivated > 0) {
        logger.info(`Auto-deactivated ${deactivated} feeds with persistent failures`);
      }
      return { updatedHealth: updated, deactivated };
    } catch (healthLifecycleError) {
      logger.warn(
        'Failed atomic feed-health lifecycle; using compatibility path',
        healthLifecycleError instanceof Error ? healthLifecycleError : undefined
      );
    }
  }

  // Update feed health based on this batch's results. Each result carries
  // the chain_id of the feed it was sampled from (one result per feed).
  let updatedHealth = 0;
  try {
    const { updated } = await adminQueries.batchUpdateFeedHealth(healthUpdates);
    updatedHealth = updated;
    logger.info(`Updated feed health for ${updatedHealth} feeds`);
  } catch (healthError) {
    // Feed health tracking is non-critical; don't fail the cron on error.
    // NOTE: deactivation (below) is in a separate try block so a failure
    // here cannot prevent stale feeds from being taken offline — that was
    // the historical cause of cf climbing to 20+ before deactivation.
    logger.warn(
      'Failed to update feed health (non-critical)',
      healthError instanceof Error ? healthError : undefined
    );
  }

  // Auto-deactivate feeds with 3+ consecutive failures. Isolated from the
  // health-update try above so it still runs even if batchUpdateFeedHealth
  // threw, ensuring persistently-broken feeds are taken offline promptly.
  let deactivated = 0;
  try {
    deactivated = await adminQueries.deactivateStaleFeeds(3);
    if (deactivated > 0) {
      logger.info(`Auto-deactivated ${deactivated} feeds with persistent failures`);
    }
  } catch (deactivateError) {
    logger.warn(
      'Failed to deactivate stale feeds (non-critical)',
      deactivateError instanceof Error ? deactivateError : undefined
    );
  }

  return { updatedHealth, deactivated };
}
