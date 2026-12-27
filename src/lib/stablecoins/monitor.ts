import { ORACLE_CACHE_TTL } from '@/lib/oracles/base';
import { fetchPriceWithDatabase } from '@/lib/oracles/base/databaseOperations';
import { BLOCKCHAIN_TO_CHAIN_ID } from '@/lib/oracles/constants/chainMapping';
import { curvePoolService } from '@/lib/oracles/services/curvePoolService';
import { twapOnChainService } from '@/lib/oracles/services/twapOnChainService';
import { findAffectedProtocols } from '@/lib/risk/findAffectedProtocols';
import { TTLCache } from '@/lib/utils/cache';
import { roundTo } from '@/lib/utils/format';
import { createLogger } from '@/lib/utils/logger';
import type { Blockchain, OracleProvider, PriceData } from '@/types/oracle';

import {
  MARKET_RISK_THRESHOLDS,
  ORACLE_MARKET_RISK_THRESHOLDS,
  STABLECOIN_RISK_THRESHOLDS,
} from '../risk/constants';
import { trackRiskLevelDuration } from '../risk/durationTracker';
import { calculateDeviationPercent, calculateFilteredMedian, getRiskLevel } from '../risk/utils';

import { getStablecoinConfig, type StablecoinSymbol, type DexPoolConfig } from './config';

import type {
  MarketDeviationResult,
  OracleMarketDivergence,
  RiskLevel,
  SourcePriceSnapshot,
} from '../risk/types';

const logger = createLogger('stablecoin-monitor');

const SNAPSHOT_CACHE_TTL = ORACLE_CACHE_TTL.PRICE;
// Capacity is bounded and entries expire lazily on reads, so a per-instance
// interval only wakes an otherwise idle server. Keep this cache timer-free.
const snapshotCache = new TTLCache({ maxSize: 16, cleanupIntervalMs: 0 });
const snapshotInFlight = new Map<string, Promise<StablecoinDepegSnapshot>>();

/** Test seam — clears completed and pending process-local snapshots. */
export function resetStablecoinSnapshotCacheForTests(): void {
  snapshotCache.clear();
  snapshotInFlight.clear();
}

export interface StablecoinDepegSnapshot {
  symbol: StablecoinSymbol;
  displayName: string;
  targetPeg: number;

  // === Oracle dimension (existing) ===
  referencePrice: number;
  referenceMethod: 'filtered-median';
  maxDeviationPercent: number;
  minPrice: number;
  maxPrice: number;
  spreadPercent: number;

  // === Market dimension (new) ===
  marketReferencePrice: number;
  marketSpreadPercent: number;
  marketMinPrice: number;
  marketMaxPrice: number;

  // === Oracle-Market cross dimension (new, most critical) ===
  oracleMarketDivergencePercent: number;
  oracleMarketDirection: 'oracle-above-market' | 'oracle-below-market' | 'aligned';
  oracleMarketInterpretation: string;

  // === Composite ===
  durationSeconds: number;
  riskLevel: RiskLevel;
  riskReason: string;

  sources: SourcePriceSnapshot[];
  affectedProtocols: Awaited<ReturnType<typeof findAffectedProtocols>>;
  lastUpdated: number;
}

interface PriceFetchResult {
  source: { provider: OracleProvider; chain: Blockchain; displayName: string };
  priceData: PriceData | null;
  error?: string;
}

// ---------- DEX price fetching helpers ----------

interface DexPriceFetchResult {
  pool: DexPoolConfig;
  price: number;
  error?: string;
}

async function fetchDexPrices(
  symbol: string,
  dexPools: DexPoolConfig[],
  signal?: AbortSignal
): Promise<DexPriceFetchResult[]> {
  const results = await Promise.all(
    dexPools.map(async (pool) => {
      try {
        let price: number | null = null;

        switch (pool.dexName) {
          case 'uniswap-v3': {
            const spotData = await twapOnChainService.getSpotPrice(symbol, pool.chainId, signal);
            price = spotData.spotPrice;
            break;
          }
          case 'curve': {
            const reference = pool.token1Symbol;
            const curveResult = await curvePoolService.getStablecoinPrice(
              symbol,
              reference,
              signal
            );
            price = curveResult?.price ?? null;
            break;
          }
        }

        if (price !== null && price > 0 && Number.isFinite(price)) {
          return { pool, price } as DexPriceFetchResult;
        }
        return { pool, price: 0, error: 'Invalid price' } as DexPriceFetchResult;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`Failed to fetch DEX price from ${pool.dexName} for ${symbol}: ${message}`);
        return { pool, price: 0, error: message } as DexPriceFetchResult;
      }
    })
  );

  return results.filter((r) => r.price > 0 && Number.isFinite(r.price));
}

// ---------- Market deviation calculation ----------

function calculateMarketDeviation(
  marketSources: SourcePriceSnapshot[]
): MarketDeviationResult | null {
  const validSources = marketSources.filter((s) => s.price > 0 && Number.isFinite(s.price));
  if (validSources.length === 0) return null;

  const prices = validSources.map((s) => s.price);
  const referencePrice = calculateFilteredMedian(prices);

  const deviations = validSources.map((s) => calculateDeviationPercent(s.price, referencePrice));
  const maxDeviationPercent = deviations.reduce(
    (max, d) => (Math.abs(d) > Math.abs(max) ? d : max),
    0
  );
  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  const spreadPercent = referencePrice > 0 ? ((maxPrice - minPrice) / referencePrice) * 100 : 0;

  return {
    referencePrice,
    maxDeviationPercent,
    minPrice,
    maxPrice,
    spreadPercent,
    riskLevel: getRiskLevel(maxDeviationPercent, MARKET_RISK_THRESHOLDS),
  };
}

// ---------- Oracle-Market divergence calculation ----------

function calculateOracleMarketDivergence(
  oracleMedian: number,
  marketMedian: number
): OracleMarketDivergence {
  if (marketMedian === 0) {
    return {
      oracleMedian,
      marketMedian: 0,
      divergencePercent: 0,
      direction: 'aligned',
      riskLevel: 'normal',
      interpretation: 'No market data available for comparison',
    };
  }

  const divergencePercent = ((oracleMedian - marketMedian) / marketMedian) * 100;
  const riskLevel = getRiskLevel(divergencePercent, ORACLE_MARKET_RISK_THRESHOLDS);

  let direction: OracleMarketDivergence['direction'];
  if (Math.abs(divergencePercent) < 0.1) {
    direction = 'aligned';
  } else if (divergencePercent > 0) {
    direction = 'oracle-above-market';
  } else {
    direction = 'oracle-below-market';
  }

  const interpretation = interpretOracleMarketDivergence(divergencePercent);

  return {
    oracleMedian,
    marketMedian,
    divergencePercent,
    direction,
    riskLevel,
    interpretation,
  };
}

function interpretOracleMarketDivergence(divergence: number): string {
  const abs = Math.abs(divergence);
  if (abs < 0.1) return 'Oracle and market prices are aligned';

  if (divergence > 0) {
    // Oracle reports higher than market → oracle lag during depeg
    if (abs >= 3)
      return `Oracle reports ${abs.toFixed(2)}% above market, indicating severe lag risk; lending protocols may underestimate depeg impact`;
    if (abs >= 1)
      return `Oracle reports ${abs.toFixed(2)}% above market, suggesting possible update delay`;
    return `Oracle reports ${abs.toFixed(2)}% above market, within normal range`;
  } else {
    // Oracle reports lower than market → rare, oracle anomaly or DEX illiquidity
    if (abs >= 3)
      return `Oracle reports ${abs.toFixed(2)}% below market; check for oracle source anomalies and DEX liquidity issues`;
    if (abs >= 1)
      return `Oracle reports ${abs.toFixed(2)}% below market; may indicate oracle anomaly or DEX illiquidity`;
    return `Oracle reports ${abs.toFixed(2)}% below market, within normal range`;
  }
}

// ---------- Composite risk calculation ----------

// Rank of each risk level; higher means more severe. Drives both the
// composite-level selection and the oracle-vs-cross-divergence comparison.
const RISK_LEVEL_RANK: Record<RiskLevel, number> = {
  normal: 0,
  warning: 1,
  critical: 2,
  severe: 3,
};

function calculateCompositeRisk(
  oracleRisk: RiskLevel,
  marketRisk: RiskLevel,
  crossRisk: RiskLevel
): { level: RiskLevel; reason: string } {
  const levels = [oracleRisk, marketRisk, crossRisk];
  const maxLevel = levels.reduce((max, l) => (RISK_LEVEL_RANK[l] > RISK_LEVEL_RANK[max] ? l : max));

  // Generate one-sentence risk reason
  let reason: string;
  if (maxLevel === 'normal') {
    reason = 'All price sources are normal; no depeg risk detected';
  } else if (crossRisk !== 'normal' && RISK_LEVEL_RANK[crossRisk] >= RISK_LEVEL_RANK[oracleRisk]) {
    reason = `Divergence detected between oracle and DEX market prices; possible oracle lag or market anomaly`;
  } else if (marketRisk !== 'normal') {
    reason = `Abnormal deviation in DEX market prices; may reflect actual depeg conditions`;
  } else {
    reason = `Deviation among oracle quotes detected; check price source consistency`;
  }

  return { level: maxLevel, reason };
}

// ---------- Main snapshot calculation ----------

export async function calculateStablecoinDepegSnapshot(
  symbol: StablecoinSymbol,
  options: { signal?: AbortSignal; chain?: Blockchain } = {}
): Promise<StablecoinDepegSnapshot> {
  const cacheKey = `snapshot:${symbol}:${options.chain ?? 'all'}`;
  const cached = snapshotCache.get<StablecoinDepegSnapshot>(cacheKey);
  if (cached) {
    return cached;
  }

  // A caller-owned signal cannot safely be shared: aborting one HTTP request
  // must not cancel another request that happens to need the same snapshot.
  // Signal-free calls (cron, MCP and most server reads) can share one costly
  // recomputation after cache expiry.
  if (options.signal) {
    return loadStablecoinDepegSnapshot(symbol, options);
  }

  const pending = snapshotInFlight.get(cacheKey);
  if (pending) return pending;

  const request = loadStablecoinDepegSnapshot(symbol, options);
  snapshotInFlight.set(cacheKey, request);
  try {
    return await request;
  } finally {
    if (snapshotInFlight.get(cacheKey) === request) {
      snapshotInFlight.delete(cacheKey);
    }
  }
}

async function loadStablecoinDepegSnapshot(
  symbol: StablecoinSymbol,
  options: { signal?: AbortSignal; chain?: Blockchain }
): Promise<StablecoinDepegSnapshot> {
  const cacheKey = `snapshot:${symbol}:${options.chain ?? 'all'}`;

  const config = getStablecoinConfig(symbol);
  if (!config) {
    throw new Error(`Stablecoin not configured: ${symbol}`);
  }
  // A chain-scoped pre-trade assessment only needs peg evidence on the chain
  // being traded. Evaluating every configured chain fans a single check into
  // dozens of RPC subrequests and exceeds the Worker subrequest budget.
  const chainId = options.chain ? BLOCKCHAIN_TO_CHAIN_ID[options.chain] : null;
  const sources =
    chainId === null
      ? config.sources
      : config.sources.filter((source) => BLOCKCHAIN_TO_CHAIN_ID[source.chain] === chainId);
  const dexPools =
    chainId === null ? config.dexPools : config.dexPools.filter((pool) => pool.chainId === chainId);

  // === Step 0: Kick off the DEX market fetch (Step 2 below) as a prefetch.
  // DEX quotes do not depend on the oracle medians computed in Step 1, so the
  // two fan-outs overlap instead of paying their latencies back to back —
  // these snapshots sit behind a short cache TTL, so high-frequency stablecoin
  // pre-trade checks re-pay both hops on every miss.
  const dexPromise = fetchDexPrices(symbol, dexPools, options.signal);

  // === Step 1: Fetch Oracle prices (existing logic) ===
  const fetchResults = await Promise.all(
    sources.map(async (source) => {
      try {
        const priceData = await fetchPriceWithDatabase(
          source.provider,
          source.symbol,
          source.chain,
          false,
          options.signal
        );
        return {
          source,
          priceData,
        } as PriceFetchResult;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(
          `Failed to fetch ${source.provider}/${source.symbol} on ${source.chain}: ${message}`
        );
        return {
          source,
          priceData: null,
          error: message,
        } as PriceFetchResult;
      }
    })
  );

  const successfulResults = fetchResults.filter(
    (r): r is PriceFetchResult & { priceData: PriceData } =>
      r.priceData !== null && r.priceData.price > 0 && Number.isFinite(r.priceData.price)
  );

  if (successfulResults.length === 0) {
    throw new Error(`No valid price sources for ${symbol}`);
  }

  const oraclePrices = successfulResults.map((r) => r.priceData.price);
  const oracleReferencePrice = calculateFilteredMedian(oraclePrices);

  const oracleSources: SourcePriceSnapshot[] = successfulResults.map((r) => ({
    sourceId: `${r.source.provider}:${r.source.chain}:${symbol}`,
    provider: r.priceData.provider,
    chain: r.priceData.chain ?? r.source.chain,
    symbol,
    price: r.priceData.price,
    timestamp: r.priceData.timestamp,
    deviationPercent: calculateDeviationPercent(r.priceData.price, oracleReferencePrice),
    verification: r.priceData.verification,
    category: 'oracle' as const,
  }));

  const oracleDeviations = oracleSources.map((s) => s.deviationPercent);
  const oracleMaxDeviation = oracleDeviations.reduce(
    (max, d) => (Math.abs(d) > Math.abs(max) ? d : max),
    0
  );
  const oracleMinPrice = Math.min(...oracleSources.map((s) => s.price));
  const oracleMaxPrice = Math.max(...oracleSources.map((s) => s.price));
  const oracleSpread =
    oracleReferencePrice > 0 ? ((oracleMaxPrice - oracleMinPrice) / oracleReferencePrice) * 100 : 0;

  // === Step 2: Fetch DEX market prices (new) — started as a prefetch above ===
  const dexResults = await dexPromise;

  const marketSources: SourcePriceSnapshot[] = dexResults.map((r) => ({
    sourceId: `dex:${r.pool.dexName}:${r.pool.chain}:${symbol}`,
    provider: 'twap' as OracleProvider, // Use TWAP as provider for Uniswap; curve/1inch are not oracle providers
    chain: r.pool.chain,
    symbol,
    price: r.price,
    timestamp: Date.now(),
    deviationPercent: 0, // Will be calculated below
    category: 'market' as const,
    dexName: r.pool.dexName,
    poolAddress: r.pool.poolAddress,
    feeTier: r.pool.feeTier,
  }));

  // === Step 3: Calculate Market internal deviation ===
  const marketDeviation = calculateMarketDeviation(marketSources);

  // Update market source deviations against market reference
  if (marketDeviation) {
    for (const source of marketSources) {
      source.deviationPercent = calculateDeviationPercent(
        source.price,
        marketDeviation.referencePrice
      );
    }
  }

  // === Step 4: Calculate Oracle-Market cross divergence ===
  const marketMedian = marketDeviation?.referencePrice ?? 0;
  const crossDivergence = calculateOracleMarketDivergence(oracleReferencePrice, marketMedian);

  // === Step 5: Composite risk rating ===
  const oracleRisk = getRiskLevel(oracleMaxDeviation, STABLECOIN_RISK_THRESHOLDS);
  const marketRisk = marketDeviation?.riskLevel ?? 'normal';
  const crossRisk = crossDivergence.riskLevel;
  const composite = calculateCompositeRisk(oracleRisk, marketRisk, crossRisk);

  // === Step 6: Duration tracking (based on composite risk) ===
  const durationSeconds = trackRiskLevelDuration(`stablecoin:${symbol}`, composite.level);

  // === Step 7: Affected protocols (enhanced with divergence) ===
  const affectedProtocols = await findAffectedProtocols(symbol, {
    includeBorrowRole: true,
    oracleMarketDivergence: crossDivergence.divergencePercent,
    buildRiskSummary: ({ protocolName, chainName, ltPercent, role }) =>
      role === 'collateral'
        ? `${protocolName} on ${chainName} accepts ${symbol} as collateral (LT ${ltPercent.toFixed(0)}%). A depreciation of ${symbol} reduces the Health Factor of positions using it as collateral.`
        : `${protocolName} on ${chainName} supports borrowing ${symbol} ${ltPercent > 0 ? `(LT ${ltPercent.toFixed(0)}%)` : 'as the base asset'}. An appreciation of ${symbol} makes debt denominated in ${symbol} more likely to trigger liquidation.`,
  });

  // === Build final snapshot ===
  const allSources = [...oracleSources, ...marketSources].sort((a, b) => a.price - b.price);

  const snapshot: StablecoinDepegSnapshot = {
    symbol,
    displayName: config.displayName,
    targetPeg: config.targetPeg,

    // Oracle dimension
    referencePrice: roundTo(oracleReferencePrice, 6),
    referenceMethod: 'filtered-median',
    maxDeviationPercent: roundTo(oracleMaxDeviation, 4),
    minPrice: roundTo(oracleMinPrice, 6),
    maxPrice: roundTo(oracleMaxPrice, 6),
    spreadPercent: roundTo(oracleSpread, 4),

    // Market dimension
    marketReferencePrice: roundTo(marketDeviation?.referencePrice ?? 0, 6),
    marketSpreadPercent: roundTo(marketDeviation?.spreadPercent ?? 0, 4),
    marketMinPrice: roundTo(marketDeviation?.minPrice ?? 0, 6),
    marketMaxPrice: roundTo(marketDeviation?.maxPrice ?? 0, 6),

    // Oracle-Market cross dimension
    oracleMarketDivergencePercent: roundTo(crossDivergence.divergencePercent, 4),
    oracleMarketDirection: crossDivergence.direction,
    oracleMarketInterpretation: crossDivergence.interpretation,

    // Composite
    durationSeconds,
    riskLevel: composite.level,
    riskReason: composite.reason,

    sources: allSources,
    affectedProtocols,
    lastUpdated: Date.now(),
  };

  snapshotCache.set(cacheKey, snapshot, SNAPSHOT_CACHE_TTL);
  return snapshot;
}

export async function calculateAllStablecoinSnapshots(
  options: {
    /** Limit a request-path evaluation to the stablecoins it actually touches. */
    symbols?: readonly string[];
    signal?: AbortSignal;
    /** Optional chain scope for bounded request-path evaluation. */
    chain?: Blockchain;
  } = {}
): Promise<StablecoinDepegSnapshot[]> {
  const selectedSymbols = options.symbols
    ? [...new Set(options.symbols.map((symbol) => symbol.toUpperCase()))].sort()
    : null;
  const chainSuffix = options.chain ? `:${options.chain}` : '';
  const cacheKey = selectedSymbols
    ? `snapshots:${selectedSymbols.join(',')}${chainSuffix}`
    : `all-snapshots${chainSuffix}`;
  const cached = snapshotCache.get<StablecoinDepegSnapshot[]>(cacheKey);
  if (cached) {
    return cached;
  }

  const { STABLECOINS } = await import('./config');
  const selectedCoins = selectedSymbols
    ? STABLECOINS.filter((coin) => selectedSymbols.includes(coin.symbol))
    : STABLECOINS;
  const results = await Promise.allSettled(
    selectedCoins.map((coin) =>
      calculateStablecoinDepegSnapshot(coin.symbol, {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.chain ? { chain: options.chain } : {}),
      })
    )
  );

  const snapshots: StablecoinDepegSnapshot[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') {
      snapshots.push(result.value);
    } else {
      // "No valid price sources" is an expected, non-fatal condition: it means
      // the stablecoin's oracle feeds aren't active in the DB yet (e.g. a
      // niche coin pending feed sync). Log it as a warning so it doesn't read
      // as a system error; genuinely unexpected failures stay at error level.
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      const isNoSources = /^No valid price sources for /.test(reason);
      if (isNoSources) {
        logger.warn(`Stablecoin snapshot unavailable (no active feeds yet): ${reason}`);
      } else {
        logger.error('Failed to calculate stablecoin snapshot', result.reason);
      }
    }
  }

  const sorted = snapshots.sort(
    (a, b) => Math.abs(b.maxDeviationPercent) - Math.abs(a.maxDeviationPercent)
  );

  snapshotCache.set(cacheKey, sorted, SNAPSHOT_CACHE_TTL);
  return sorted;
}
