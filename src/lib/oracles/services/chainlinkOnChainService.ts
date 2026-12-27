import { decodeFunctionResult, encodeFunctionData as viemEncodeFunctionData } from 'viem';

import { createLogger } from '@/lib/utils/logger';
import { nowInSeconds } from '@/lib/utils/time';

import { OracleCache } from '../base';
import {
  getCatalogSupportedChainIds,
  getFeedHeartbeatFromCatalog,
} from '../constants/chainlinkCatalogLoader';
import {
  decodeAggregate3,
  encodeAggregate3,
  MULTICALL3_ADDRESS,
  type Multicall3Call,
} from '../utils/multicall3';
import { stringToPrice } from '../utils/oracleDataUtils';
import { RpcClientWithFallback, type RpcBlockTag } from '../utils/rpcClientWithFallback';
import {
  clearRpcMetadataCache,
  getRpcMetadata,
  rememberRpcMetadata,
} from '../utils/rpcMetadataCache';

import {
  CHAINLINK_AGGREGATOR_ABI,
  getChainlinkPriceFeedAsync,
  getChainlinkPriceFeed as getChainlinkPriceFeedSync,
  getChainlinkRPCConfig,
  getSupportedSymbols,
} from './chainlinkDataSources';

const logger = createLogger('ChainlinkOnChainService');

/**
 * Explicit "this chain does not support this asset" error. Returning null or an
 * empty array would let callers mistake missing coverage for a successful read.
 */
function feedNotFoundMessage(symbol: string, chainId: number): string {
  const chainName = getChainlinkRPCConfig(chainId)?.name ?? 'this chain';
  return `No Chainlink USD feed for ${symbol} on ${chainName} (chain ${chainId})`;
}

export interface ChainlinkPriceData {
  symbol: string;
  price: number;
  decimals: number;
  decimalsIsFallback: boolean;
  timestamp: number;
  roundId: bigint;
  answeredInRound: bigint;
  chainId: number;
  description?: string;
  version?: bigint;
  startedAt?: number;
  /** Present when the read was pinned to an explicit blockTag and verified against the block header. */
  blockNumber?: number;
}

/** Internal input for a single-chain, collector-only Multicall request. */
export interface ChainlinkSnapshotBatchRequest {
  id: string;
  symbol: string;
  chainId: number;
  feedAddressOverride?: `0x${string}`;
}

export interface ChainlinkSnapshotBatchResult {
  id: string;
  data: ChainlinkPriceData | null;
  error: Error | null;
}

function encodeAggregatorCall(
  functionName: 'latestRoundData' | 'decimals' | 'description' | 'version'
): `0x${string}` {
  return viemEncodeFunctionData({
    abi: CHAINLINK_AGGREGATOR_ABI,
    functionName,
  });
}

function decodeUint256(data: string): bigint {
  const cleanData = data.startsWith('0x') ? data.slice(2) : data;
  if (!cleanData || cleanData === '0x' || cleanData.length < 1) {
    return BigInt(0);
  }
  try {
    return BigInt('0x' + cleanData);
  } catch {
    logger.error('Failed to decode uint256', undefined, { data });
    return BigInt(0);
  }
}

const LATEST_ROUND_DATA_LENGTH = 320;

function decodeLatestRoundData(data: string): {
  roundId: bigint;
  answer: bigint;
  startedAt: bigint;
  updatedAt: bigint;
  answeredInRound: bigint;
} {
  const cleanData = data.startsWith('0x') ? data.slice(2) : data;

  if (!cleanData || cleanData.length < LATEST_ROUND_DATA_LENGTH) {
    logger.error('Invalid round data length', undefined, {
      actualLength: cleanData?.length || 0,
      expectedLength: LATEST_ROUND_DATA_LENGTH,
    });
    return {
      roundId: BigInt(0),
      answer: BigInt(0),
      startedAt: BigInt(0),
      updatedAt: BigInt(0),
      answeredInRound: BigInt(0),
    };
  }

  try {
    const roundId = BigInt('0x' + cleanData.slice(0, 64));
    const answer = BigInt('0x' + cleanData.slice(64, 128));
    const startedAt = BigInt('0x' + cleanData.slice(128, 192));
    const updatedAt = BigInt('0x' + cleanData.slice(192, 256));
    const answeredInRound = BigInt('0x' + cleanData.slice(256, 320));

    return {
      roundId,
      answer,
      startedAt,
      updatedAt,
      answeredInRound,
    };
  } catch (error) {
    logger.error('Failed to decode latest round data', error instanceof Error ? error : undefined);
    return {
      roundId: BigInt(0),
      answer: BigInt(0),
      startedAt: BigInt(0),
      updatedAt: BigInt(0),
      answeredInRound: BigInt(0),
    };
  }
}

function decodeDecimals(data: string): { decimals: number; isFallback: boolean } {
  const cleanData = data.startsWith('0x') ? data.slice(2) : data;
  if (!cleanData || cleanData.length === 0) {
    return { decimals: 8, isFallback: true };
  }
  try {
    const parsed = parseInt(cleanData, 16);
    return isNaN(parsed)
      ? { decimals: 8, isFallback: true }
      : { decimals: parsed, isFallback: false };
  } catch {
    logger.error('Failed to decode decimals', undefined, { data });
    return { decimals: 8, isFallback: true };
  }
}

interface FeedMetadata {
  decimals: number;
  decimalsIsFallback: boolean;
  description: string;
  version: bigint;
  phase?: number;
  verifiedAt?: number;
}

class ChainlinkOnChainService {
  private rpcClient = new RpcClientWithFallback({ contextLabel: 'chainlink' });
  private cache = new OracleCache();
  private cacheTTL = 30000;
  /**
   * In-flight read coalescing. HyperEVM's only reviewed RPC
   * (rpc.hyperliquid.xyz/evm) is capped at 100 requests/minute/IP, so
   * concurrent callers for the same (feed, chain) must share one read instead
   * of each issuing their own latestRoundData/decimals calls.
   */
  private pendingReads = new Map<string, Promise<ChainlinkPriceData | null>>();
  /**
   * In-flight metadata coalescing. A guarded assessment reads the same feed at
   * a pinned block (same-block oracle) and at latest (consensus) concurrently;
   * both paths miss the metadata cache on a cold instance and would otherwise
   * duplicate the three decimals/description/version reads per feed.
   */
  private pendingMetadata = new Map<string, Promise<FeedMetadata>>();
  /**
   * Verified pinned-block headers. A mined block's header is immutable, so one
   * `eth_getBlockByNumber` verification per (chain, block) serves every leg of
   * the same assessment instead of re-verifying per feed read.
   */
  private pinnedBlockHeaders = new Map<string, number>();

  private async ethCall(
    chainId: number,
    to: `0x${string}`,
    data: `0x${string}`,
    signal?: AbortSignal,
    blockTag?: RpcBlockTag
  ): Promise<string> {
    const config = getChainlinkRPCConfig(chainId);
    if (!config) {
      throw new Error(`No RPC config for chain ${chainId}`);
    }
    return this.rpcClient.ethCall(String(chainId), config.endpoints, to, data, signal, blockTag);
  }

  /**
   * Verify a pinned hex block tag against the node's block header so a
   * non-archival endpoint that silently ignores eth_call's block parameter
   * cannot pass off a latest-block observation as a historical block read.
   */
  private async assertPinnedBlockHeader(
    chainId: number,
    blockTag: RpcBlockTag,
    signal?: AbortSignal
  ): Promise<number> {
    const config = getChainlinkRPCConfig(chainId);
    if (!config) throw new Error(`No RPC config for chain ${chainId}`);
    const expectedBlockNumber =
      typeof blockTag === 'number' ? blockTag : Number(BigInt(blockTag as string));
    const headerKey = `${chainId}:${expectedBlockNumber}`;
    const cachedHeader = this.pinnedBlockHeaders.get(headerKey);
    if (cachedHeader !== undefined) return cachedHeader;
    const param = typeof blockTag === 'number' ? `0x${blockTag.toString(16)}` : blockTag;
    const header = await this.rpcClient.rpcCallWithFallback<{
      number: string;
      timestamp: string;
    } | null>(String(chainId), config.endpoints, 'eth_getBlockByNumber', [param, false], signal);
    if (!header || typeof header.number !== 'string' || typeof header.timestamp !== 'string') {
      throw new Error(`Target block ${param} header unavailable for Chainlink read`);
    }
    if (Number(BigInt(header.number)) !== expectedBlockNumber) {
      throw new Error('Chainlink block header number does not match requested target block');
    }
    const blockTimestampMs = Number(BigInt(header.timestamp)) * 1000;
    if (this.pinnedBlockHeaders.size >= 256) {
      const oldest = this.pinnedBlockHeaders.keys().next().value;
      if (oldest !== undefined) this.pinnedBlockHeaders.delete(oldest);
    }
    this.pinnedBlockHeaders.set(headerKey, blockTimestampMs);
    return blockTimestampMs;
  }

  /**
   * Execute a bounded set of independent reads in Multicall3. The outer call
   * remains an ordinary `eth_call`; `allowFailure` means one broken feed does
   * not conceal the other observations in the same block snapshot.
   */
  private async aggregate3(
    chainId: number,
    calls: readonly Multicall3Call[],
    signal?: AbortSignal
  ) {
    const config = getChainlinkRPCConfig(chainId);
    if (!config) throw new Error(`No RPC config for chain ${chainId}`);
    const data = encodeAggregate3(calls);
    const response = await this.rpcClient.ethCall(
      String(chainId),
      config.endpoints,
      MULTICALL3_ADDRESS,
      data,
      signal
    );
    return decodeAggregate3(response as `0x${string}`, calls.length);
  }

  private isValidChainlinkPriceData(data: unknown): data is ChainlinkPriceData {
    if (!data || typeof data !== 'object') return false;
    const d = data as Partial<ChainlinkPriceData>;
    return (
      typeof d.symbol === 'string' &&
      typeof d.price === 'number' &&
      d.price > 0 &&
      typeof d.decimals === 'number' &&
      typeof d.timestamp === 'number' &&
      typeof d.roundId !== 'undefined' &&
      typeof d.answeredInRound !== 'undefined'
    );
  }

  private async getOrFetchMetadata(
    chainId: number,
    feedAddress: `0x${string}`,
    signal?: AbortSignal,
    forceRefresh: boolean = false,
    blockTag?: RpcBlockTag
  ): Promise<FeedMetadata> {
    // Multiple official products can share a base symbol on one chain (standard,
    // SVR, calculated, tokenized variants) while exposing different decimals.
    // Metadata is therefore address-scoped, not symbol-scoped.
    const cached = forceRefresh ? null : getRpcMetadata('chainlink', chainId, feedAddress);
    if (cached) return { ...cached, version: BigInt(cached.version), decimalsIsFallback: false };
    // A force refresh (phase change) must observe post-change contract state,
    // so it bypasses coalescing with any in-flight pre-change fetch.
    if (forceRefresh) return this.fetchFeedMetadata(chainId, feedAddress, signal, blockTag);
    const coalesceKey = `${chainId}:${feedAddress.toLowerCase()}`;
    const pending = this.pendingMetadata.get(coalesceKey);
    if (pending) return pending;
    const request = this.fetchFeedMetadata(chainId, feedAddress, signal, blockTag).finally(() => {
      this.pendingMetadata.delete(coalesceKey);
    });
    this.pendingMetadata.set(coalesceKey, request);
    return request;
  }

  private async fetchFeedMetadata(
    chainId: number,
    feedAddress: `0x${string}`,
    signal?: AbortSignal,
    blockTag?: RpcBlockTag
  ): Promise<FeedMetadata> {
    const checkedAt = Date.now();

    const [decimalsData, descriptionData, versionData] = await Promise.all([
      this.ethCall(chainId, feedAddress, encodeAggregatorCall('decimals'), signal, blockTag),
      this.ethCall(chainId, feedAddress, encodeAggregatorCall('description'), signal, blockTag),
      this.ethCall(chainId, feedAddress, encodeAggregatorCall('version'), signal, blockTag),
    ]);

    const decimalsResult = decodeDecimals(decimalsData);
    const metadata: FeedMetadata = {
      decimals: decimalsResult.decimals,
      decimalsIsFallback: decimalsResult.isFallback,
      description: this.decodeString(descriptionData),
      version: decodeUint256(versionData),
    };

    if (!decimalsResult.isFallback) {
      try {
        // Legacy decoders preserve fallback output, but only well-formed ABI
        // values may be promoted into a cross-process verified cache.
        const decimals = decodeFunctionResult({
          abi: CHAINLINK_AGGREGATOR_ABI,
          functionName: 'decimals',
          data: decimalsData as `0x${string}`,
        });
        const description = decodeFunctionResult({
          abi: CHAINLINK_AGGREGATOR_ABI,
          functionName: 'description',
          data: descriptionData as `0x${string}`,
        });
        const version = decodeFunctionResult({
          abi: CHAINLINK_AGGREGATOR_ABI,
          functionName: 'version',
          data: versionData as `0x${string}`,
        });
        if (
          decimals === metadata.decimals &&
          description === metadata.description &&
          version === metadata.version
        )
          metadata.verifiedAt = checkedAt;
      } catch {
        // Malformed/default values remain uncached; the next read probes again.
      }
    }

    return metadata;
  }

  /**
   * Fetch several same-chain Chainlink observations with one (or bounded
   * chunks of) Multicall3 outer read. It deliberately does not replace the
   * normal getPrice path: callers must fall back to that path for an outer or
   * per-feed Multicall failure, preserving retries and all legacy validation.
   */
  async getSnapshotPricesBatch(
    requests: readonly ChainlinkSnapshotBatchRequest[],
    signal?: AbortSignal
  ): Promise<ChainlinkSnapshotBatchResult[]> {
    if (requests.length === 0) return [];
    const chainId = requests[0].chainId;
    if (requests.some((request) => request.chainId !== chainId)) {
      return requests.map((request) => ({
        id: request.id,
        data: null,
        error: new Error('Chainlink Multicall batch must contain exactly one chain'),
      }));
    }

    type Prepared = {
      request: ChainlinkSnapshotBatchRequest;
      feed: { symbol: string; address: `0x${string}` };
      cacheKey: string;
      metadata: FeedMetadata | null;
      roundIndex: number;
      metadataIndexes?: { decimals: number; description: number; version: number };
    };

    const resolved = await Promise.all(
      requests.map(async (request) => {
        try {
          const resolvedFeed = request.feedAddressOverride
            ? null
            : await getChainlinkPriceFeedAsync(request.symbol, request.chainId);
          const feed = request.feedAddressOverride
            ? { symbol: request.symbol, address: request.feedAddressOverride }
            : resolvedFeed;
          if (!feed) throw new Error(feedNotFoundMessage(request.symbol, chainId));
          return { request, feed, error: null };
        } catch (error) {
          return {
            request,
            feed: null,
            error: error instanceof Error ? error : new Error(String(error)),
          };
        }
      })
    );

    const calls: Multicall3Call[] = [];
    const prepared: Prepared[] = [];
    const unresolved = new Map<string, Error>();
    for (const item of resolved) {
      if (!item.feed) {
        unresolved.set(
          item.request.id,
          item.error ?? new Error('Unable to resolve Chainlink feed')
        );
        continue;
      }
      const roundIndex = calls.length;
      calls.push({
        target: item.feed.address,
        allowFailure: true,
        callData: encodeAggregatorCall('latestRoundData'),
      });
      const cached = getRpcMetadata('chainlink', chainId, item.feed.address);
      const entry: Prepared = {
        request: item.request,
        feed: item.feed,
        cacheKey: `price-${item.request.symbol}-${chainId}-${item.request.feedAddressOverride ?? 'resolved'}`,
        metadata: cached
          ? {
              ...cached,
              version: BigInt(cached.version),
              decimalsIsFallback: false,
            }
          : null,
        roundIndex,
      };
      if (!entry.metadata) {
        entry.metadataIndexes = {
          decimals: calls.length,
          description: calls.length + 1,
          version: calls.length + 2,
        };
        calls.push(
          {
            target: item.feed.address,
            allowFailure: true,
            callData: encodeAggregatorCall('decimals'),
          },
          {
            target: item.feed.address,
            allowFailure: true,
            callData: encodeAggregatorCall('description'),
          },
          {
            target: item.feed.address,
            allowFailure: true,
            callData: encodeAggregatorCall('version'),
          }
        );
      }
      prepared.push(entry);
    }

    const results: ReturnType<typeof decodeAggregate3> = [];
    // Keep calldata and response bodies bounded even if the catalog expands.
    const MAX_INNER_CALLS = 48;
    try {
      for (let offset = 0; offset < calls.length; offset += MAX_INNER_CALLS) {
        results.push(
          ...(await this.aggregate3(chainId, calls.slice(offset, offset + MAX_INNER_CALLS), signal))
        );
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      return requests.map((request) => ({ id: request.id, data: null, error: failure }));
    }

    const resultById = new Map<string, ChainlinkSnapshotBatchResult>();
    for (const [id, error] of unresolved) resultById.set(id, { id, data: null, error });
    for (const entry of prepared) {
      try {
        const round = results[entry.roundIndex];
        if (!round?.success) throw new Error('Multicall latestRoundData subcall failed');
        let metadata = entry.metadata;
        if (!metadata && entry.metadataIndexes) {
          const { decimals, description, version } = entry.metadataIndexes;
          const raw = [results[decimals], results[description], results[version]];
          if (raw.some((result) => !result?.success)) {
            throw new Error('Multicall Chainlink metadata subcall failed');
          }
          const decimalsResult = decodeDecimals(raw[0].returnData);
          metadata = {
            decimals: decimalsResult.decimals,
            decimalsIsFallback: decimalsResult.isFallback,
            description: this.decodeString(raw[1].returnData),
            version: decodeUint256(raw[2].returnData),
          };
          if (!decimalsResult.isFallback) {
            try {
              const verifiedDecimals = decodeFunctionResult({
                abi: CHAINLINK_AGGREGATOR_ABI,
                functionName: 'decimals',
                data: raw[0].returnData,
              });
              const verifiedDescription = decodeFunctionResult({
                abi: CHAINLINK_AGGREGATOR_ABI,
                functionName: 'description',
                data: raw[1].returnData,
              });
              const verifiedVersion = decodeFunctionResult({
                abi: CHAINLINK_AGGREGATOR_ABI,
                functionName: 'version',
                data: raw[2].returnData,
              });
              if (
                verifiedDecimals === metadata.decimals &&
                verifiedDescription === metadata.description &&
                verifiedVersion === metadata.version
              ) {
                metadata.verifiedAt = Date.now();
              }
            } catch {
              // The normal path likewise retains an unverified metadata result
              // for this response but does not persist it across processes.
            }
          }
        }
        if (!metadata) throw new Error('Missing Chainlink metadata');

        const decoded = decodeLatestRoundData(round.returnData);
        const phase = Number(decoded.roundId >> 64n);
        // Do not use metadata from a prior proxy phase. Returning an error here
        // invokes the caller's existing individual path, which re-reads and
        // validates the new metadata before accepting the price.
        if (metadata.phase !== undefined && metadata.phase !== phase) {
          throw new Error('Chainlink aggregator phase changed; individual refresh required');
        }
        const price = stringToPrice(decoded.answer.toString(), metadata.decimals);
        if (price <= 0 || decoded.updatedAt === 0n || decoded.answeredInRound < decoded.roundId) {
          resultById.set(entry.request.id, { id: entry.request.id, data: null, error: null });
          continue;
        }
        if (metadata.verifiedAt !== undefined) {
          rememberRpcMetadata(
            'chainlink',
            chainId,
            entry.feed.address,
            {
              decimals: metadata.decimals,
              description: metadata.description,
              version: metadata.version.toString(),
              phase,
            },
            metadata.verifiedAt
          );
        }
        const data: ChainlinkPriceData = {
          symbol: entry.feed.symbol,
          price,
          decimals: metadata.decimals,
          decimalsIsFallback: metadata.decimalsIsFallback,
          timestamp: Number(decoded.updatedAt) * 1000,
          roundId: decoded.roundId,
          answeredInRound: decoded.answeredInRound,
          chainId,
          description: metadata.description,
          version: metadata.version,
          startedAt: Number(decoded.startedAt) * 1000,
        };
        this.cache.set(entry.cacheKey, data, this.cacheTTL);
        resultById.set(entry.request.id, { id: entry.request.id, data, error: null });
      } catch (error) {
        resultById.set(entry.request.id, {
          id: entry.request.id,
          data: null,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      }
    }
    return requests.map(
      (request) =>
        resultById.get(request.id) ?? {
          id: request.id,
          data: null,
          error: new Error('Missing Chainlink Multicall batch result'),
        }
    );
  }

  async getPrice(
    symbol: string,
    chainId: number = 1,
    signal?: AbortSignal,
    feedAddressOverride?: `0x${string}`,
    freshObservation = false,
    blockTag?: RpcBlockTag
  ): Promise<ChainlinkPriceData | null> {
    // A pinned-block observation must never share a cache entry with 'latest'
    // or with a different target block (architecture §88 / §20).
    const cacheKey = `price-${symbol}-${chainId}-${feedAddressOverride ?? 'resolved'}${
      blockTag !== undefined
        ? `-${typeof blockTag === 'number' ? `0x${blockTag.toString(16)}` : blockTag}`
        : ''
    }`;
    const cached = freshObservation ? null : this.cache.get<ChainlinkPriceData>(cacheKey);
    if (cached && this.isValidChainlinkPriceData(cached)) {
      logger.debug('Returning cached Chainlink price data', {
        symbol,
        chainId,
        roundId: cached.roundId?.toString(),
      });
      return cached;
    } else if (cached) {
      logger.warn('Cached Chainlink price data is invalid, fetching fresh data', {
        symbol,
        chainId,
      });
      this.cache.delete(cacheKey);
    }

    // Abort signals are caller-scoped and cannot be shared safely.
    if (signal || freshObservation) {
      return this.readPrice(symbol, chainId, cacheKey, signal, feedAddressOverride, blockTag);
    }

    const pending = this.pendingReads.get(cacheKey);
    if (pending) {
      logger.debug('Coalescing in-flight Chainlink read', { symbol, chainId });
      return pending;
    }

    const read = this.readPrice(
      symbol,
      chainId,
      cacheKey,
      undefined,
      feedAddressOverride,
      blockTag
    ).finally(() => {
      this.pendingReads.delete(cacheKey);
    });
    this.pendingReads.set(cacheKey, read);
    return read;
  }

  private async readPrice(
    symbol: string,
    chainId: number,
    cacheKey: string,
    signal: AbortSignal | undefined,
    feedAddressOverride?: `0x${string}`,
    blockTag?: RpcBlockTag
  ): Promise<ChainlinkPriceData | null> {
    const resolvedFeed = feedAddressOverride
      ? null
      : await getChainlinkPriceFeedAsync(symbol, chainId);
    const feed = feedAddressOverride ? { symbol, address: feedAddressOverride } : resolvedFeed;
    if (!feed) {
      throw new Error(feedNotFoundMessage(symbol, chainId));
    }

    try {
      const pinnedBlock =
        blockTag !== undefined &&
        blockTag !== 'latest' &&
        blockTag !== 'earliest' &&
        blockTag !== 'pending';
      const [roundData, initialMetadata, pinnedBlockTimestampMs] = await Promise.all([
        this.ethCall(
          chainId,
          feed.address,
          encodeAggregatorCall('latestRoundData'),
          signal,
          blockTag
        ),
        this.getOrFetchMetadata(chainId, feed.address, signal, false, blockTag),
        pinnedBlock
          ? this.assertPinnedBlockHeader(chainId, blockTag, signal)
          : Promise.resolve(null),
      ]);

      logger.debug('Raw RPC responses received', {
        symbol,
        chainId,
        roundDataLength: roundData?.length || 0,
        metadataCached: getRpcMetadata('chainlink', chainId, feed.address) !== null,
      });

      const decoded = decodeLatestRoundData(roundData);
      const phase = Number(decoded.roundId >> 64n);
      // Aggregator upgrades change the proxy's phase in roundId. A cached
      // decimals value from another phase must never scale the new price.
      const metadata =
        initialMetadata.phase !== undefined && initialMetadata.phase !== phase
          ? await this.getOrFetchMetadata(chainId, feed.address, signal, true, blockTag)
          : initialMetadata;

      logger.debug('Decoded round data', {
        symbol,
        roundId: decoded.roundId?.toString(),
        answer: decoded.answer?.toString(),
        startedAt: decoded.startedAt?.toString(),
        updatedAt: decoded.updatedAt?.toString(),
        answeredInRound: decoded.answeredInRound?.toString(),
        decimals: metadata.decimals,
      });

      const rawStr = decoded.answer.toString();
      const price = stringToPrice(rawStr, metadata.decimals);

      if (price <= 0) {
        logger.warn('Invalid price from Chainlink contract', {
          symbol: feed.symbol,
          price,
          rawAnswer: decoded.answer.toString(),
          decimals: metadata.decimals,
        });
        return null;
      }

      if (decoded.updatedAt === BigInt(0)) {
        logger.warn('Chainlink price never updated', {
          symbol: feed.symbol,
          roundId: decoded.roundId?.toString(),
        });
        return null;
      }

      if (decoded.answeredInRound < decoded.roundId) {
        logger.warn('Chainlink price is stale - answeredInRound < roundId', {
          symbol: feed.symbol,
          roundId: decoded.roundId?.toString(),
          answeredInRound: decoded.answeredInRound?.toString(),
        });
        return null;
      }

      if (
        pinnedBlockTimestampMs !== null &&
        decoded.updatedAt * 1000n > BigInt(pinnedBlockTimestampMs)
      ) {
        throw new Error(
          `Chainlink round updatedAt ${decoded.updatedAt.toString()} exceeds target block timestamp; refusing non-archival result`
        );
      }

      if (metadata.verifiedAt !== undefined)
        rememberRpcMetadata(
          'chainlink',
          chainId,
          feed.address,
          {
            decimals: metadata.decimals,
            description: metadata.description,
            version: metadata.version.toString(),
            phase,
          },
          metadata.verifiedAt
        );

      // Per-feed heartbeat. ETH/USD on HyperEVM has a 24h heartbeat and can
      // legitimately sit unchanged for ~21h; a global 1h threshold would flag
      // a healthy feed. Allow one missed heartbeat before warning.
      const heartbeatSeconds = getFeedHeartbeatFromCatalog(feed.symbol, chainId);
      const staleThresholdSeconds = heartbeatSeconds ? Math.max(300, heartbeatSeconds * 2) : 3600;
      const priceAge = nowInSeconds() - Number(decoded.updatedAt);
      if (priceAge > staleThresholdSeconds) {
        logger.warn('Chainlink price is stale', {
          symbol: feed.symbol,
          priceAge,
          threshold: staleThresholdSeconds,
          heartbeatSeconds,
          roundId: decoded.roundId?.toString(),
        });
      }

      const result: ChainlinkPriceData = {
        symbol: feed.symbol,
        price,
        decimals: metadata.decimals,
        decimalsIsFallback: metadata.decimalsIsFallback,
        timestamp: Number(decoded.updatedAt) * 1000,
        roundId: decoded.roundId,
        answeredInRound: decoded.answeredInRound,
        chainId,
        description: metadata.description,
        version: metadata.version,
        startedAt: Number(decoded.startedAt) * 1000,
        ...(pinnedBlock
          ? {
              blockNumber:
                typeof blockTag === 'number' ? blockTag : Number(BigInt(blockTag as `0x${string}`)),
            }
          : {}),
      };

      logger.info('Successfully fetched Chainlink price', {
        symbol: result.symbol,
        price: result.price,
        roundId: result.roundId?.toString(),
        answeredInRound: result.answeredInRound?.toString(),
        chainId: result.chainId,
      });

      this.cache.set(cacheKey, result, this.cacheTTL);
      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const rpcConfig = getChainlinkRPCConfig(chainId);
      const endpointStatus = this.getEndpointStatus(chainId);
      logger.error(
        `Failed to fetch price for ${symbol}`,
        error instanceof Error ? error : undefined,
        {
          errorMessage,
          symbol,
          chainId,
          feedAddress: feed?.address,
          availableEndpoints: rpcConfig?.endpoints?.length || 0,
          endpointStatus,
        }
      );
      throw new Error(`Failed to fetch price for ${symbol} on chain ${chainId}: ${errorMessage}`);
    }
  }

  private decodeString(data: string): string {
    const cleanData = data.startsWith('0x') ? data.slice(2) : data;
    const length = parseInt(cleanData.slice(64, 128), 16);
    const stringData = cleanData.slice(128, 128 + length * 2);

    let result = '';
    for (let i = 0; i < stringData.length; i += 2) {
      const charCode = parseInt(stringData.slice(i, i + 2), 16);
      if (charCode === 0) break;
      result += String.fromCharCode(charCode);
    }
    return result;
  }

  getSupportedSymbols(): string[] {
    return getSupportedSymbols();
  }

  getSupportedChainIds(symbol: string): number[] {
    // Directory-first: return every chain on which the committed catalog has a
    // feed for this symbol. Previously this hard-coded the 7 app chains and
    // probed the curated map; the catalog is the broader official universe.
    return getCatalogSupportedChainIds(symbol);
  }

  isPriceFeedSupported(symbol: string, chainId: number): boolean {
    return getChainlinkPriceFeedSync(symbol, chainId) !== null;
  }

  clearCache(): void {
    this.cache.clear();
    clearRpcMetadataCache();
    this.pinnedBlockHeaders.clear();
    this.pendingMetadata.clear();
  }

  resetEndpointHealth(): void {
    this.rpcClient = new RpcClientWithFallback({ contextLabel: 'chainlink' });
  }

  getEndpointStatus(chainId: number): {
    current: number;
    total: number;
    health: Record<string, boolean>;
  } {
    const config = getChainlinkRPCConfig(chainId);
    const endpoints = config?.endpoints || [];
    return {
      current: 0,
      total: endpoints.length,
      health: {},
    };
  }
}

export const chainlinkOnChainService = new ChainlinkOnChainService();
