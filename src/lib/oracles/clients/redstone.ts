import { OracleProviderError } from '@/lib/errors';
import { BaseOracleClient, OracleCache } from '@/lib/oracles/base';
import {
  SPREAD_PERCENTAGES,
  isRedStoneSymbolSupportedAsync,
} from '@/lib/oracles/constants/redstoneConstants';
import { findReviewedRedstonePushFeedBySymbol } from '@/lib/oracles/constants/reviewedRedstonePushFeedCatalog';
import { redstoneSymbols } from '@/lib/oracles/constants/supportedSymbols';
import { resolveOracleAgeSeconds } from '@/lib/oracles/oracleAge';
import {
  fetchRedStoneFeedSnapshot,
  REDSTONE_AUTHENTICATED_GATEWAY_URL,
} from '@/lib/oracles/services/redstoneGateway';
import { readRedstonePushAggregator } from '@/lib/oracles/services/redstonePushOnChain';
import { isSymbolActiveInCacheSync } from '@/lib/oracles/utils/dynamicFeedResolver';
import { feedCacheKey, hasCacheableSourceTime } from '@/lib/oracles/utils/feedCacheKey';
import { withOracleRetry, ORACLE_RETRY_PRESETS } from '@/lib/oracles/utils/retry';
import { buildApiVerification, buildEvmVerification } from '@/lib/oracles/utils/verificationUtils';
import { roundTo } from '@/lib/utils/format';
import { createLogger, normalizeError } from '@/lib/utils/logger';
import { toMilliseconds } from '@/lib/utils/timestamp';
import {
  OracleProvider,
  Blockchain,
  type PriceData,
  type ConfidenceInterval,
  type RedStoneTokenOnChainData,
} from '@/types/oracle';

const logger = createLogger('RedStoneClient');

const REDSTONE_CACHE_TTL = {
  PRICE: 10000,
};

// Push feeds update on 6h/12h/24h heartbeats and carry their on-chain
// updatedAt as timestamp, so a 30s local cache (aligned with Chainlink on-chain
// reads) keeps freshness checks unchanged while cutting repeated RPC reads.
const REDSTONE_PUSH_CACHE_TTL_MS = 30_000;

const REDSTONE_API_CHAINS: readonly Blockchain[] = [
  Blockchain.ETHEREUM,
  Blockchain.ARBITRUM,
  Blockchain.OPTIMISM,
  Blockchain.POLYGON,
  Blockchain.AVALANCHE,
  Blockchain.BASE,
  Blockchain.BNB_CHAIN,
  Blockchain.FANTOM,
  Blockchain.LINEA,
  Blockchain.MANTLE,
  Blockchain.SCROLL,
  Blockchain.ZKSYNC,
];

function buildRedStonePriceUrl(symbol: string): string {
  const url = new URL(
    '/v2/data-packages/latest-by-data-feeds/redstone-primary-prod',
    REDSTONE_AUTHENTICATED_GATEWAY_URL
  );
  url.searchParams.set('dataFeedIds', symbol);
  return url.toString();
}

interface RedStonePriceResponse {
  symbol: string;
  value: number;
  timestamp: number;
  provider?: string;
  permawireTx?: string;
  source?: {
    value: number;
    timestamp: number;
  }[];
  change24h?: number;
  change24hPercent?: number;
}

export class RedStoneClient extends BaseOracleClient {
  name = OracleProvider.REDSTONE;
  supportedChains = [...REDSTONE_API_CHAINS];

  protected supportedSymbolsList = [...redstoneSymbols];

  defaultUpdateIntervalMinutes = 10;
  private cache = new OracleCache();
  private pushInFlight = new Map<string, Promise<PriceData | null>>();

  constructor() {
    super();
    this.cache.startCleanupInterval();
  }

  private generateConfidenceInterval(price: number, symbol: string): ConfidenceInterval {
    const spreadPercentage = SPREAD_PERCENTAGES[symbol.toUpperCase()] || 0.05;
    const halfSpread = price * (spreadPercentage / 100 / 2);

    return {
      bid: roundTo(price - halfSpread, 4),
      ask: roundTo(price + halfSpread, 4),
      widthPercentage: roundTo(spreadPercentage, 4),
    };
  }

  private classifyError(error: unknown): string {
    if (error instanceof Error) {
      if (error instanceof AggregateError) {
        if (error.errors.some((nested) => this.isRateLimitError(nested))) {
          return 'RATE_LIMIT_ERROR';
        }
        const nestedCodes = error.errors.map((nested) => this.classifyError(nested));
        if (nestedCodes.includes('TIMEOUT_ERROR')) return 'TIMEOUT_ERROR';
        if (nestedCodes.includes('NETWORK_ERROR')) return 'NETWORK_ERROR';
        if (nestedCodes.includes('PARSE_ERROR')) return 'PARSE_ERROR';
      }
      const status =
        (error as Error & { status?: number; response?: { status?: number } }).status ??
        (error as Error & { response?: { status?: number } }).response?.status;
      if (
        status === 429 ||
        error.message.includes('HTTP 429') ||
        error.message.includes('rate limit')
      ) {
        return 'RATE_LIMIT_ERROR';
      }
      if (
        status === 504 ||
        error.message.toLowerCase().includes('timeout') ||
        error.message.includes('ETIMEDOUT') ||
        error.message.includes('ECONNABORTED')
      ) {
        return 'TIMEOUT_ERROR';
      }
      if (
        error.message.includes('network') ||
        error.message.includes('ECONNREFUSED') ||
        error.message.includes('ECONNRESET') ||
        error.message.includes('ENOTFOUND') ||
        error.message.includes('EAI_AGAIN') ||
        error.message.toLowerCase().includes('fetch failed') ||
        error.message.toLowerCase().includes('network')
      ) {
        return 'NETWORK_ERROR';
      }
      if (error.message.includes('parse') || error.message.includes('JSON')) {
        return 'PARSE_ERROR';
      }
      const cause = (error as Error & { cause?: unknown }).cause;
      if (cause !== undefined && cause !== error) return this.classifyError(cause);
    }
    return 'FETCH_ERROR';
  }

  private isRateLimitError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const status =
      (error as Error & { status?: number; response?: { status?: number } }).status ??
      (error as Error & { response?: { status?: number } }).response?.status;
    return (
      status === 429 ||
      error.message.includes('HTTP 429') ||
      error.message.toLowerCase().includes('rate limit') ||
      (error instanceof AggregateError &&
        error.errors.some((nested) => this.isRateLimitError(nested)))
    );
  }

  private async fetchRealPrice(symbol: string, signal?: AbortSignal): Promise<PriceData | null> {
    const pushFeed = findReviewedRedstonePushFeedBySymbol(symbol);
    // Push on-chain aggregators and authenticated gateway packages are
    // distinct sources; each cache key pins the exact native identity.
    const cacheKey = feedCacheKey({
      provider: 'redstone',
      networkId: pushFeed ? `evm:${pushFeed.chainId}` : 'gateway',
      nativeFeedId: pushFeed ? pushFeed.address : symbol,
      valueType: 'price',
      params: [pushFeed ? 'push-onchain' : 'gateway'],
    });
    const cached = this.cache.get<PriceData>(cacheKey);
    if (cached) {
      return cached;
    }

    if (pushFeed) {
      const inFlightKey = `${pushFeed.chainId}:${pushFeed.address}`;
      let pending = this.pushInFlight.get(inFlightKey);
      if (!pending) {
        pending = (async () => {
          const reading = await readRedstonePushAggregator(pushFeed, { signal });
          if (!reading) return null;
          const priceData: PriceData = {
            provider: this.name,
            symbol,
            price: reading.price,
            timestamp: reading.timestampMs,
            decimals: 8,
            confidence: 0.97,
            confidenceSource: 'estimated',
            confidenceInterval: this.generateConfidenceInterval(reading.price, symbol),
            change24h: 0,
            change24hPercent: 0,
            source: 'redstone-push-onchain',
            dataSource: 'real',
            roundId: reading.roundId,
            answeredInRound: reading.answeredInRound,
            ingestionTimestamp: Date.now(),
            verification: {
              ...buildEvmVerification(
                pushFeed.address,
                pushFeed.chainId,
                'aggregator-v3-latestRoundData'
              ),
              sourceTimestamp: Math.floor(reading.timestampMs / 1000),
            },
          };
          this.cache.set(cacheKey, priceData, REDSTONE_PUSH_CACHE_TTL_MS);
          return priceData;
        })().finally(() => {
          this.pushInFlight.delete(inFlightKey);
        });
        this.pushInFlight.set(inFlightKey, pending);
      }
      const pushPrice = await pending;
      if (pushPrice) return pushPrice;
      // This symbol is registered as a reviewed on-chain Push feed. The
      // authenticated gateway is a distinct, unregistered source, so falling
      // through to it would let a same-named gateway package silently replace
      // the registered aggregator on RPC failure, stale data or identity
      // mismatch. Fail closed instead of substituting another source.
      return null;
    }

    let attemptCount = 0;

    try {
      const result = await withOracleRetry(
        async () => {
          attemptCount++;
          if (signal?.aborted) {
            throw new OracleProviderError(
              'RedStone request cancelled',
              'redstone',
              'CANCELLED',
              { symbol, attemptCount },
              signal.reason instanceof Error ? signal.reason : undefined
            );
          }

          try {
            // The official SDK verifies each package signature against the
            // current redstone-primary-prod signer set and requires three
            // unique signers before exposing the median price.
            const snapshot = await fetchRedStoneFeedSnapshot(symbol);
            if (!snapshot) return null;

            return this.parsePriceResponse(
              {
                symbol: snapshot.dataFeedId,
                value: snapshot.value,
                timestamp: snapshot.timestampMilliseconds,
                provider: 'redstone-primary-prod',
              },
              symbol
            );
          } catch (error) {
            if (error instanceof OracleProviderError) throw error;
            const errorCode = this.classifyError(error);
            throw new OracleProviderError(
              `Failed to fetch price: ${error instanceof Error ? error.message : 'Unknown error'}`,
              'redstone',
              errorCode,
              { symbol, attemptCount },
              error instanceof Error ? error : undefined
            );
          }
        },
        'fetchRealPrice',
        ORACLE_RETRY_PRESETS.standard,
        signal
      );

      if (result) {
        this.cache.set(cacheKey, result, REDSTONE_CACHE_TTL.PRICE);
      }

      return result;
    } catch (error) {
      if (error instanceof OracleProviderError) {
        throw error;
      }
      throw new OracleProviderError(
        `Failed to fetch price for ${symbol}: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'redstone',
        this.classifyError(error),
        { symbol, attemptCount },
        error instanceof Error ? error : undefined
      );
    }
  }

  /**
   * Confirm the feed RedStone answered with is the feed we asked for.
   *
   * The `?symbol=X` endpoint does not always resolve to exactly `X`. Observed
   * 2026-08-24 to 2026-08-26 (~45h): a request for `WBTC` came back as
   * `WBTC/BTC` (~1.0), `STETH` as `stETH/ETH` (~1.0) and `USDC` as `USDC/BRL`
   * (~5.17). The caller took `data[0]` unconditionally, so those cross-rate
   * values were persisted as if they were USD prices and skewed consensus for
   * the whole window without ever raising an error.
   *
   * RedStone symbols are case-sensitive, so the comparison is exact. A
   * case-insensitive fallback keeps a pure casing normalisation on their side
   * from breaking a feed that works today, but any wider difference is a
   * different asset and must not be stored.
   */
  private assertSymbolMatches(response: RedStonePriceResponse, symbol: string): void {
    const returned = response.symbol;

    if (typeof returned !== 'string' || returned.length === 0) {
      throw new OracleProviderError(
        `Missing symbol in response for ${symbol}`,
        'redstone',
        'PARSE_ERROR',
        { symbol, receivedSymbol: returned }
      );
    }

    if (returned === symbol) {
      return;
    }

    if (returned.toLowerCase() === symbol.toLowerCase()) {
      logger.warn('RedStone returned the requested symbol with different casing', {
        requested: symbol,
        received: returned,
      });
      return;
    }

    throw new OracleProviderError(
      `Symbol mismatch: requested ${symbol}, received ${returned}`,
      'redstone',
      'PARSE_ERROR',
      { symbol, receivedSymbol: returned }
    );
  }

  private parsePriceResponse(response: RedStonePriceResponse, symbol: string): PriceData {
    this.assertSymbolMatches(response, symbol);
    const price = response.value;
    // External API data is untrusted. A missing/non-finite `value` must be
    // rejected here rather than cached as NaN, which would otherwise poison
    // downstream deviation/accuracy math. The timestamp is already validated
    // by toMilliseconds; the price needs the same guard at this data boundary.
    if (typeof price !== 'number' || !Number.isFinite(price)) {
      throw new OracleProviderError(
        `Invalid or missing price value for ${symbol}`,
        'redstone',
        'PARSE_ERROR',
        { symbol, value: price }
      );
    }
    const timestamp = toMilliseconds(response.timestamp);
    const confidenceInterval = this.generateConfidenceInterval(price, symbol);

    return {
      provider: this.name,
      // Preserve the exact requested casing — RedStone symbols are case-sensitive
      // (e.g. `etrUSD_FUNDAMENTAL`) and downstream grouping keys off the
      // requested symbol, so uppercasing here would corrupt mixed-case symbols.
      symbol,
      price,
      timestamp,
      decimals: 8,
      confidence: 0.97,
      confidenceSource: 'estimated',
      confidenceInterval,
      change24h: response.change24h ?? 0,
      change24hPercent: response.change24hPercent ?? 0,
      source: response.provider,
      ingestionTimestamp: Date.now(),
    };
  }

  async getPrice(
    symbol: string,
    chain?: Blockchain,
    options?: { signal?: AbortSignal }
  ): Promise<PriceData> {
    this.validateGetPriceParams(symbol, options);
    const pushFeed = findReviewedRedstonePushFeedBySymbol(symbol);

    try {
      const realPrice = await this.fetchRealPrice(symbol, options?.signal);

      if (realPrice) {
        // Central schema validation: the live-fetch path must reject untrusted
        // NaN/negative prices or non-positive/non-integer timestamps instead of
        // caching them. This is the canonical chokepoint every RedStone price
        // traverses before reaching the cache/downstream math.
        // Preserve the on-chain aggregator proof for reviewed Push feeds.
        // Replacing it with an API verification would erase the native
        // identity required by the shared Registry proof contract.
        const verification =
          realPrice.verification?.type === 'on-chain'
            ? realPrice.verification
            : buildApiVerification(
                buildRedStonePriceUrl(symbol),
                'getPrice',
                'RedStone authenticated gateway; signer-verified'
              );
        return this.validatePriceData(
          {
            ...realPrice,
            chain,
            verification,
          },
          'getPrice'
        );
      }

      if (pushFeed) {
        throw this.createError(
          `Reviewed RedStone Push feed ${symbol} (evm:${pushFeed.chainId}:${pushFeed.address}) is unavailable or stale; gateway fallback is disabled for registered feeds`,
          'FETCH_ERROR'
        );
      }

      throw this.createError(
        `No fresh signer-verified price data available for ${symbol} from RedStone gateway`,
        'FETCH_ERROR'
      );
    } catch (error) {
      this.handleGetPriceError(error, 'RedStone', 'REDSTONE_ERROR');
    }
  }

  clearCache(): void {
    this.cache.stopCleanupInterval();
    this.cache.clear();
    this.cache.startCleanupInterval();
  }

  /**
   * DB-first symbol support, overriding the base class's curated static-list
   * check. RedStone symbols are case-sensitive (e.g. `etrUSD_FUNDAMENTAL`),
   * and the active-feed registry is the authoritative source — discovery upserts
   * feeds (including mixed-case ones) that are absent from the all-uppercase
   * static list. Without this, `resolveProvidersForSymbol` would exclude
   * RedStone for any symbol not in the static list, so it would never be fetched
   * or counted as a provider in consensus / pre-trade quorum.
   *
   * Reads the warm in-memory feed cache synchronously (no async DB call, since
   * this is a sync method) and falls back to the curated static list — and its
   * chain check — when the cache is cold.
   */
  override isSymbolSupported(symbol: string, chain?: Blockchain): boolean {
    const apiSupportsSymbol = this.isApiSymbolSupported(symbol);
    if (chain === undefined) {
      return apiSupportsSymbol;
    }
    return apiSupportsSymbol && REDSTONE_API_CHAINS.includes(chain);
  }

  override getSupportedChainsForSymbol(symbol: string): Blockchain[] {
    return this.isApiSymbolSupported(symbol) ? [...REDSTONE_API_CHAINS] : [];
  }

  private isApiSymbolSupported(symbol: string): boolean {
    if (isSymbolActiveInCacheSync('redstone', symbol)) return true;
    const upperSymbol = symbol.toUpperCase();
    return redstoneSymbols.includes(upperSymbol as (typeof redstoneSymbols)[number]);
  }

  override destroy(): void {
    this.pushInFlight.clear();
    this.cache.destroy();
  }

  async isSymbolSupportedAsync(symbol: string): Promise<boolean> {
    return isRedStoneSymbolSupportedAsync(symbol);
  }

  async getTokenOnChainData(symbol: string): Promise<RedStoneTokenOnChainData | null> {
    const pushFeed = findReviewedRedstonePushFeedBySymbol(symbol);
    const cacheKey = feedCacheKey({
      provider: 'redstone',
      networkId: pushFeed ? `evm:${pushFeed.chainId}` : 'gateway',
      nativeFeedId: pushFeed ? pushFeed.address : symbol,
      valueType: 'onchain-data',
      params: [pushFeed ? 'push-onchain' : 'gateway'],
    });
    const cached = this.cache.get<RedStoneTokenOnChainData>(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      const priceData = await this.fetchRealPrice(symbol);
      if (!priceData) {
        return null;
      }

      const dataAge = resolveOracleAgeSeconds(priceData);

      const onChainData: RedStoneTokenOnChainData = {
        symbol,
        price: priceData.price,
        decimals: priceData.decimals || 8,
        bid: priceData.confidenceInterval?.bid || null,
        ask: priceData.confidenceInterval?.ask || null,
        spreadPercentage: priceData.confidenceInterval?.widthPercentage || null,
        supportedChainsCount: this.supportedChains.length,
        updateIntervalMinutes: this.defaultUpdateIntervalMinutes,
        provider: priceData.source || 'redstone',
        dataAge,
        lastUpdated: priceData.timestamp,
      };

      if (hasCacheableSourceTime(priceData.timestamp)) {
        this.cache.set(cacheKey, onChainData, 60000);
      }
      return onChainData;
    } catch (error) {
      logger.error(`Failed to get on-chain data for ${symbol}`, normalizeError(error));
      return null;
    }
  }
}

export type { RedStoneTokenOnChainData };
