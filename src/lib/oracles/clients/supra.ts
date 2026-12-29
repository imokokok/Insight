import { BaseOracleClient, OracleCache } from '@/lib/oracles/base';
import { BLOCKCHAIN_TO_CHAIN_ID } from '@/lib/oracles/constants/chainMapping';
import {
  SUPRA_PUSH_METHOD,
  SUPRA_PUSH_SOURCE,
  findReviewedSupraPushFeed,
  type ReviewedSupraPushFeed,
} from '@/lib/oracles/constants/reviewedSupraPushFeedCatalog';
import { supraSymbols, SUPRA_AVAILABLE_PAIRS } from '@/lib/oracles/constants/supportedSymbols';
import {
  SUPRA_DORA_REST_URL,
  getSupraPairIndexAsync,
} from '@/lib/oracles/constants/supraConstants';
import { getSupraDataService } from '@/lib/oracles/services/supraDataService';
import { readSupraPushSvalue } from '@/lib/oracles/services/supraPushOnChain';
import { isSymbolActiveInCacheSync } from '@/lib/oracles/utils/dynamicFeedResolver';
import { feedCacheKey, hasCacheableSourceTime } from '@/lib/oracles/utils/feedCacheKey';
import { buildApiVerification, buildEvmVerification } from '@/lib/oracles/utils/verificationUtils';
import { roundTo } from '@/lib/utils/format';
import { createLogger, normalizeError } from '@/lib/utils/logger';
import {
  OracleProvider,
  Blockchain,
  type SupraTokenOnChainData,
  type PriceData,
} from '@/types/oracle';
import { FailureMode } from '@/types/oracle/signals';

const logger = createLogger('SupraClient');

export type { SupraTokenOnChainData };

export class SupraClient extends BaseOracleClient {
  name = OracleProvider.SUPRA;
  supportedChains = [
    Blockchain.ETHEREUM,
    Blockchain.ARBITRUM,
    Blockchain.OPTIMISM,
    Blockchain.POLYGON,
    Blockchain.BASE,
    Blockchain.SOLANA,
    Blockchain.BNB_CHAIN,
    Blockchain.AVALANCHE,
    Blockchain.ZKSYNC,
    Blockchain.SCROLL,
    Blockchain.MANTLE,
    Blockchain.LINEA,
    Blockchain.SUPRA_CHAIN,
    Blockchain.APTOS,
    Blockchain.SUI,
  ];

  supportedSymbolsList = [...supraSymbols];

  defaultUpdateIntervalMinutes = 5;
  private cache = new OracleCache();

  constructor() {
    super();
    this.cache.startCleanupInterval();
  }

  private buildPushPriceData(
    feed: ReviewedSupraPushFeed,
    reading: Awaited<ReturnType<typeof readSupraPushSvalue>> & object,
    chain: Blockchain,
    symbol: string
  ): PriceData {
    const identity = `${feed.contractAddress.toLowerCase()}:${feed.pairIndex}`;
    return this.validatePriceData(
      {
        provider: OracleProvider.SUPRA,
        symbol,
        price: reading.price,
        timestamp: reading.timestampMs,
        decimals: 8,
        confidence: 0.95,
        chain,
        source: SUPRA_PUSH_SOURCE,
        dataSource: 'real',
        ingestionTimestamp: Date.now(),
        failureMode: FailureMode.NONE,
        countsTowardOracleQuorum: true,
        pairIndex: feed.pairIndex,
        roundId: reading.roundId,
        answeredInRound: reading.roundId,
        feedId: identity,
        verification: {
          ...buildEvmVerification(feed.contractAddress, feed.chainId, SUPRA_PUSH_METHOD),
          feedHash: identity,
          rawValue: reading.priceE8,
          sourceTimestamp: reading.sourceTimestampSeconds,
          valueExponent: -feed.decimals,
        },
      },
      'getPrice'
    );
  }

  async getPrice(
    symbol: string,
    chain?: Blockchain,
    options?: { signal?: AbortSignal }
  ): Promise<PriceData> {
    this.validateGetPriceParams(symbol, options);

    const upperSymbol = symbol.toUpperCase();
    const targetChain = chain ?? Blockchain.ETHEREUM;
    const targetChainId = BLOCKCHAIN_TO_CHAIN_ID[targetChain] ?? 0;
    const pushFeed = findReviewedSupraPushFeed(upperSymbol, targetChainId);
    if (pushFeed) {
      try {
        const reading = await readSupraPushSvalue(pushFeed, {
          nowMs: Date.now(),
          signal: options?.signal,
        });
        if (!reading) {
          throw this.createError(
            `Reviewed Supra on-chain feed ${upperSymbol} (evm:${pushFeed.chainId}:pair ${pushFeed.pairIndex}) is unavailable or stale`,
            'NO_DATA_AVAILABLE'
          );
        }
        return this.buildPushPriceData(pushFeed, reading, targetChain, upperSymbol);
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error) {
          throw error;
        }
        this.handleGetPriceError(error, 'Supra', 'SUPRA_ERROR');
      }
    }

    const pairIndex = await getSupraPairIndexAsync(upperSymbol);

    if (pairIndex === null) {
      throw this.createError(
        `Symbol '${upperSymbol}' is not supported by Supra`,
        'SYMBOL_NOT_SUPPORTED'
      );
    }

    try {
      const supraDataService = getSupraDataService();
      const latestData = await supraDataService.fetchLatestPrice(upperSymbol, options?.signal);

      if (!latestData || isNaN(latestData.price) || latestData.price <= 0) {
        throw this.createError(
          `No price data available for ${upperSymbol} from Supra DORA`,
          'NO_DATA_AVAILABLE'
        );
      }

      // Central schema validation: Supra's DORA response is untrusted; reject
      // NaN/negative prices or bad timestamps before caching.
      return this.validatePriceData(
        {
          provider: OracleProvider.SUPRA,
          symbol: upperSymbol,
          price: latestData.price,
          timestamp: latestData.timestamp,
          decimals: latestData.decimals ?? 8,
          confidence: 0.95,
          chain: chain || Blockchain.ETHEREUM,
          source: 'supra-dora',
          // DORA's REST proof must be submitted to Supra's Pull contract for
          // signature verification. The read-only adapter decodes the proof
          // payload locally, so it is useful for display but cannot vote in
          // consensus until that verification is performed.
          countsTowardOracleQuorum: false,
          pairIndex: latestData.pairIndex,
          high24h: latestData.high24h,
          low24h: latestData.low24h,
          change24h: latestData.change24h ?? 0,
          change24hPercent: latestData.change24hPercent ?? latestData.change24h ?? 0,
          ingestionTimestamp: Date.now(),
          verification: buildApiVerification(
            `${SUPRA_DORA_REST_URL}/price`,
            'fetchLatestPrice',
            'Supra DORA'
          ),
        },
        'getPrice'
      );
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) {
        throw error;
      }
      this.handleGetPriceError(error, 'Supra', 'SUPRA_ERROR');
    }
  }

  async getTokenOnChainData(
    symbol: string,
    chain?: Blockchain
  ): Promise<SupraTokenOnChainData | null> {
    const upperSymbol = symbol.toUpperCase();
    // D1 Feed Registry is the sole authority for Supra DORA pair indexes.
    const pairIndex = await getSupraPairIndexAsync(upperSymbol);

    if (pairIndex === undefined || pairIndex === null) {
      logger.warn(`Symbol '${upperSymbol}' is not supported by Supra`);
      return null;
    }
    const cacheKey = feedCacheKey({
      provider: 'supra',
      networkId: 'supra-dora',
      nativeFeedId: pairIndex,
      valueType: 'onchain-data',
      params: [chain ?? 'default'],
    });
    const cached = this.cache.get<SupraTokenOnChainData>(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      const supraDataService = getSupraDataService();
      const latestData = await supraDataService.fetchLatestPrice(upperSymbol);

      if (!latestData || isNaN(latestData.price)) {
        return null;
      }

      const now = Date.now();
      const dataAge = latestData.timestamp ? Math.round((now - latestData.timestamp) / 1000) : null;

      const onChainData: SupraTokenOnChainData = {
        symbol: upperSymbol,
        price: latestData.price,
        decimals: latestData.decimals ?? 8,
        pairIndex: latestData.pairIndex,
        pairName: `${upperSymbol}/USDT`,
        supportedChainsCount: this.supportedChains.length,
        updateIntervalMinutes: this.defaultUpdateIntervalMinutes,
        dataAge,
        lastUpdated: latestData.timestamp,
        source: 'DORA V2',
        high24h: latestData.high24h,
        low24h: latestData.low24h,
        change24h: latestData.change24h ?? 0,
        change24hPercent: latestData.change24hPercent ?? latestData.change24h ?? 0,
      };

      if (hasCacheableSourceTime(latestData.timestamp)) {
        this.cache.set(cacheKey, onChainData, 60000);
      }
      return onChainData;
    } catch (error) {
      logger.error(`Failed to get on-chain data for ${upperSymbol}`, normalizeError(error));
      return null;
    }
  }

  async getHistoricalPrices(
    symbol: string,
    chain?: Blockchain,
    period: number = 24,
    options?: { signal?: AbortSignal }
  ): Promise<PriceData[]> {
    const upperSymbol = symbol.toUpperCase();

    if (!this.isSymbolSupported(upperSymbol, chain)) {
      return [];
    }

    const pairName = `${upperSymbol}_USDT`.toLowerCase();
    const endTime = Date.now();
    const startTime = endTime - period * 3600 * 1000;
    const interval = 3600;

    try {
      const supraDataService = getSupraDataService();
      const data = await supraDataService.fetchHistoricalPrices(
        pairName,
        startTime,
        endTime,
        interval,
        options?.signal
      );

      if (!Array.isArray(data) || data.length === 0) {
        return [];
      }

      const latestClose = data[data.length - 1]?.close;
      if (latestClose === undefined || isNaN(latestClose)) {
        return [];
      }

      const targetChain = chain || Blockchain.ETHEREUM;

      return data.map((item) => {
        const change24h = roundTo(latestClose - item.close, 4);
        const change24hPercent = Number(
          (((latestClose - item.close) / item.close) * 100).toFixed(2)
        );
        return {
          provider: OracleProvider.SUPRA,
          symbol: upperSymbol,
          price: item.close,
          timestamp: item.timestamp,
          decimals: 8,
          confidence: 0.95,
          chain: targetChain,
          source: 'supra-dora',
          change24h,
          change24hPercent,
        };
      });
    } catch (error) {
      logger.error(`Failed to get historical prices for ${upperSymbol}`, normalizeError(error));
      return [];
    }
  }

  isSymbolSupported(symbol: string, chain?: Blockchain): boolean {
    const upperSymbol = symbol.toUpperCase();
    if (isSymbolActiveInCacheSync('supra', upperSymbol)) {
      return chain === undefined || this.supportedChains.includes(chain);
    }
    const isSymbolInList = supraSymbols.includes(upperSymbol as (typeof supraSymbols)[number]);
    if (!isSymbolInList) {
      return false;
    }
    if (chain !== undefined) {
      const chainKey = chain.toLowerCase();
      const chainSymbols = SUPRA_AVAILABLE_PAIRS[chainKey];
      return chainSymbols ? chainSymbols.includes(upperSymbol) : false;
    }
    return true;
  }

  clearCache(): void {
    this.cache.stopCleanupInterval();
    this.cache.clear();
    this.cache.startCleanupInterval();
  }

  override destroy(): void {
    this.cache.destroy();
  }
}
