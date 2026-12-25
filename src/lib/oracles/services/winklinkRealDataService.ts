import { isJsonRecord } from '@/lib/api/client/responseValidation';
import { TRON_CONFIG } from '@/lib/config/serverEnv';
import { resolveOracleAgeSeconds } from '@/lib/oracles/oracleAge';
import { stringToPrice } from '@/lib/oracles/utils/oracleDataUtils';
import { buildTronVerification } from '@/lib/oracles/utils/verificationUtils';
import { createLogger, normalizeError } from '@/lib/utils/logger';
import {
  OracleProvider,
  Blockchain,
  type WINkLinkTokenOnChainData,
  type PriceData,
} from '@/types/oracle';
import { FailureMode, buildSignalVector } from '@/types/oracle/signals';

import { OracleCache, createSingleton } from '../base';
import {
  getActiveFeedsMapWithVersion,
  resolveRegisteredFeedByBaseSymbol,
} from '../utils/dynamicFeedResolver';
import { feedCacheKey, hasCacheableSourceTime } from '../utils/feedCacheKey';
import { withOracleRetry } from '../utils/retry';

const logger = createLogger('WINkLinkRealDataService');

function decodeHex(hex: string): string {
  try {
    const cleanHex = hex.startsWith('0x') ? hex.slice(2) : hex;
    const bytes = new Uint8Array(cleanHex.length / 2);
    for (let i = 0; i < cleanHex.length; i += 2) {
      bytes[i / 2] = parseInt(cleanHex.slice(i, i + 2), 16);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return hex;
  }
}

const TRON_RPC_ENDPOINTS = [TRON_CONFIG.rpcUrl, 'https://api.trongrid.io'].filter(
  (url, index, self) => url && self.indexOf(url) === index
);

const TRONGRID_API_KEY = TRON_CONFIG.apiKey;

/**
 * Resolve WINkLink feed address from the D1 Feed Registry.
 * No hardcoded TRON aggregator address may substitute for a Registry row.
 */
async function getWinklinkFeedAddressAsync(symbol: string): Promise<string | null> {
  // D1 Feed Registry is the sole authority for TRON aggregator addresses.
  const feed = await resolveRegisteredFeedByBaseSymbol('winklink', symbol, 0);
  return feed?.address || null;
}

export type { WINkLinkTokenOnChainData };

class WINkLinkRealDataService {
  private cache = new OracleCache();
  private readonly defaultCacheTTL = 5 * 60 * 1000;

  constructor() {
    logger.info('WINkLinkRealDataService initialized', { rpcUrl: TRON_RPC_ENDPOINTS[0] });
  }

  destroy(): void {
    this.cache.destroy();
    logger.info('WINkLinkRealDataService destroyed');
  }

  private parseHexToBigInt(hex: string | null | undefined): bigint | null {
    if (!hex || typeof hex !== 'string') return null;

    const cleanHex = hex.startsWith('0x') ? hex.slice(2) : hex;
    if (!/^[0-9a-fA-F]*$/.test(cleanHex)) {
      logger.warn('Invalid hex string', { hex });
      return null;
    }

    try {
      return BigInt('0x' + cleanHex);
    } catch {
      return null;
    }
  }

  async getPriceFromContract(
    symbol: string,
    chain?: string,
    signal?: AbortSignal,
    contractAddressOverride?: string
  ): Promise<PriceData | null> {
    if (signal?.aborted) {
      return null;
    }

    try {
      const contractAddress =
        contractAddressOverride || (await getWinklinkFeedAddressAsync(symbol));

      if (!contractAddress) {
        logger.warn('No registered WINkLink price feed found for symbol', { symbol });
        return null;
      }

      // Cache key must pin the exact registered contract identity: a Registry
      // feed rotation must never reuse a price from the previous contract.
      const cacheKey = feedCacheKey({
        provider: 'winklink',
        networkId: chain ?? 'tron',
        nativeFeedId: contractAddress,
        valueType: 'price',
        params: [symbol.toUpperCase()],
      });
      const cached = this.cache.get<PriceData>(cacheKey);
      if (cached) {
        return cached;
      }

      logger.info('Fetching price from WINkLink contract', { symbol, contractAddress });

      const [decimalsResult, answerResult, timestampResult] = await Promise.allSettled([
        this.callContractMethodWithRetry(contractAddress, 'decimals', 3, signal),
        this.callContractMethodWithRetry(contractAddress, 'latestAnswer', 3, signal),
        this.callContractMethodWithRetry(contractAddress, 'latestTimestamp', 3, signal),
      ]);

      const decimals = decimalsResult.status === 'fulfilled' ? decimalsResult.value : null;
      const latestAnswer = answerResult.status === 'fulfilled' ? answerResult.value : null;
      const latestTimestamp = timestampResult.status === 'fulfilled' ? timestampResult.value : null;

      logger.info('Raw contract data', { symbol, latestAnswer, decimals, latestTimestamp });

      if (!latestAnswer || !decimals) {
        logger.warn('Invalid price data from WINkLink contract', {
          symbol,
          latestAnswer,
          decimals,
        });
        return null;
      }

      const decimalPlaces = this.parseHexToBigInt(decimals);
      const priceRaw = this.parseHexToBigInt(latestAnswer);
      const timestampRaw = this.parseHexToBigInt(latestTimestamp);

      if (!decimalPlaces || !priceRaw) {
        logger.warn('Failed to parse price data', { symbol, decimals, latestAnswer });
        return null;
      }

      const decPlaces = Number(decimalPlaces);
      const rawStr = priceRaw.toString();
      const priceValue = stringToPrice(rawStr, decPlaces);

      // Unknown source time stays unknown: Date.now() is only an ingestion
      // fallback for the response envelope, never a source update timestamp.
      const timestamp = timestampRaw ? Number(timestampRaw) * 1000 : Date.now();
      const timestampIsEstimated = !timestampRaw;
      const dataAge = timestampIsEstimated
        ? Number.MAX_SAFE_INTEGER
        : Math.max(0, Math.floor((Date.now() - timestamp) / 1000));

      logger.info('Parsed price data', {
        symbol,
        priceValue,
        decimalPlaces: Number(decimalPlaces),
        timestamp,
        timestampIsEstimated,
      });

      if (priceValue <= 0) {
        logger.warn('Invalid price value from WINkLink contract', {
          symbol,
          priceValue,
          decimalPlaces: decPlaces,
        });
        return null;
      }

      const confidence = timestampIsEstimated ? 0.45 : 0.98;

      const priceData: PriceData = {
        provider: OracleProvider.WINKLINK,
        symbol: symbol.toUpperCase(),
        price: priceValue,
        timestamp: timestamp || Date.now(),
        decimals: Number(decimalPlaces),
        confidence,
        confidenceSource: timestampIsEstimated ? 'estimated' : undefined,
        change24h: 0,
        change24hPercent: 0,
        chain: Blockchain.TRON,
        source: `WINkLink:${contractAddress}`,
        ingestionTimestamp: Date.now(),
        dataAge,
        countsTowardOracleQuorum: !timestampIsEstimated,
        metadataFallback: timestampIsEstimated || undefined,
        failureMode: timestampIsEstimated ? FailureMode.FALLBACK_METADATA : FailureMode.NONE,
        signalVector: buildSignalVector({
          dataAgeSeconds: dataAge,
          isOnChain: true,
          hasVerification: true,
          providerUptime: 95,
          hasConfidence: true,
          hasTimestamp: !timestampIsEstimated,
          hasDecimals: true,
          hasSource: true,
          verificationMethod: 'latestAnswer',
        }),
        verification: buildTronVerification(contractAddress, 'latestAnswer'),
      };

      // A price without a trusted source timestamp must not be reused from
      // cache: TTL starts at ingestion, so reuse would extend an unknown age.
      if (!timestampIsEstimated) {
        this.setCache(cacheKey, priceData, 30000);
      }
      logger.info('Successfully fetched price from WINkLink', { symbol, price: priceValue });
      return priceData;
    } catch (error) {
      logger.error('Failed to get price from WINkLink contract', normalizeError(error), { symbol });
      return null;
    }
  }

  async getHistoricalPrices(
    _symbol: string,
    _periodHours: number = 24
  ): Promise<Array<{ price: number; timestamp: number }>> {
    return [];
  }

  private async fetchWithTimeout(
    url: string,
    options: RequestInit & { signal?: AbortSignal },
    timeoutMs: number = 15000
  ): Promise<Response> {
    const externalSignal = options.signal;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    const onAbort = externalSignal ? () => controller.abort() : null;
    if (onAbort && externalSignal) {
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const { signal: _externalSignal, ...fetchOptions } = options;
      return await fetch(url, {
        ...fetchOptions,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
      if (onAbort && externalSignal) {
        externalSignal.removeEventListener('abort', onAbort);
      }
    }
  }

  private async callContractMethodWithRetry(
    contractAddress: string,
    method: string,
    maxRetries: number = 3,
    signal?: AbortSignal
  ): Promise<string | null> {
    try {
      return await withOracleRetry(
        async () => {
          if (signal?.aborted) {
            throw new Error(`Request aborted for method ${method}`);
          }
          const result = await this.callContractMethod(contractAddress, method, signal);
          if (result === null) {
            throw new Error(`Contract method ${method} returned null`);
          }
          return result;
        },
        `callContractMethod:${method}`,
        {
          maxAttempts: maxRetries,
          baseDelay: 1000,
          maxDelay: 10000,
          backoffMultiplier: 2,
          timeout: 15000,
        },
        signal
      );
    } catch {
      return null;
    }
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (TRONGRID_API_KEY) {
      headers['TRON-PRO-API-KEY'] = TRONGRID_API_KEY;
    }

    return headers;
  }

  private async callContractMethod(
    contractAddress: string,
    method: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    let lastError: Error | null = null;

    for (const rpcUrl of TRON_RPC_ENDPOINTS) {
      if (signal?.aborted) {
        return null;
      }

      try {
        const functionSelector = this.getFunctionSelector(method);

        if (!functionSelector) {
          logger.warn(`Unknown method: ${method}`);
          return null;
        }

        const url = `${rpcUrl}/wallet/triggerconstantcontract`;
        const body = {
          owner_address: 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
          contract_address: contractAddress,
          function_selector: functionSelector,
          parameter: '',
          visible: true,
        };

        logger.debug(`Calling TRON contract`, { url, contractAddress, method, functionSelector });

        const response = await this.fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: this.getHeaders(),
            body: JSON.stringify(body),
            signal,
          },
          7000
        );

        if (!response.ok) {
          const errorText = await response.text().catch(() => 'Unknown error');
          lastError = new Error(`HTTP ${response.status}: ${response.statusText} - ${errorText}`);
          logger.warn(`TRON RPC ${rpcUrl} failed`, { method, status: response.status });
          continue;
        }

        const payload: unknown = await response.json();
        if (!isJsonRecord(payload)) {
          lastError = new Error(`TRON RPC ${rpcUrl} returned an invalid JSON response`);
          continue;
        }
        const data = payload;
        logger.debug(`TRON contract response`, { method, data });

        const result = isJsonRecord(data.result) ? data.result : null;
        const constantResult = Array.isArray(data.constant_result) ? data.constant_result : [];
        if (result?.result === true) {
          const hexValue = constantResult[0];
          if (typeof hexValue === 'string' && hexValue !== '0x') {
            return hexValue;
          }
        }

        if (typeof result?.message === 'string') {
          const errorMessage = decodeHex(result.message);
          logger.warn(`TRON contract call failed`, { method, error: errorMessage, rpcUrl });
        }

        lastError = new Error(`Contract call returned no result for ${method}`);
      } catch (error) {
        lastError = normalizeError(error);

        if (signal?.aborted) {
          return null;
        }

        logger.warn(`TRON RPC ${rpcUrl} failed for method ${method}`, {
          error: lastError.message,
        });
      }
    }

    if (lastError) {
      logger.error(`All TRON RPC endpoints failed for method ${method}`, lastError, {
        contractAddress,
      });
    }
    return null;
  }

  private getFunctionSelector(method: string): string {
    const selectors: Record<string, string> = {
      latestAnswer: 'latestAnswer()',
      latestTimestamp: 'latestTimestamp()',
      latestRound: 'latestRound()',
      decimals: 'decimals()',
      description: 'description()',
    };
    return selectors[method] || `${method}()`;
  }

  async getTokenOnChainData(symbol: string): Promise<WINkLinkTokenOnChainData | null> {
    // Pin the exact Registry aggregator address in the cache key: a feed
    // rotation must never reuse an observation from the old contract.
    const feedContractAddress = await getWinklinkFeedAddressAsync(symbol);
    if (!feedContractAddress) return null;
    const cacheKey = feedCacheKey({
      provider: 'winklink',
      networkId: 'tron',
      nativeFeedId: feedContractAddress,
      valueType: 'onchain-data',
      params: [symbol.toUpperCase()],
    });
    const cached = this.cache.get<WINkLinkTokenOnChainData>(cacheKey);
    if (cached) {
      return cached;
    }

    try {
      const startTime = Date.now();
      const priceData = await this.getPriceFromContract(
        symbol,
        undefined,
        undefined,
        feedContractAddress
      );
      const responseTime = Date.now() - startTime;

      if (!priceData) {
        logger.warn('No price data available for token', { symbol });
        return null;
      }

      const priceAge = resolveOracleAgeSeconds(priceData);

      let nodeUptime: number;
      if (priceAge === null) {
        nodeUptime = 99.0;
      } else if (priceAge <= 60) {
        nodeUptime = 99.9;
      } else if (priceAge <= 120) {
        nodeUptime = 99.5;
      } else if (priceAge <= 300) {
        nodeUptime = 99.0;
      } else {
        nodeUptime = 98.0;
      }

      const registry = await getActiveFeedsMapWithVersion('winklink');
      const onChainData: WINkLinkTokenOnChainData = {
        symbol: symbol.toUpperCase(),
        price: priceData.price,
        feedContractAddress,
        decimals: priceData.decimals || null,
        dataFeedsCount: registry.feeds.size,
        activeNodes: null,
        nodeUptime,
        avgResponseTime: responseTime,
        lastUpdated: priceData.timestamp,
        priceUpdateTime: priceData.metadataFallback ? null : priceAge,
        dataSource: priceData.source || 'WINkLink',
      };

      // Unknown source time must not be reused from cache (architecture §13).
      if (
        !priceData.metadataFallback &&
        priceAge !== null &&
        hasCacheableSourceTime(priceData.timestamp)
      ) {
        this.setCache(cacheKey, onChainData, 60000);
      }
      logger.info('Successfully fetched WINkLink token on-chain data', {
        symbol,
        price: onChainData.price,
        feedContractAddress: onChainData.feedContractAddress,
        responseTime,
        priceAge,
        nodeUptime,
      });

      return onChainData;
    } catch (error) {
      logger.error('Failed to get WINkLink token on-chain data', normalizeError(error), { symbol });
      return null;
    }
  }

  private setCache<T>(key: string, data: T, ttl?: number): void {
    this.cache.set(key, data, ttl || this.defaultCacheTTL);
  }

  clearCache(): void {
    this.cache.clear();
    logger.info('Cache cleared');
  }
}

export const getWINkLinkRealDataService = createSingleton(() => new WINkLinkRealDataService());
