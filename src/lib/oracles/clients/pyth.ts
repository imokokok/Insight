import { BaseOracleClient } from '@/lib/oracles/base';
import {
  PYTH_HYPEREVM_CHAIN_ID,
  PYTH_HYPEREVM_CORE_ADDRESS,
  PYTH_HYPEREVM_SPONSORED_FEEDS,
  resolvePythHyperEvmFeed,
} from '@/lib/oracles/constants/pythHyperEvm';
import {
  PYTH_SOLANA_SPONSORED_FEEDS,
  resolvePythSolanaFeed,
} from '@/lib/oracles/constants/pythSolana';
import { pythHyperEvmOnChainService } from '@/lib/oracles/services/pythHyperEvmOnChainService';
import { pythSolanaOnChainService } from '@/lib/oracles/services/pythSolanaOnChainService';
import { withOracleRetry, ORACLE_RETRY_PRESETS } from '@/lib/oracles/utils/retry';
import {
  type SnapshotBatchPriceRequest,
  type SnapshotBatchPriceResult,
} from '@/lib/oracles/utils/snapshotBatch';
import { buildEvmVerification } from '@/lib/oracles/utils/verificationUtils';
import { roundTo } from '@/lib/utils/format';
import { Blockchain, OracleProvider, type PriceData } from '@/types/oracle';
import { FailureMode, buildSignalVector } from '@/types/oracle/signals';

const PYTH_RELIABILITY = 0.93;

function confidenceScore(confidenceRatio: number): number {
  // Pyth's `conf` is an absolute interval, not a probability. This is an
  // explicitly calculated quality signal that falls as the interval widens.
  return roundTo(Math.max(0, Math.min(1, 1 - confidenceRatio * 20)), 4);
}

function solanaVerification(
  reading: Awaited<ReturnType<typeof pythSolanaOnChainService.getPrice>>
) {
  return {
    type: 'on-chain' as const,
    // This is the concrete, derived price-feed account, not a generic HTTP source.
    contractAddress: reading.accountAddress,
    chainId: 0,
    explorerUrl: `https://solscan.io/account/${reading.accountAddress}`,
    method: 'getMultipleAccounts(base64)+PriceUpdateV2+PDA/owner/feed/freshness gates',
    blockNumber: reading.observationSlot,
    feedHash: reading.feedId,
    rawValue: reading.price.toString(),
    sourceTimestamp: reading.publishTime,
    valueExponent: reading.exponent,
    rawConfidence: reading.conf,
    assetId: reading.accountDataHash,
  };
}

/** Native Pyth Core reader for the reviewed Solana sponsored registry. */
export class PythClient extends BaseOracleClient {
  name = OracleProvider.PYTH;
  supportedChains = [Blockchain.SOLANA];
  protected defaultChain = Blockchain.SOLANA;
  protected supportedSymbolsList = PYTH_SOLANA_SPONSORED_FEEDS.map((feed) => feed.alias);

  async getPrice(
    symbol: string,
    chain?: Blockchain,
    options?: { signal?: AbortSignal; freshObservation?: boolean }
  ): Promise<PriceData> {
    this.validateGetPriceParams(symbol, options);
    const targetChain = chain ?? this.defaultChain;
    if (targetChain === Blockchain.SOLANA)
      return this.getSolanaPrice(symbol, options?.signal, options?.freshObservation);
    throw this.createUnsupportedSymbolError(symbol, targetChain);
  }

  isSymbolSupported(symbol: string, chain?: Blockchain): boolean {
    if (chain === Blockchain.SOLANA) return resolvePythSolanaFeed(symbol) !== null;
    return resolvePythSolanaFeed(symbol) !== null;
  }

  getSupportedChainsForSymbol(symbol: string): Blockchain[] {
    return resolvePythSolanaFeed(symbol) ? [Blockchain.SOLANA] : [];
  }

  /**
   * Collector-only batch path for the reviewed Solana registry.
   * Successful batch observations retain every normal decoder and validation
   * gate; only missing or rejected entries retry through the single-feed path.
   */
  async getSnapshotPricesBatch(
    requests: readonly SnapshotBatchPriceRequest[],
    signal?: AbortSignal
  ): Promise<SnapshotBatchPriceResult[]> {
    if (requests.length === 0) return [];
    const failures = new Map<string, Error>();
    const solana = new Map<string, (typeof PYTH_SOLANA_SPONSORED_FEEDS)[number]>();

    for (const request of requests) {
      if (request.chain === Blockchain.SOLANA) {
        const feed = resolvePythSolanaFeed(request.symbol);
        if (feed) solana.set(request.id, feed);
        else
          failures.set(request.id, new Error(`No reviewed Pyth Solana feed for ${request.symbol}`));
      } else {
        failures.set(
          request.id,
          new Error(`Pyth snapshot batch does not support ${request.chain}`)
        );
      }
    }

    const solanaReadings = new Map<
      string,
      Awaited<ReturnType<typeof pythSolanaOnChainService.getPrice>>
    >();
    if (solana.size > 0) {
      try {
        const feeds = [...solana.values()];
        for (let offset = 0; offset < feeds.length; offset += 100) {
          const readings = await withOracleRetry(
            () => pythSolanaOnChainService.getPrices(feeds.slice(offset, offset + 100), signal),
            'pyth-solana:snapshot-batch',
            ORACLE_RETRY_PRESETS.standard,
            signal
          );
          for (const reading of readings) solanaReadings.set(reading.feedId.slice(2), reading);
        }
      } catch {
        // A fallback per request preserves current availability semantics.
      }
    }

    return Promise.all(
      requests.map(async (request): Promise<SnapshotBatchPriceResult> => {
        const initialFailure = failures.get(request.id);
        if (initialFailure) return { id: request.id, price: null, error: initialFailure };
        try {
          if (request.chain === Blockchain.SOLANA) {
            const feed = solana.get(request.id)!;
            const reading = solanaReadings.get(feed.id);
            return {
              id: request.id,
              price: reading
                ? this.toSolanaPriceData(reading)
                : await this.getSolanaPrice(request.symbol, signal),
              error: null,
            };
          }
          throw new Error(`Pyth snapshot batch does not support ${request.chain}`);
        } catch (error) {
          return {
            id: request.id,
            price: null,
            error: error instanceof Error ? error : new Error(String(error)),
          };
        }
      })
    );
  }

  private async getSolanaPrice(
    symbol: string,
    signal?: AbortSignal,
    freshObservation = false
  ): Promise<PriceData> {
    const feed = resolvePythSolanaFeed(symbol);
    if (!feed) throw this.createUnsupportedSymbolError(symbol, Blockchain.SOLANA);
    try {
      const reading = await withOracleRetry(
        () => pythSolanaOnChainService.getPrice(feed, signal, freshObservation),
        'pyth-solana:getPrice',
        ORACLE_RETRY_PRESETS.standard,
        signal
      );
      return this.toSolanaPriceData(reading);
    } catch (error) {
      this.handleGetPriceError(error, 'Pyth Core on Solana', 'PYTH_PRICE_ERROR');
    }
  }

  private toSolanaPriceData(
    reading: Awaited<ReturnType<typeof pythSolanaOnChainService.getPrice>>
  ): PriceData {
    const ageSeconds = Math.max(0, Math.floor(Date.now() / 1000) - reading.publishTime);
    const data: PriceData = {
      provider: this.name,
      chain: Blockchain.SOLANA,
      symbol: reading.symbol,
      price: reading.price,
      timestamp: reading.timestamp,
      decimals: Math.max(0, -reading.exponent),
      confidence: confidenceScore(reading.confidenceRatio),
      confidenceSource: 'calculated',
      confidenceInterval: {
        bid: reading.price - reading.conf,
        ask: reading.price + reading.conf,
        widthPercentage: reading.confidenceRatio * 200,
      },
      source: `Pyth Core Solana:${reading.symbol}`,
      priceId: reading.feedId,
      feedId: reading.feedId,
      exponent: reading.exponent,
      conf: reading.conf,
      publishTime: reading.publishTime,
      dataAge: ageSeconds,
      dataSource: 'real',
      ingestionTimestamp: Date.now(),
      failureMode: FailureMode.NONE,
      signalVector: buildSignalVector({
        dataAgeSeconds: ageSeconds,
        isOnChain: true,
        hasVerification: true,
        providerUptime: PYTH_RELIABILITY * 100,
        hasConfidence: true,
        hasTimestamp: true,
        hasDecimals: true,
        hasSource: true,
        verificationMethod: 'getMultipleAccounts+PDA/owner/feed/freshness gates',
      }),
      verification: solanaVerification(reading),
    };
    return this.validatePriceData(data, 'pyth-solana:getPrice');
  }
}

/** Production Pyth client for Solana and HyperEVM. */
export class PythMultiChainClient extends PythClient {
  supportedChains = [Blockchain.SOLANA, Blockchain.HYPEREVM];
  protected supportedSymbolsList = [
    ...new Set([
      ...PYTH_SOLANA_SPONSORED_FEEDS.map((feed) => feed.alias),
      ...PYTH_HYPEREVM_SPONSORED_FEEDS.map((feed) => feed.alias),
    ]),
  ];

  async getPrice(
    symbol: string,
    chain?: Blockchain,
    options?: { signal?: AbortSignal; freshObservation?: boolean }
  ): Promise<PriceData> {
    if (chain !== Blockchain.HYPEREVM) return super.getPrice(symbol, chain, options);
    this.validateGetPriceParams(symbol, options);
    const feed = resolvePythHyperEvmFeed(symbol);
    if (!feed) throw this.createUnsupportedSymbolError(symbol, chain);
    try {
      const reading = await withOracleRetry(
        () => pythHyperEvmOnChainService.getPrice(feed, options?.signal, options?.freshObservation),
        'pyth-hyperevm:getPrice',
        ORACLE_RETRY_PRESETS.standard,
        options?.signal
      );
      const dataAge = Math.max(0, Math.floor(Date.now() / 1000) - reading.publishTime);
      const data: PriceData = {
        provider: this.name,
        chain: Blockchain.HYPEREVM,
        symbol: feed.alias,
        price: reading.price,
        timestamp: reading.timestamp,
        decimals: Math.max(0, -reading.exponent),
        confidence: confidenceScore(reading.confidenceRatio),
        confidenceSource: 'calculated',
        confidenceInterval: {
          bid: reading.price - reading.confidence,
          ask: reading.price + reading.confidence,
          widthPercentage: reading.confidenceRatio * 200,
        },
        source: `Pyth Core HyperEVM:${feed.alias}`,
        priceId: reading.feedId,
        feedId: reading.feedId,
        exponent: reading.exponent,
        conf: reading.confidence,
        publishTime: reading.publishTime,
        dataAge,
        dataSource: 'real',
        ingestionTimestamp: Date.now(),
        failureMode: FailureMode.NONE,
        // HyperEVM sponsored feeds remain shadow observations until a
        // feed-specific provider-overlap review promotes them.
        countsTowardOracleQuorum: false,
        signalVector: buildSignalVector({
          dataAgeSeconds: dataAge,
          isOnChain: true,
          hasVerification: true,
          providerUptime: PYTH_RELIABILITY * 100,
          hasConfidence: true,
          hasTimestamp: true,
          hasDecimals: true,
          hasSource: true,
          verificationMethod: 'getPriceUnsafe+freshness-and-confidence-gates',
        }),
        verification: {
          ...buildEvmVerification(
            PYTH_HYPEREVM_CORE_ADDRESS,
            PYTH_HYPEREVM_CHAIN_ID,
            'getPriceUnsafe(bytes32)+freshness-and-confidence-gates'
          ),
          feedHash: reading.feedId,
          rawValue: reading.rawPrice,
          sourceTimestamp: reading.publishTime,
          valueExponent: reading.exponent,
          rawConfidenceRaw: reading.rawConfidence,
          maxStalenessSeconds: reading.maxAgeSeconds,
          priceDeviationPercent: feed.priceDeviationPercent,
          quoteType: feed.quoteType,
        },
      };
      return this.validatePriceData(data, 'pyth-hyperevm:getPrice');
    } catch (error) {
      this.handleGetPriceError(error, 'Pyth Core on HyperEVM', 'PYTH_PRICE_ERROR');
    }
  }

  override isSymbolSupported(symbol: string, chain?: Blockchain): boolean {
    if (chain === Blockchain.HYPEREVM) return resolvePythHyperEvmFeed(symbol) !== null;
    return super.isSymbolSupported(symbol, chain);
  }

  override getSupportedChainsForSymbol(symbol: string): Blockchain[] {
    return [
      ...(resolvePythSolanaFeed(symbol) ? [Blockchain.SOLANA] : []),
      ...(resolvePythHyperEvmFeed(symbol) ? [Blockchain.HYPEREVM] : []),
    ];
  }

  async getSnapshotPricesBatch(
    requests: readonly SnapshotBatchPriceRequest[],
    signal?: AbortSignal
  ): Promise<SnapshotBatchPriceResult[]> {
    const standardRequests = requests.filter((request) => request.chain !== Blockchain.HYPEREVM);
    const hyperRequests = requests.filter((request) => request.chain === Blockchain.HYPEREVM);
    const results = new Map(
      (await super.getSnapshotPricesBatch(standardRequests, signal)).map((result) => [
        result.id,
        result,
      ])
    );
    const feedsByRequest = new Map(
      hyperRequests.map((request) => [request.id, resolvePythHyperEvmFeed(request.symbol)])
    );
    const feeds = [
      ...new Map(
        [...feedsByRequest.values()]
          .filter((feed): feed is NonNullable<typeof feed> => feed !== null)
          .map((feed) => [feed.alias, feed])
      ).values(),
    ];
    const readings = await pythHyperEvmOnChainService.getPrices(feeds, signal);
    const readingsByAlias = new Map(readings.map((reading) => [reading.alias, reading]));

    await Promise.all(
      hyperRequests.map(async (request) => {
        const feed = feedsByRequest.get(request.id);
        if (!feed) {
          results.set(request.id, {
            id: request.id,
            price: null,
            error: new Error(`No reviewed Pyth HyperEVM feed for ${request.symbol}`),
          });
          return;
        }
        try {
          // The batch read primes the freshness-bounded cache. The common
          // converter still validates and emits the same evidence fields.
          const reading = readingsByAlias.get(feed.alias);
          const price = reading
            ? await this.getPrice(feed.alias, Blockchain.HYPEREVM, { signal })
            : await this.getPrice(request.symbol, Blockchain.HYPEREVM, { signal });
          results.set(request.id, { id: request.id, price, error: null });
        } catch (error) {
          results.set(request.id, {
            id: request.id,
            price: null,
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      })
    );

    return requests.map(
      (request) =>
        results.get(request.id) ?? {
          id: request.id,
          price: null,
          error: new Error('Pyth batch request was not resolved'),
        }
    );
  }
}
