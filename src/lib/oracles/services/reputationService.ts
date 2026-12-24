import { calculateConsensusPrice } from '@/lib/analytics/consensusPrice';
import {
  FEED_REGISTRY_TARGET_SCHEMA_VERSION,
  readActiveFeedRegistry,
  type D1FeedRegistryDatabaseLike,
} from '@/lib/d1/feedRegistry';
import {
  persistReputationD1Batch,
  readReputationScores,
  readReputationWindow,
  resolveReputationD1Binding,
  roundPostgresNumericToScale,
  trimReputationD1History,
} from '@/lib/d1/reputationRepository';
import type { BaseOracleClient } from '@/lib/oracles/base';
import { getDefaultFactory } from '@/lib/oracles/factory';
import { resolveOracleAgeSeconds } from '@/lib/oracles/oracleAge';
import { extractBaseSymbol } from '@/lib/oracles/utils/oracleDataUtils';
import { type OracleFeed } from '@/lib/supabase/queries';
import { mapWithConcurrency } from '@/lib/utils/concurrency';
import { roundTo } from '@/lib/utils/format';
import { createLogger } from '@/lib/utils/logger';
import { OracleProvider, type Blockchain, type PriceData } from '@/types/oracle';
import {
  FailureMode,
  classifyFailureMode,
  buildSignalVector,
  calculateConsistencySignal,
  type ConsensusContext,
  type OracleSignalVector,
} from '@/types/oracle/signals';

import { oracleSupportedSymbols } from '../constants/supportedSymbols';
import { PROVIDER_TYPE_CONFIG } from '../reputationMetadata';

const logger = createLogger('ReputationService');

// Bound parallel upstream price fetches during reputation calculation. The
// cron fan-out (TOP_SYMBOLS × providers ≈ 90 calls) previously hit upstream
// rate limits, triggering exponential-backoff retries that extended load.
const REPUTATION_FETCH_CONCURRENCY = 6;

// Reputation history is retained on D1 for seven days; trend queries are
// bounded to that window.
const REPUTATION_D1_RETENTION_DAYS = 7;
const REPUTATION_TREND_MAX_DAYS = 30;

const TOP_SYMBOLS_TARGET_COUNT = 9;

interface ReputationHistoryEntry {
  provider: string;
  symbol: string;
  price: number;
  consensus_price: number;
  deviation_pct: number;
  latency_ms: number;
  confidence: number;
  data_age_seconds: number;
  is_success: boolean;
  error_message?: string;
  failure_mode: FailureMode;
  signal_vector: OracleSignalVector | null;
  consensus_context: ConsensusContext | null;
}

export interface OracleReputation {
  provider: OracleProvider;
  overall_score: number;
  accuracy_score: number;
  uptime_percentage: number;
  avg_latency_ms: number;
  avg_deviation_pct: number;
  reliability_score: number;
  freshness_score: number;
  total_queries: number;
  failed_queries: number;
  supported_symbols_count: number;
  supported_chains_count: number;
  last_calculated_at: string | null;
}

function mapOracleReputationRow(row: Record<string, unknown>): OracleReputation {
  const number = (value: unknown, fallback: number): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  if (typeof row.provider !== 'string' || row.provider.length === 0) {
    throw new Error('Invalid reputation provider');
  }
  return {
    provider: row.provider as OracleProvider,
    overall_score: number(row.overall_score, 0),
    accuracy_score: number(row.accuracy_score, 0),
    uptime_percentage: number(row.uptime_percentage, 100),
    avg_latency_ms: number(row.avg_latency_ms, 0),
    avg_deviation_pct: number(row.avg_deviation_pct, 0),
    reliability_score: number(row.reliability_score, 0),
    freshness_score: number(row.freshness_score, 0),
    total_queries: number(row.total_queries, 0),
    failed_queries: number(row.failed_queries, 0),
    supported_symbols_count: number(row.supported_symbols_count, 0),
    supported_chains_count: number(row.supported_chains_count, 0),
    last_calculated_at: typeof row.last_calculated_at === 'string' ? row.last_calculated_at : null,
  };
}

export interface ReputationTrendPoint {
  snapshot_time: string;
  success_rate: number;
  avg_deviation_pct: number;
  avg_latency_ms: number;
  query_count: number;
}

interface ProviderFetchResult {
  entry?: ReputationHistoryEntry;
  price?: PriceData;
  total: number;
  success: number;
  failed: number;
}

interface SymbolCalculationResult {
  entries: ReputationHistoryEntry[];
  total: number;
  success: number;
  failed: number;
}

interface ReputationHistoryInsertRow {
  provider: string;
  symbol: string;
  price: number | null;
  consensus_price: number | null;
  deviation_pct: number | null;
  latency_ms: number | null;
  confidence: number | null;
  data_age_seconds: number | null;
  is_success: boolean;
  error_message: string | null;
  failure_mode: string;
  signal_vector: Record<string, number> | null;
  consensus_context: Record<string, unknown> | null;
  snapshot_time: string;
}

class ReputationService {
  /**
   * Load the active symbol set for every provider from the D1 feed registry.
   */
  private async loadActiveSymbolsByProvider(
    registryFeeds: Map<string, OracleFeed[]>
  ): Promise<Partial<Record<OracleProvider, Set<string>>>> {
    const result: Partial<Record<OracleProvider, Set<string>>> = {};

    for (const provider of Object.values(OracleProvider)) {
      const feeds = registryFeeds.get(provider);
      if (feeds && feeds.length > 0) {
        const symbols = new Set<string>();
        for (const feed of feeds) {
          symbols.add(extractBaseSymbol(feed.symbol).toUpperCase());
        }
        result[provider] = symbols;
        continue;
      }
      result[provider] = new Set();
    }

    return result;
  }

  /**
   * Resolve the "test basket" of symbols for reputation scoring.
   *
   * Picks the symbols that are covered by the MOST providers, so each
   * fetch produces a meaningful cross-provider comparison. Ties are
   * broken alphabetically for deterministic output.
   */
  private async resolveTopSymbols(registryFeeds: Map<string, OracleFeed[]>): Promise<string[]> {
    if (registryFeeds.size === 0) throw new Error('REPUTATION_D1_REGISTRY_EMPTY');

    const providerCountBySymbol = new Map<string, number>();
    for (const feeds of registryFeeds.values()) {
      const seen = new Set<string>();
      for (const feed of feeds) {
        seen.add(extractBaseSymbol(feed.symbol).toUpperCase());
      }
      for (const sym of seen) {
        providerCountBySymbol.set(sym, (providerCountBySymbol.get(sym) ?? 0) + 1);
      }
    }

    const ranked = Array.from(providerCountBySymbol.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, TOP_SYMBOLS_TARGET_COUNT)
      .map(([sym]) => sym);

    if (ranked.length === 0) throw new Error('REPUTATION_D1_REGISTRY_EMPTY');
    return ranked;
  }

  async calculateAndStore(
    options: { snapshotTime?: string } = {}
  ): Promise<{ total: number; success: number; failed: number }> {
    const factory = getDefaultFactory();
    const snapshotTime =
      options.snapshotTime === undefined
        ? new Date().toISOString()
        : new Date(options.snapshotTime).toISOString();
    let total = 0;
    let success = 0;
    let failed = 0;

    const entries: ReputationHistoryEntry[] = [];
    const db = await resolveReputationD1Binding();
    if (typeof (db as unknown as D1FeedRegistryDatabaseLike).withSession !== 'function') {
      throw new Error('REPUTATION_D1_REGISTRY_BINDING_UNAVAILABLE');
    }
    const registry = await readActiveFeedRegistry(db as unknown as D1FeedRegistryDatabaseLike);
    if (registry.targetSchemaVersion !== FEED_REGISTRY_TARGET_SCHEMA_VERSION) {
      throw new Error('REPUTATION_D1_REGISTRY_SCHEMA_UNAVAILABLE');
    }
    const registryFeeds = new Map<string, OracleFeed[]>();
    for (const feed of registry.feeds) {
      if (feed.provider === 'twap-token') continue;
      const feeds = registryFeeds.get(feed.provider) ?? [];
      feeds.push(feed);
      registryFeeds.set(feed.provider, feeds);
    }
    const activeSymbolsByProvider = await this.loadActiveSymbolsByProvider(registryFeeds);
    const topSymbols = await this.resolveTopSymbols(registryFeeds);

    const results = await mapWithConcurrency(topSymbols, REPUTATION_FETCH_CONCURRENCY, (symbol) =>
      this.calculateSymbolEntries(factory, symbol, activeSymbolsByProvider)
    );
    for (const result of results) {
      entries.push(...result.entries);
      total += result.total;
      success += result.success;
      failed += result.failed;
    }

    if (entries.length > 0) {
      try {
        const historyRows = entries.map((entry) => this.buildHistoryInsertRow(entry, snapshotTime));
        const uniqueProviders = [...new Set(entries.map((e) => e.provider))];
        const d1Rows = historyRows.map((row) => ({
          ...row,
          error_message:
            row.error_message && row.error_message.length > 2048
              ? row.error_message.slice(0, 2048)
              : row.error_message,
        }));
        const policies = uniqueProviders.map((provider) => ({
          provider,
          latencyBaseline:
            PROVIDER_TYPE_CONFIG[provider as OracleProvider]?.latencyBaseline ?? 1000,
          supportedSymbolsCount:
            oracleSupportedSymbols[provider as keyof typeof oracleSupportedSymbols]?.length ?? 0,
          supportedChainsCount: this.getSupportedChainsCount(provider as OracleProvider),
        }));
        const persisted = await persistReputationD1Batch(
          db,
          d1Rows,
          policies,
          new Date(snapshotTime)
        );
        const trimmed = await trimReputationD1History(db, REPUTATION_D1_RETENTION_DAYS);
        logger.info('Reputation D1 batch persisted', {
          inserted: persisted.inserted,
          scored: persisted.scored,
          trimmed,
        });
      } catch (dbError) {
        logger.error(
          'Failed to persist reputation data',
          dbError instanceof Error ? dbError : undefined
        );
        throw dbError instanceof Error ? dbError : new Error(String(dbError));
      }
    }

    logger.info(
      `Reputation calculation complete: ${success} success, ${failed} failed out of ${total}`
    );
    return { total, success, failed };
  }

  private async calculateSymbolEntries(
    factory: ReturnType<typeof getDefaultFactory>,
    symbol: string,
    activeSymbolsByProvider?: Partial<Record<OracleProvider, Set<string>>>
  ): Promise<SymbolCalculationResult> {
    const providers = this.getProvidersForSymbol(symbol, activeSymbolsByProvider);
    const results = await mapWithConcurrency(providers, REPUTATION_FETCH_CONCURRENCY, (provider) =>
      this.fetchProviderResult(factory, provider, symbol)
    );

    const entries: ReputationHistoryEntry[] = [];
    const prices: PriceData[] = [];
    let total = 0;
    let success = 0;
    let failed = 0;

    for (const result of results) {
      total += result.total;
      success += result.success;
      failed += result.failed;
      if (result.entry) entries.push(result.entry);
      if (result.price) prices.push(result.price);
    }

    const consensusEligiblePrices = prices.filter(
      (price) => price.countsTowardOracleQuorum !== false
    );
    if (consensusEligiblePrices.length >= 2) {
      const inputs = consensusEligiblePrices.map((price) => ({
        provider: price.provider,
        price: price.price,
        timestamp: price.timestamp,
        ingestionTimestamp: price.ingestionTimestamp,
        confidence: price.confidence,
      }));

      try {
        const consensus = calculateConsensusPrice(inputs, 'weighted_median', `${symbol}/USD`);
        const consensusPrice = consensus.price;

        if (consensusPrice > 0) {
          for (const entry of entries) {
            if (entry.is_success) {
              entry.consensus_price = consensusPrice;
              entry.deviation_pct = ((entry.price - consensusPrice) / consensusPrice) * 100;

              entry.consensus_context = {
                consensusPrice,
                agreement: consensus.agreement,
                participantCount: consensus.participantCount,
                isOutlier: consensus.excludedProviders.includes(entry.provider),
                excludedProviders: consensus.excludedProviders,
                method: consensus.method,
                confidenceLevel: consensus.confidenceLevel,
              };

              if (entry.signal_vector) {
                entry.signal_vector.consistency = calculateConsistencySignal({
                  deviationFromConsensus: entry.deviation_pct,
                  isOutlier: entry.consensus_context.isOutlier,
                  agreement: consensus.agreement,
                });
              }
            }
          }
        }
      } catch (error) {
        // Previously this was a bare `catch {}` with only a generic message,
        // so consensus failures left entries with consensus_price=0 /
        // deviation_pct=0 (silently persisted) AND left no trace of WHY the
        // consensus calc failed. Log the actual error so it is diagnosable.
        logger.warn(`Failed to calculate consensus for ${symbol}`, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { entries, total, success, failed };
  }

  private buildHistoryInsertRow(
    entry: ReputationHistoryEntry,
    snapshotTime: string
  ): ReputationHistoryInsertRow {
    const consensusPrice = this.toPositiveDecimal(entry.consensus_price, 8);
    const deviationPct =
      consensusPrice !== null ? this.toBoundedDecimal(entry.deviation_pct, 4, 9999.9999) : null;

    return {
      provider: entry.provider,
      symbol: entry.symbol,
      price: this.toPositiveDecimal(entry.price, 8),
      consensus_price: consensusPrice,
      deviation_pct: deviationPct,
      latency_ms: this.toNullableLatency(entry.latency_ms),
      confidence: this.toNormalizedConfidence(entry.confidence),
      data_age_seconds: entry.data_age_seconds,
      is_success: entry.is_success,
      error_message: entry.error_message || null,
      failure_mode: entry.failure_mode,
      signal_vector: entry.signal_vector ? { ...entry.signal_vector } : null,
      consensus_context: entry.consensus_context ? { ...entry.consensus_context } : null,
      snapshot_time: snapshotTime,
    };
  }

  private resolveChainForSymbol(client: BaseOracleClient, symbol: string): Blockchain | undefined {
    // Prefer a chain-specific lookup when the client supports it.
    try {
      const chains = client.getSupportedChainsForSymbol(symbol);
      if (chains.length > 0) {
        return chains[0];
      }
    } catch {
      // Client does not implement chain-per-symbol resolution.
    }

    // Single-chain providers (e.g. WINkLink on TRON, Flare on Flare, Reflector on Stellar)
    // should always be tested on their native chain.
    if (client.supportedChains.length === 1) {
      return client.supportedChains[0];
    }

    return undefined;
  }

  private async fetchProviderResult(
    factory: ReturnType<typeof getDefaultFactory>,
    provider: OracleProvider,
    symbol: string
  ): Promise<ProviderFetchResult> {
    try {
      const startTime = Date.now();
      const client = factory.getClient(provider);
      const chain = this.resolveChainForSymbol(client, symbol);
      const price = await client.getPrice(symbol, chain);
      const rawLatencyMs = Date.now() - startTime;

      if (price && Number.isFinite(price.price) && price.price > 0) {
        const dataAgeSeconds = resolveOracleAgeSeconds(price) ?? 2_147_483_647;

        const adjustedConfidence = price.metadataFallback
          ? Math.min(price.confidence ?? 0, 0.5)
          : (price.confidence ?? 0);

        const providerConfig = PROVIDER_TYPE_CONFIG[provider];
        const isOnChain = providerConfig?.type === 'onchain' || providerConfig?.type === 'hybrid';

        const failureMode = classifyFailureMode({
          isAvailable: true,
          dataAgeSeconds,
          isMetadataFallback: price.metadataFallback ?? false,
          hasPartialData: !price.confidence,
          isInvalidResponse: false,
          isNetworkError: false,
          isTimeout: false,
          isRateLimited: false,
        });

        const signalVector = buildSignalVector({
          dataAgeSeconds,
          isOnChain,
          hasVerification: !!price.verification,
          providerUptime: 99,
          hasConfidence: price.confidence !== undefined,
          hasTimestamp: price.timestamp > 0,
          hasDecimals: price.decimals !== undefined,
          hasSource: !!price.source,
        });

        return {
          entry: {
            provider,
            symbol,
            price: price.price,
            consensus_price: 0,
            deviation_pct: 0,
            latency_ms: rawLatencyMs,
            confidence: adjustedConfidence,
            data_age_seconds: dataAgeSeconds,
            is_success: true,
            failure_mode: price.failureMode ?? failureMode,
            signal_vector: price.signalVector ?? signalVector,
            consensus_context: price.consensusContext ?? null,
          },
          price: { ...price, provider, symbol },
          total: 1,
          success: 1,
          failed: 0,
        };
      }

      return {
        entry: {
          provider,
          symbol,
          price: 0,
          consensus_price: 0,
          deviation_pct: 0,
          latency_ms: 0,
          confidence: 0,
          data_age_seconds: 0,
          is_success: false,
          error_message: 'Price returned invalid value',
          failure_mode: FailureMode.INVALID_RESPONSE,
          signal_vector: null,
          consensus_context: null,
        },
        total: 1,
        success: 0,
        failed: 1,
      };
    } catch (error) {
      logger.warn(
        `Failed to fetch ${provider} for ${symbol}`,
        error instanceof Error ? error : undefined
      );

      const errorMessage = error instanceof Error ? error.message : String(error);
      let failureMode = FailureMode.SOURCE_UNAVAILABLE;
      if (errorMessage.toLowerCase().includes('timeout')) {
        failureMode = FailureMode.TIMEOUT;
      } else if (errorMessage.toLowerCase().includes('rate limit')) {
        failureMode = FailureMode.RATE_LIMITED;
      } else if (errorMessage.toLowerCase().includes('network')) {
        failureMode = FailureMode.NETWORK_ERROR;
      }

      return {
        entry: {
          provider,
          symbol,
          price: 0,
          consensus_price: 0,
          deviation_pct: 0,
          latency_ms: 0,
          confidence: 0,
          data_age_seconds: 0,
          is_success: false,
          error_message: errorMessage,
          failure_mode: failureMode,
          signal_vector: null,
          consensus_context: null,
        },
        total: 1,
        success: 0,
        failed: 1,
      };
    }
  }

  private toPositiveDecimal(value: number, scale: number): number | null {
    if (!Number.isFinite(value) || value <= 0) return null;
    const rounded = Number(value.toFixed(scale));
    return Number.isFinite(rounded) ? rounded : null;
  }

  private toBoundedDecimal(value: number, scale: number, maxAbs: number): number | null {
    if (!Number.isFinite(value)) return null;
    const bounded = Math.max(-maxAbs, Math.min(maxAbs, value));
    const rounded = roundPostgresNumericToScale(bounded, scale);
    return Number.isFinite(rounded) ? rounded : null;
  }

  private toNullableLatency(value: number): number | null {
    if (!Number.isFinite(value) || value <= 0) return null;
    const rounded = Math.round(value);
    return rounded > 0 ? rounded : null;
  }

  private toNormalizedConfidence(value: number): number | null {
    if (!Number.isFinite(value)) return null;
    const normalized = value > 1 && value <= 100 ? value / 100 : value;
    const bounded = Math.max(0, Math.min(0.9999, normalized));
    const rounded = roundTo(bounded, 4);
    return Number.isFinite(rounded) ? rounded : null;
  }

  async getReputations(): Promise<OracleReputation[]> {
    const rows = await readReputationScores(await resolveReputationD1Binding());
    return rows.map((row) => mapOracleReputationRow(row as unknown as Record<string, unknown>));
  }

  async getReputation(provider: OracleProvider): Promise<OracleReputation | null> {
    const allReputations = await this.getReputations();
    return allReputations.find((r) => r.provider === provider) ?? null;
  }

  async getReputationTrend(
    provider: OracleProvider,
    days: number = 30
  ): Promise<ReputationTrendPoint[]> {
    if (!Number.isSafeInteger(days) || days < 1)
      throw new Error('REPUTATION_D1_TREND_WINDOW_INVALID');
    const windowDays = Math.min(days, REPUTATION_TREND_MAX_DAYS);
    const now = new Date(Date.now());
    const since = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const rows = await readReputationWindow(
      await resolveReputationD1Binding(),
      provider,
      since,
      now.toISOString()
    );
    const data = rows.map((row) => {
      if (
        typeof row.snapshot_time !== 'string' ||
        (row.is_success !== 0 && row.is_success !== 1) ||
        (row.deviation_pct !== null &&
          (typeof row.deviation_pct !== 'number' || !Number.isFinite(row.deviation_pct))) ||
        (row.latency_ms !== null &&
          (typeof row.latency_ms !== 'number' || !Number.isFinite(row.latency_ms)))
      )
        throw new Error('REPUTATION_D1_TREND_ROW_INVALID');
      return {
        snapshot_time: row.snapshot_time,
        is_success: row.is_success === 1,
        deviation_pct: row.deviation_pct as number | null,
        latency_ms: row.latency_ms as number | null,
      };
    });

    const grouped = new Map<
      string,
      { success: number; total: number; deviations: number[]; latencies: number[]; count: number }
    >();

    for (const row of data) {
      const dateKey = new Date(row.snapshot_time).toISOString().split('T')[0];
      if (!grouped.has(dateKey)) {
        grouped.set(dateKey, { success: 0, total: 0, deviations: [], latencies: [], count: 0 });
      }
      const group = grouped.get(dateKey)!;
      group.total++;
      group.count++;
      if (row.is_success) {
        group.success++;
      }
      if (row.deviation_pct != null) {
        group.deviations.push(Math.abs(Number(row.deviation_pct)));
      }
      if (row.latency_ms != null) {
        group.latencies.push(Number(row.latency_ms));
      }
    }

    return Array.from(grouped.entries())
      .map(([dateKey, group]) => ({
        snapshot_time: dateKey,
        success_rate: group.total > 0 ? (group.success / group.total) * 100 : 0,
        avg_deviation_pct:
          group.deviations.length > 0
            ? group.deviations.reduce((a, b) => a + b, 0) / group.deviations.length
            : 0,
        avg_latency_ms:
          group.latencies.length > 0
            ? Math.round(group.latencies.reduce((a, b) => a + b, 0) / group.latencies.length)
            : 0,
        query_count: group.count,
      }))
      .sort((a, b) => a.snapshot_time.localeCompare(b.snapshot_time));
  }

  private getProvidersForSymbol(
    symbol: string,
    activeSymbolsByProvider?: Partial<Record<OracleProvider, Set<string>>>
  ): OracleProvider[] {
    const providers = Object.values(OracleProvider);
    const upperSymbol = symbol.toUpperCase();

    return providers.filter((provider) => {
      const activeSymbols = activeSymbolsByProvider?.[provider];
      if (activeSymbols) {
        return activeSymbols.has(upperSymbol);
      }

      const key = provider as keyof typeof oracleSupportedSymbols;
      const supported = oracleSupportedSymbols[key] as readonly string[] | undefined;
      return supported?.includes(upperSymbol);
    });
  }

  private getSupportedChainsCount(provider: OracleProvider): number {
    try {
      const factory = getDefaultFactory();
      const client = factory.getClient(provider);
      return client.supportedChains.length;
    } catch {
      return 0;
    }
  }
}

export const reputationService = new ReputationService();
