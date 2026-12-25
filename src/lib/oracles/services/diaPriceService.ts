import { createLogger, normalizeError } from '@/lib/utils/logger';
import { OracleProvider, type Blockchain, type PriceData } from '@/types/oracle';

import { OracleCache, ORACLE_CACHE_TTL } from '../base';
import { getDIAAssetConfigAsync } from '../constants/diaConstants';
import { DIA_API_BASE_URL, fetchWithTimeout } from '../diaUtils';
import { feedCacheKey, hasCacheableSourceTime } from '../utils/feedCacheKey';
import { ORACLE_RETRY_PRESETS, withOracleRetry } from '../utils/retry';

import type { DIAAssetQuotation } from '../diaTypes';

const logger = createLogger('DIAPriceService');

const REQUEST_TIMEOUT = 15000;

export class DIAPriceService {
  constructor(private cache: OracleCache) {}

  async getAssetPrice(
    symbol: string,
    chain?: Blockchain,
    signal?: AbortSignal
  ): Promise<PriceData | null> {
    if (signal?.aborted) {
      logger.debug('Request aborted before fetch', { symbol });
      return null;
    }

    const upperSymbol = symbol.toUpperCase();

    try {
      logger.info('Fetching price from DIA official API', { symbol, chain });

      const assetConfig = await getDIAAssetConfigAsync(upperSymbol);

      if (!assetConfig) {
        // DIA's symbol-only quotation endpoint returns the highest-volume
        // match for a ticker, which cannot be tied to a registered feed
        // identity. Fail closed when the Registry has no exact entry.
        logger.warn('No registered DIA asset identity for symbol', { symbol });
        return null;
      }
      // Cache key pins the Registry-approved native asset identity, not just
      // the ticker; a Registry rotation must never reuse the previous price.
      const nativeFeedId = `${assetConfig.blockchain}:${assetConfig.address}`;
      const cacheKey = feedCacheKey({
        provider: 'dia',
        networkId: assetConfig.blockchain,
        nativeFeedId,
        valueType: 'price',
        params: [chain ?? 'default'],
      });
      const cached = this.cache.get<PriceData>(cacheKey);
      if (cached) {
        logger.debug('Returning cached price', { symbol, chain });
        return cached;
      }
      const url = `${DIA_API_BASE_URL}/assetQuotation/${assetConfig.blockchain}/${assetConfig.address}`;

      // DIA's public API (api.diadata.org) is flaky and occasionally returns
      // 5xx / times out for a few seconds. Without a retry, a single transient
      // blip fails every DIA feed in that 15-min snapshot run (each feed fails
      // once in the daily report). Wrap the fetch in the same retry preset used
      // by winklink/reflector so transient timeouts and 429/5xx are retried.
      // 404 still resolves to null (not retried — symbol genuinely unsupported).
      const quotation = await withOracleRetry<DIAAssetQuotation | null>(
        () =>
          fetchWithTimeout<DIAAssetQuotation | null>(url, {
            timeout: REQUEST_TIMEOUT,
            signal,
          }),
        `dia:quotation:${upperSymbol}`,
        ORACLE_RETRY_PRESETS.standard,
        signal
      );

      if (!quotation || !quotation.Price) {
        logger.warn('DIA API returned no data for symbol', { symbol });
        return null;
      }

      const change24h = quotation.Price - quotation.PriceYesterday;
      const change24hPercent =
        quotation.PriceYesterday > 0 ? (change24h / quotation.PriceYesterday) * 100 : 0;

      const timestamp = new Date(quotation.Time).getTime();
      const result: PriceData = {
        provider: OracleProvider.DIA,
        symbol: upperSymbol,
        price: quotation.Price,
        timestamp,
        decimals: 8,
        confidence: 0.95,
        change24h,
        change24hPercent,
        chain,
        source: 'dia-api',
        ingestionTimestamp: Date.now(),
        // Native identity proof checked by the shared read layer.
        feedId: nativeFeedId,
      };

      if (hasCacheableSourceTime(timestamp)) {
        this.cache.set(cacheKey, result, ORACLE_CACHE_TTL.PRICE);
      }
      logger.info('Successfully fetched price from DIA API', {
        symbol,
        price: result.price,
        source: 'dia-api',
      });
      return result;
    } catch (error) {
      logger.error('Failed to get price from DIA API', normalizeError(error), { symbol, chain });
      return null;
    }
  }

  async getHistoricalPrices(
    _symbol: string,
    _chain?: Blockchain,
    _periodHours: number = 24
  ): Promise<PriceData[]> {
    return [];
  }

  clearCache(): void {
    this.cache.clear();
  }
}

const diaPriceCache = new OracleCache();
export const diaPriceService = new DIAPriceService(diaPriceCache);
