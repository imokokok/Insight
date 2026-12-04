import {
  STORK_OTHER_EVM_CONTRACTS,
  STORK_OTHER_EVM_PUSHED_FEEDS,
  resolveStorkOtherEvmFeed,
} from '@/lib/oracles/constants/storkOtherEvm';
import { storkOtherEvmOnChainService } from '@/lib/oracles/services/storkOtherEvmOnChainService';
import { withOracleRetry, ORACLE_RETRY_PRESETS } from '@/lib/oracles/utils/retry';
import {
  type SnapshotBatchPriceRequest,
  type SnapshotBatchPriceResult,
} from '@/lib/oracles/utils/snapshotBatch';
import { buildEvmVerification } from '@/lib/oracles/utils/verificationUtils';
import { Blockchain, OracleProvider, type PriceData } from '@/types/oracle';
import { FailureMode, buildSignalVector } from '@/types/oracle/signals';

import { BaseOracleClient } from '../base';

const STORK_RELIABILITY = 0.9;

/** Reads reviewed Stork pushed feeds on BNB, Base and HyperEVM. */
export class StorkEvmClient extends BaseOracleClient {
  name = OracleProvider.STORK;
  protected defaultChain = Blockchain.BASE;
  override supportedChains = [Blockchain.BNB_CHAIN, Blockchain.BASE, Blockchain.HYPEREVM];
  protected override supportedSymbolsList = [
    ...STORK_OTHER_EVM_PUSHED_FEEDS.map((feed) => feed.alias),
  ];

  override async getPrice(
    symbol: string,
    chain?: Blockchain,
    options?: { signal?: AbortSignal }
  ): Promise<PriceData> {
    const targetChain = chain ?? this.defaultChain;
    this.validateGetPriceParams(symbol, options);
    const feed = resolveStorkOtherEvmFeed(symbol, targetChain);
    if (!feed) throw this.createUnsupportedSymbolError(symbol, targetChain);

    try {
      const reading = await withOracleRetry(
        () => storkOtherEvmOnChainService.getPrice(feed, options?.signal),
        'stork-evm:getPrice',
        ORACLE_RETRY_PRESETS.standard,
        options?.signal
      );
      const contract = STORK_OTHER_EVM_CONTRACTS[targetChain];
      if (!contract) throw new Error(`Missing reviewed Stork contract for ${targetChain}`);
      const dataAge = Math.max(0, Math.floor(Date.now() / 1000) - reading.sourceTimestamp);
      const data: PriceData = {
        provider: this.name,
        chain: targetChain,
        symbol: feed.alias,
        price: reading.price,
        timestamp: reading.timestamp,
        decimals: 18,
        source: `Stork pushed feed on ${targetChain}:${feed.assetId}`,
        priceId: reading.encodedAssetId,
        feedId: reading.encodedAssetId,
        dataAge,
        dataSource: 'real',
        ingestionTimestamp: Date.now(),
        failureMode: FailureMode.NONE,
        countsTowardOracleQuorum: false,
        signalVector: buildSignalVector({
          dataAgeSeconds: dataAge,
          isOnChain: true,
          hasVerification: true,
          providerUptime: STORK_RELIABILITY * 100,
          hasConfidence: false,
          hasTimestamp: true,
          hasDecimals: true,
          hasSource: true,
          verificationMethod: 'getTemporalNumericValueV1(bytes32)+freshness-gate',
        }),
        verification: {
          ...buildEvmVerification(
            contract.address,
            contract.chainId,
            'getTemporalNumericValueV1(bytes32)+freshness-gate'
          ),
          feedHash: reading.encodedAssetId,
          rawValue: reading.quantizedValue.toString(),
          sourceTimestamp: reading.sourceTimestamp,
          sourceTimestampNs: reading.timestampNs.toString(),
          valueExponent: -18,
          assetId: feed.assetId,
          maxStalenessSeconds: feed.maxStalenessSeconds,
          priceDeviationPercent: feed.priceDeviationPercent,
          quoteType: 'reference-rate',
          quorumStatus: 'shadow-only-reference-rate',
        },
      };
      return this.validatePriceData(data, 'stork-evm:getPrice');
    } catch (error) {
      this.handleGetPriceError(error, 'Stork pushed EVM feed', 'STORK_PRICE_ERROR');
    }
  }

  async getSnapshotPricesBatch(
    requests: readonly SnapshotBatchPriceRequest[],
    signal?: AbortSignal
  ): Promise<SnapshotBatchPriceResult[]> {
    return Promise.all(
      requests.map(async (request): Promise<SnapshotBatchPriceResult> => {
        try {
          const price = await this.getPrice(request.symbol, request.chain, { signal });
          return { id: request.id, price, error: null };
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

  override isSymbolSupported(symbol: string, chain?: Blockchain): boolean {
    if (chain === undefined) {
      return STORK_OTHER_EVM_PUSHED_FEEDS.some(
        (feed) => feed.alias.toUpperCase() === symbol.trim().toUpperCase()
      );
    }
    return resolveStorkOtherEvmFeed(symbol, chain) !== null;
  }

  override getSupportedChainsForSymbol(symbol: string): Blockchain[] {
    const normalized = symbol.trim().toUpperCase();
    return [
      ...new Set(
        STORK_OTHER_EVM_PUSHED_FEEDS.filter((feed) => feed.alias.toUpperCase() === normalized).map(
          (feed) => feed.chain
        )
      ),
    ];
  }
}
