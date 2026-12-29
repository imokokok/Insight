import {
  calculateConsensusPrice,
  FRESHNESS_STALE_AGE_SECONDS,
  FRESHNESS_STALE_DIVERGENCE_PCT,
  type ConsensusMethod,
} from '@/lib/analytics/consensusPrice';
import { InternalError, UnsupportedSymbolError } from '@/lib/errors';
import { fetchPriceWithDatabase } from '@/lib/oracles/base/databaseOperations';
import { getFeedHeartbeatFromCatalog } from '@/lib/oracles/constants/chainlinkCatalogLoader';
import { BLOCKCHAIN_TO_CHAIN_ID } from '@/lib/oracles/constants/chainMapping';
import { getDefaultFactory } from '@/lib/oracles/factory';
import { resolveOracleAgeSeconds } from '@/lib/oracles/oracleAge';
import { reputationService } from '@/lib/oracles/services/reputationService';
import { getAllActiveFeedsByProviderWithStatus } from '@/lib/oracles/utils/dynamicFeedResolver';
import { extractBaseSymbol, isUsdDenominatedFeedSymbol } from '@/lib/oracles/utils/oracleDataUtils';
import { mapWithConcurrency } from '@/lib/utils/concurrency';
import { createLogger } from '@/lib/utils/logger';
import { OracleProvider, Blockchain, type PriceData } from '@/types/oracle';

const logger = createLogger('consensus-price-service');

const CONSENSUS_FETCH_CONCURRENCY = 6;
const pendingPrices = new Map<string, Promise<FetchProviderPriceResult>>();

// Canonical WETH is exactly redeemable 1:1 for ETH, so its USD reference price
// should use the broader ETH oracle set. This alias is deliberately confined to
// price discovery: attestation identity remains the chain-specific WETH CAIP-19
// asset produced from the original request.
const PRICE_REFERENCE_ALIASES: Readonly<Record<string, string>> = {
  WETH: 'ETH',
  // Same 1:1 canonical-wrap argument on BNB Smart Chain: the pinned PancakeSwap
  // router WBNB is the canonical BNB wrapper, so USD price discovery routes
  // through the BNB oracle set while binding stays chain-specific.
  WBNB: 'BNB',
};

export interface ConsensusProviderPrice {
  provider: OracleProvider;
  symbol: string;
  chain?: Blockchain;
  price: number;
  deviationPct: number | null;
  isOutlier: boolean;
  confidence: number | null;
  timestamp: number;
  retrievedAt?: number;
  fetchDurationMs?: number;
  timestampProvenance?: 'provider_age' | 'provider_timestamp' | 'unknown';
  dataAgeSeconds: number | null;
  /** Per-feed staleness bound used for this observation (seconds). */
  staleAgeThresholdSeconds: number | null;
  /**
   * Canonical feed identifier from the provider response. This is distinct
   * from `source` (a human-readable provenance label) and is carried into
   * signed pre-trade / Watch observation commitments.
   */
  feedId?: string;
  source?: string;
  verification?: PriceData['verification'];
  verificationLevel?: PriceData['verificationLevel'];
  countsTowardOracleQuorum: boolean;
  reputationScore: number | null;
  status: 'success' | 'unsupported' | 'error';
  /** Effectively stale: oracle-true age is old AND price diverges from the
   *  fresh consensus (genuinely dead/wrong). A stale timestamp with a price in
   *  consensus (timestamp anomaly, e.g. API3) is false. */
  isStale: boolean;
  errorMessage?: string;
}

export interface ConsensusPriceResponse {
  symbol: string;
  chain?: Blockchain;
  consensusPrice: number;
  method: ConsensusMethod;
  recommendedMethod: ConsensusMethod;
  confidence: number;
  confidenceLevel: 'high' | 'medium' | 'low' | 'very_low';
  agreement: number;
  participantCount: number;
  excludedCount: number;
  excludedProviders: string[];
  priceRange: { min: number; max: number };
  methodResults: Record<ConsensusMethod, number>;
  providers: ConsensusProviderPrice[];
  recommendedProvider: OracleProvider | null;
}

function normalizeSymbol(symbol: string): string {
  const normalized = extractBaseSymbol(symbol).toUpperCase();
  return PRICE_REFERENCE_ALIASES[normalized] ?? normalized;
}

function resolveChain(blockchain: string | undefined): Blockchain | undefined {
  if (!blockchain) return undefined;
  const normalized = blockchain.toLowerCase().replace(/_/g, '-');
  return Object.values(Blockchain).find((b) => b === normalized);
}

/**
 * Determine which providers have an active feed for the given symbol.
 * When no chain is specified we match any chain; when a chain is provided
 * we require the provider itself to support that chain (this prevents
 * chain-agnostic feeds from pulling in providers such as Reflector that
 * only operate on Stellar).
 */
type ConsensusRegistry = Awaited<ReturnType<typeof getAllActiveFeedsByProviderWithStatus>>;

async function loadConsensusRegistry(): Promise<ConsensusRegistry> {
  return getAllActiveFeedsByProviderWithStatus().catch(() => ({
    feeds: new Map(),
    errored: true,
    registryVersionHash: null,
    includedProviders: null,
  }));
}

export async function resolveProvidersForSymbol(
  symbol: string,
  chain?: Blockchain
): Promise<OracleProvider[]> {
  return resolveProvidersFromRegistry(symbol, chain, await loadConsensusRegistry());
}

function resolveProvidersFromRegistry(
  symbol: string,
  chain: Blockchain | undefined,
  feedRegistry: ConsensusRegistry
): OracleProvider[] {
  const baseSymbol = normalizeSymbol(symbol);
  if (feedRegistry.errored) return [];
  const providers: OracleProvider[] = [];
  const targetChainId = chain ? (BLOCKCHAIN_TO_CHAIN_ID[chain] ?? 0) : 0;
  for (const provider of Object.values(OracleProvider)) {
    if (feedRegistry.includedProviders && !feedRegistry.includedProviders.has(provider)) continue;
    const feeds = feedRegistry.feeds.get(provider) ?? [];
    let matching = false;
    let specificChain = false;
    for (const feed of feeds) {
      const typedFeed = feed as { symbol: string; chain_id?: number };
      if (
        extractBaseSymbol(typedFeed.symbol).toUpperCase() !== baseSymbol ||
        !isUsdDenominatedFeedSymbol(typedFeed.symbol)
      )
        continue;
      const chainId = typedFeed.chain_id ?? 0;
      if (!chain || chainId === 0 || chainId === targetChainId) matching = true;
      if (chainId !== 0 && (!chain || chainId === targetChainId)) specificChain = true;
    }
    if (!matching) continue;
    if (specificChain || !chain) {
      providers.push(provider);
      continue;
    }
    // Chain-agnostic entries still require the provider to serve this chain.
    try {
      if (getDefaultFactory().getClient(provider).isSymbolSupported(baseSymbol, chain)) {
        providers.push(provider);
      }
    } catch {
      // An unavailable provider cannot serve this chain.
    }
  }

  return providers;
}

interface FetchProviderPriceResult {
  retrievedAt?: number;
  fetchDurationMs?: number;
  provider: OracleProvider;
  priceData?: PriceData;
  status: 'success' | 'unsupported' | 'error';
  errorMessage?: string;
}

async function readProviderPrice(
  provider: OracleProvider,
  symbol: string,
  chain?: Blockchain,
  signal?: AbortSignal,
  freshRead = false
): Promise<FetchProviderPriceResult> {
  const startedAt = performance.now();
  const duration = () => Math.round(performance.now() - startedAt);
  try {
    const priceData = await (signal
      ? fetchPriceWithDatabase(provider, symbol, chain, freshRead, signal)
      : fetchPriceWithDatabase(provider, symbol, chain, freshRead));
    return {
      provider,
      priceData,
      retrievedAt: Date.now(),
      fetchDurationMs: duration(),
      status: 'success',
    };
  } catch (error) {
    if (error instanceof UnsupportedSymbolError) {
      return { provider, status: 'unsupported', fetchDurationMs: duration() };
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.warn(`Consensus fetch failed for ${provider}/${symbol}`, { errorMessage });
    return { provider, status: 'error', errorMessage, fetchDurationMs: duration() };
  }
}

function fetchProviderPrice(
  provider: OracleProvider,
  symbol: string,
  chain: Blockchain | undefined,
  registryVersionHash: string | null | undefined,
  signal?: AbortSignal,
  freshRead = false
): Promise<FetchProviderPriceResult> {
  if (signal || freshRead) return readProviderPrice(provider, symbol, chain, signal, freshRead);
  const key = JSON.stringify([provider, symbol, chain ?? null, registryVersionHash]);
  const existing = pendingPrices.get(key);
  if (existing) return existing;
  if (pendingPrices.size >= 128) {
    return Promise.resolve({
      provider,
      status: 'error',
      errorMessage: 'Feed read capacity exceeded',
    });
  }
  const pending = readProviderPrice(provider, symbol, chain).finally(() => {
    pendingPrices.delete(key);
  });
  pendingPrices.set(key, pending);
  return pending;
}

function calculateDataAgeSeconds(priceData: PriceData): number | null {
  // Delegate to the shared resolver so consensus + snapshot + pre-trade all use
  // ONE definition of "oracle true age".
  return resolveOracleAgeSeconds(priceData);
}

// SEMANTIC CHANGE (B3): historically this returned ~0 for live fetches because it
// used ingestionTimestamp (which live fetches set to now()). Now it returns the
// ORACLE's true age. Downstream callers that now correctly discount stale data:
//   - consensusPriceService.buildProviderPrice -> ConsensusProviderPrice.dataAgeSeconds
//     (drives isStale + the consensus freshness guard in consensusPrice.ts)
//   - consensusPrice.weighted_median freshness weight (was blindingly 1.0)
//   - reputationService.calculateAndStore -> calculateConsensusPrice input (its
//     consensus now weights stale feeds down instead of treating them as fresh)
// Callers that were already correct and are UNCHANGED: riskMetrics/riskIndicators
// and crossChainComparison compute age from oracle.timestamp directly, so they
// never relied on the broken clock and need no update.

function resolveStaleAgeThreshold(provider: OracleProvider, priceData: PriceData): number | null {
  if (provider !== OracleProvider.CHAINLINK || !priceData.chain) return null;
  const chainId = BLOCKCHAIN_TO_CHAIN_ID[priceData.chain];
  if (!chainId) return null;
  const heartbeatSeconds = getFeedHeartbeatFromCatalog(priceData.symbol, chainId);
  return heartbeatSeconds ? Math.max(300, heartbeatSeconds * 2) : null;
}

function canCountTowardQuorum(price: PriceData | undefined): boolean {
  if (!price || price.countsTowardOracleQuorum === false) return false;
  // Public observations with unknown source time are display-only.
  return (
    !price.feedObservation ||
    (price.feedObservation.status === 'fresh' && resolveOracleAgeSeconds(price) !== null)
  );
}

function buildProviderPrice(
  result: FetchProviderPriceResult,
  consensusPrice: number,
  excludedProviders: string[],
  reputations: Map<OracleProvider, number>
): ConsensusProviderPrice {
  // consensusPrice is used to compute per-provider deviationPct and effective-staleness.
  const priceData = result.priceData;
  const price = priceData?.price ?? 0;
  const dataAgeSeconds = priceData ? calculateDataAgeSeconds(priceData) : null;
  const staleAgeThresholdSeconds = priceData
    ? resolveStaleAgeThreshold(result.provider, priceData)
    : null;
  const deviationPct =
    price > 0 && consensusPrice > 0 ? ((price - consensusPrice) / consensusPrice) * 100 : null;

  // Consensus-aware effective staleness: old oracle-true age AND the price
  // diverges from the fresh consensus (>2%). A stale timestamp with a price in
  // consensus (API3-style timestamp anomaly) is NOT flagged stale. Chainlink
  // feeds use their own heartbeat so a 24h-heartbeat feed is not misread.
  const isStale =
    dataAgeSeconds !== null &&
    dataAgeSeconds >= (staleAgeThresholdSeconds ?? FRESHNESS_STALE_AGE_SECONDS) &&
    price > 0 &&
    consensusPrice > 0 &&
    Math.abs(price - consensusPrice) / consensusPrice > FRESHNESS_STALE_DIVERGENCE_PCT / 100;

  return {
    provider: result.provider,
    symbol: priceData?.symbol ?? '',
    chain: priceData?.chain,
    price,
    deviationPct,
    isOutlier: excludedProviders.includes(result.provider),
    confidence: priceData?.confidence ?? null,
    timestamp: priceData?.timestamp ?? Date.now(),
    retrievedAt: result.retrievedAt,
    fetchDurationMs: result.fetchDurationMs,
    timestampProvenance:
      !priceData || dataAgeSeconds === null
        ? 'unknown'
        : priceData.feedObservation
          ? 'provider_timestamp'
          : typeof priceData.dataAge === 'number' && priceData.dataAge >= 0
            ? 'provider_age'
            : 'provider_timestamp',
    dataAgeSeconds,
    staleAgeThresholdSeconds,
    feedId: priceData?.feedId ?? priceData?.priceId ?? priceData?.verification?.feedHash,
    source: priceData?.source,
    verification: priceData?.verification,
    verificationLevel: priceData?.verificationLevel,
    countsTowardOracleQuorum: canCountTowardQuorum(priceData),
    reputationScore: reputations.get(result.provider) ?? null,
    status: result.status,
    isStale,
    errorMessage: result.errorMessage,
  };
}

function pickRecommendedProvider(
  successfulPrices: ConsensusProviderPrice[]
): OracleProvider | null {
  if (successfulPrices.length === 0) return null;

  const scored = successfulPrices
    .filter(
      (p) => p.status === 'success' && p.price > 0 && !p.isOutlier && p.countsTowardOracleQuorum
    )
    .map((p) => {
      const deviationScore =
        p.deviationPct === null ? 0 : Math.max(0, 1 - Math.abs(p.deviationPct) / 1); // 1% deviation = 0
      const reputationScore = (p.reputationScore ?? 75) / 100;
      const freshnessWindow = p.staleAgeThresholdSeconds ?? 600;
      const freshnessScore =
        p.dataAgeSeconds === null ? 0.8 : Math.max(0, 1 - p.dataAgeSeconds / freshnessWindow);
      const confidenceScore = p.confidence ?? 0.75;
      const score =
        deviationScore * 0.35 +
        reputationScore * 0.3 +
        freshnessScore * 0.2 +
        confidenceScore * 0.15;
      return { provider: p.provider, score };
    });

  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score);
  return scored[0].provider;
}

export async function getConsensusPrice(
  symbol: string,
  chain?: string,
  method?: ConsensusMethod,
  targetProviders?: readonly OracleProvider[],
  options: {
    allowUnavailable?: boolean;
    signal?: AbortSignal;
    /** Bypass public observation reuse for a caller requiring a new read. */
    freshRead?: boolean;
    /**
     * Cap the number of providers read in this call. Used by monitored
     * shared feed-health collector refreshes to bound upstream spend; callers that need the
     * full breadth (or a jump escalation) leave it undefined.
     */
    maxProviders?: number;
  } = {}
): Promise<ConsensusPriceResponse> {
  const baseSymbol = normalizeSymbol(symbol);
  const resolvedChain = resolveChain(chain);

  const [prices, reputationsList] = await Promise.all([
    (async () => {
      const registry = await loadConsensusRegistry();
      const resolvedProviders = resolveProvidersFromRegistry(baseSymbol, resolvedChain, registry);
      const requestedProviders =
        targetProviders && targetProviders.length > 0 ? new Set(targetProviders) : null;
      const providers = requestedProviders
        ? resolvedProviders.filter((provider) => requestedProviders.has(provider))
        : resolvedProviders;
      const boundedProviders =
        options.maxProviders !== undefined && options.maxProviders > 0
          ? providers.slice(0, options.maxProviders)
          : providers;
      const fetchResults = await mapWithConcurrency(
        boundedProviders,
        CONSENSUS_FETCH_CONCURRENCY,
        (provider) =>
          fetchProviderPrice(
            provider,
            baseSymbol,
            resolvedChain,
            registry.registryVersionHash,
            options.signal,
            options.freshRead
          )
      );
      return { providers: boundedProviders, fetchResults, registryErrored: registry.errored };
    })(),
    reputationService.getReputations(),
  ]);
  const { providers, fetchResults, registryErrored } = prices;

  const reputationScoreMap = new Map<OracleProvider, number>();
  for (const rep of reputationsList) {
    reputationScoreMap.set(rep.provider, rep.overall_score);
  }

  if (providers.length === 0 && !options.allowUnavailable) {
    // Zero providers means the fan-out never started. Say WHY: an unavailable
    // registry and "no registered feed covers this asset" are different
    // failures, and a silent zero would read as "nothing was attempted".
    const coverageReason = registryErrored
      ? 'Feed registry unavailable; no oracle provider could be selected'
      : `No active oracle feed covers ${baseSymbol} on ${resolvedChain ?? 'any chain'}`;
    throw UnsupportedSymbolError.create(baseSymbol, [], undefined, undefined, coverageReason);
  }

  const successfulInputs = fetchResults
    .filter((r): r is FetchProviderPriceResult & { priceData: PriceData } =>
      Boolean(
        r.status === 'success' &&
        r.priceData &&
        r.priceData.price > 0 &&
        canCountTowardQuorum(r.priceData)
      )
    )
    .map((r) => ({
      provider: r.provider,
      price: r.priceData.price,
      timestamp: r.priceData.timestamp,
      ingestionTimestamp: r.priceData.ingestionTimestamp,
      dataAgeSeconds: calculateDataAgeSeconds(r.priceData) ?? undefined,
      staleAgeThresholdSeconds: resolveStaleAgeThreshold(r.provider, r.priceData) ?? undefined,
      confidence: r.priceData.confidence ?? 0.8,
      confidenceInterval: r.priceData.confidenceInterval,
    }));

  if (successfulInputs.length === 0 && options.allowUnavailable) {
    return {
      symbol: baseSymbol,
      chain: resolvedChain,
      consensusPrice: 0,
      method: method ?? 'weighted_median',
      recommendedMethod: 'weighted_median',
      confidence: 0,
      confidenceLevel: 'very_low',
      agreement: 0,
      participantCount: 0,
      excludedCount: providers.length,
      excludedProviders: [...providers],
      priceRange: { min: 0, max: 0 },
      methodResults: { median: 0, trimmed_mean: 0, weighted_median: 0, iqr_filtered: 0 },
      providers: fetchResults.map((result) =>
        buildProviderPrice(result, 0, providers, reputationScoreMap)
      ),
      recommendedProvider: null,
    };
  }

  if (successfulInputs.length === 0) {
    if (fetchResults.every((result) => result.status === 'unsupported')) {
      // Carry the fan-out detail on the error: the caller still needs to know
      // which providers were consulted and that every one of them declined the
      // asset, instead of an abort that looks like nothing was attempted.
      throw UnsupportedSymbolError.create(
        baseSymbol,
        [],
        undefined,
        fetchResults.map((result) => ({
          provider: result.provider,
          status: result.status as 'unsupported' | 'error',
          ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
        }))
      );
    }

    const failures = fetchResults
      .filter((result) => result.status === 'error')
      .map((result) => `${result.provider}: ${result.errorMessage ?? 'unknown error'}`);
    throw new InternalError(`All configured oracle price fetches failed for ${baseSymbol}`, {
      operation: 'getConsensusPrice',
      component: 'consensus-price-service',
      originalError: failures.join('; ') || 'No provider returned a valid positive price',
    });
  }

  const consensus = calculateConsensusPrice(
    successfulInputs,
    method,
    `${baseSymbol}/USD`,
    Date.now()
  );

  const quorumExcludedProviders = fetchResults
    .filter((result) => result.status === 'success' && !canCountTowardQuorum(result.priceData))
    .map((result) => result.provider);
  const excludedProviders = [
    ...new Set([...consensus.excludedProviders, ...quorumExcludedProviders]),
  ];

  const providerPrices = fetchResults.map((result) =>
    buildProviderPrice(result, consensus.price, excludedProviders, reputationScoreMap)
  );

  const recommendedProvider = pickRecommendedProvider(providerPrices);

  return {
    symbol: baseSymbol,
    chain: resolvedChain,
    consensusPrice: consensus.price,
    method: consensus.method,
    recommendedMethod: consensus.recommendedMethod,
    confidence: consensus.confidence,
    confidenceLevel: consensus.confidenceLevel,
    agreement: consensus.agreement,
    participantCount: consensus.participantCount,
    excludedCount: excludedProviders.length,
    excludedProviders,
    priceRange: consensus.priceRange,
    methodResults: consensus.methodResults,
    providers: providerPrices,
    recommendedProvider,
  };
}
