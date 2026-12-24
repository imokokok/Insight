import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { decodeFunctionResult, encodeFunctionData } from 'viem';

import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import {
  REVIEWED_CHAINLINK_CHAIN_IDS,
  resolveReviewedChainlinkFeedSet,
  type ReviewedChainlinkFeed,
} from '@/lib/oracles/constants/reviewedFeedCatalog';
import { CHAINLINK_RPC_CONFIG } from '@/lib/oracles/services/chainlinkDataSources/rpcConfig';
import { mapWithConcurrency } from '@/lib/utils/concurrency';

import {
  EvidenceBundle,
  fetchBoundedJson,
  parseRpcEnvelope,
  priceE8FromInteger,
  type RpcEnvelope,
} from './forwardOnlyEvidenceBundle';

import type {
  ForwardOnlyExcludedCandidate,
  ForwardOnlyFeedRow,
  ForwardOnlyFeedSourceResult,
} from './forwardOnlyFeedSourceContract';

const FEED_CONCURRENCY = 3;
/** Feeds per JSON-RPC batch request (3 calls per feed = 15 calls per batch). */
const FEED_BATCH_SIZE = 5;
/** Feeds without an official heartbeat still get a bounded 24h * 2 window. */
const DEFAULT_HEARTBEAT_SECONDS = 86_400;
const SOURCE_IDENTITY = 'chainlink.chain-rpc/reviewed-reserve-plan-feedset/aggregator-v3';
const USD_SOURCE = 'chainlink-reviewed-aggregator';
const RATE_SOURCE = 'chainlink-reviewed-rate-aggregator';

function isRateFeed(feed: ReviewedChainlinkFeed): boolean {
  return feed.quoteType === 'exchange-rate';
}

/** USD price feeds project `${base}/USD`; rate feeds project `${base}/${quote}`. */
function projectedSymbol(feed: ReviewedChainlinkFeed): string {
  return isRateFeed(feed) ? `${feed.symbol}/${feed.quote}` : `${feed.symbol}/USD`;
}

function sourceForFeed(feed: ReviewedChainlinkFeed): string {
  return isRateFeed(feed) ? RATE_SOURCE : USD_SOURCE;
}

const AGGREGATOR_V3_ABI = [
  {
    type: 'function',
    name: 'description',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'string' }],
  },
  {
    type: 'function',
    name: 'decimals',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint8' }],
  },
  {
    type: 'function',
    name: 'latestRoundData',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { name: 'roundId', type: 'uint80' },
      { name: 'answer', type: 'int256' },
      { name: 'startedAt', type: 'uint256' },
      { name: 'updatedAt', type: 'uint256' },
      { name: 'answeredInRound', type: 'uint80' },
    ],
  },
] as const;

function endpointsForChain(chainId: number): readonly string[] {
  return CHAINLINK_RPC_CONFIG[chainId]?.endpoints ?? [];
}

async function callSingleWithFailover(
  evidence: EvidenceBundle,
  identity: string,
  chainId: number,
  method: string,
  params: unknown[]
): Promise<unknown> {
  const id = `insight-chainlink-${method}`;
  let lastError: unknown;
  for (const endpoint of endpointsForChain(chainId)) {
    try {
      return await parseRpcEnvelope(
        await fetchBoundedJson(evidence, {
          identity,
          endpoint,
          body: { jsonrpc: '2.0', id, method, params },
        }),
        id
      );
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('All Chainlink RPCs failed');
}

/**
 * One HTTP request carries description, decimals and latestRoundData for a
 * single feed, reducing public-RPC burst pressure by 3x. Endpoints that reject
 * JSON-RPC batches fall through to individual calls on the next endpoint.
 */
async function readFeedCallsWithFailover(
  evidence: EvidenceBundle,
  identity: string,
  chainId: number,
  to: `0x${string}`
): Promise<{ description: unknown; decimals: unknown; round: unknown }> {
  const methods = ['description', 'decimals', 'latestRoundData'] as const;
  const calls = methods.map((functionName) => ({
    id: `${identity}:${functionName}`,
    jsonrpc: '2.0',
    method: 'eth_call',
    params: [{ to, data: encodeFunctionData({ abi: AGGREGATOR_V3_ABI, functionName }) }, 'latest'],
  }));
  for (const endpoint of endpointsForChain(chainId)) {
    try {
      const parsed = await fetchBoundedJson(evidence, {
        identity: `${identity}:batch`,
        endpoint,
        body: calls,
      });
      if (!Array.isArray(parsed) || parsed.length !== calls.length) {
        throw new Error('Chainlink RPC rejected the JSON-RPC batch');
      }
      const byId = new Map<string, unknown>();
      for (const item of parsed as RpcEnvelope[]) {
        byId.set(item.id, parseRpcEnvelope(item, item.id));
      }
      return {
        description: byId.get(calls[0].id),
        decimals: byId.get(calls[1].id),
        round: byId.get(calls[2].id),
      };
    } catch {
      // Try the next reviewed endpoint; individual calls are used if all reject batching.
    }
  }
  const [description, decimals, round] = await Promise.all([
    callSingleWithFailover(
      evidence,
      `${identity}:description`,
      chainId,
      'eth_call',
      calls[0].params
    ),
    callSingleWithFailover(evidence, `${identity}:decimals`, chainId, 'eth_call', calls[1].params),
    callSingleWithFailover(
      evidence,
      `${identity}:latestRoundData`,
      chainId,
      'eth_call',
      calls[2].params
    ),
  ]);
  return { description, decimals, round };
}

interface FeedReadResult {
  feed: ReviewedChainlinkFeed;
  description: string;
  decimals: number;
  roundId: string;
  updatedAt: number;
  answeredInRound: string;
  maxAgeSeconds: number;
  priceE8: string;
}

interface RawFeedCalls {
  description: unknown;
  decimals: unknown;
  round: unknown;
}

function maxAgeSecondsForFeed(feed: ReviewedChainlinkFeed): number {
  const heartbeat = feed.heartbeat ?? DEFAULT_HEARTBEAT_SECONDS;
  return feed.maxAgeSeconds ?? Math.max(heartbeat * 2, 120);
}

function parseFeedReading(
  feed: ReviewedChainlinkFeed,
  calls: RawFeedCalls,
  nowSeconds: number,
  maxAgeSeconds: number
): FeedReadResult | null {
  try {
    const { description: descriptionHex, decimals: decimalsHex, round: roundHex } = calls;
    if (
      typeof descriptionHex !== 'string' ||
      !/^0x[0-9a-f]+$/i.test(descriptionHex) ||
      typeof decimalsHex !== 'string' ||
      !/^0x[0-9a-f]+$/i.test(decimalsHex) ||
      typeof roundHex !== 'string' ||
      !/^0x[0-9a-f]+$/i.test(roundHex)
    ) {
      throw new Error('Malformed Chainlink aggregator response bytes');
    }
    const description = decodeFunctionResult({
      abi: AGGREGATOR_V3_ABI,
      functionName: 'description',
      data: descriptionHex as `0x${string}`,
    });
    // On-chain descriptions preserve canonical casing (e.g. `cbBTC / USD`,
    // `USDe / USD`) while the catalog uppercases base symbols for indexing.
    // Rate feeds pin their exact observed description (e.g. `wstETH-stETH
    // Exchange Rate`) so a differently-denominated aggregator cannot match.
    const expectedDescription = feed.expectedDescription ?? `${feed.symbol} / ${feed.quote}`;
    if (description.toUpperCase() !== expectedDescription.toUpperCase()) {
      throw new Error('Chainlink description does not match reviewed catalog identity');
    }
    const decimals = Number(
      decodeFunctionResult({
        abi: AGGREGATOR_V3_ABI,
        functionName: 'decimals',
        data: decimalsHex as `0x${string}`,
      })
    );
    if (decimals !== feed.decimals) {
      throw new Error('Chainlink decimals do not match reviewed catalog identity');
    }
    const [roundId, answer, , updatedAtBig, answeredInRound] = decodeFunctionResult({
      abi: AGGREGATOR_V3_ABI,
      functionName: 'latestRoundData',
      data: roundHex as `0x${string}`,
    });
    if (answer <= 0n || updatedAtBig <= 0n || updatedAtBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Chainlink answer or update time is invalid');
    }
    const updatedAt = Number(updatedAtBig);
    const ageSeconds = nowSeconds - updatedAt;
    const priceE8 = priceE8FromInteger(answer, decimals);
    if (!priceE8 || ageSeconds < 0 || ageSeconds > maxAgeSeconds) return null;
    return {
      feed,
      description,
      decimals,
      roundId: roundId.toString(),
      updatedAt,
      answeredInRound: answeredInRound.toString(),
      maxAgeSeconds,
      priceE8,
    };
  } catch {
    return null;
  }
}

async function readFeedSingle(
  evidence: EvidenceBundle,
  feed: ReviewedChainlinkFeed,
  nowSeconds: number,
  maxAgeSeconds: number
): Promise<FeedReadResult | null> {
  const identity = `chainlink:${feed.chainId}:${feed.proxyAddress.toLowerCase()}`;
  try {
    const calls = await readFeedCallsWithFailover(
      evidence,
      identity,
      feed.chainId,
      feed.proxyAddress
    );
    return parseFeedReading(feed, calls, nowSeconds, maxAgeSeconds);
  } catch {
    return null;
  }
}

async function readFeedBatchWithFailover(
  evidence: EvidenceBundle,
  chainId: number,
  feeds: readonly ReviewedChainlinkFeed[],
  batchIndex: number
): Promise<Map<string, RawFeedCalls> | null> {
  const methods = ['description', 'decimals', 'latestRoundData'] as const;
  const calls = feeds.flatMap((feed) => {
    const identity = `chainlink:${chainId}:${feed.proxyAddress.toLowerCase()}`;
    return methods.map((functionName) => ({
      id: `${identity}:${functionName}`,
      jsonrpc: '2.0',
      method: 'eth_call',
      params: [
        {
          to: feed.proxyAddress,
          data: encodeFunctionData({ abi: AGGREGATOR_V3_ABI, functionName }),
        },
        'latest',
      ],
    }));
  });
  for (const endpoint of endpointsForChain(chainId)) {
    try {
      const parsed = await fetchBoundedJson(evidence, {
        identity: `chainlink:${chainId}:feeds:${batchIndex}`,
        endpoint,
        body: calls,
      });
      if (!Array.isArray(parsed) || parsed.length !== calls.length) {
        throw new Error('Chainlink RPC rejected the grouped JSON-RPC batch');
      }
      const byId = new Map<string, unknown>();
      for (const item of parsed as RpcEnvelope[]) {
        byId.set(item.id, parseRpcEnvelope(item, item.id));
      }
      const results = new Map<string, RawFeedCalls>();
      for (const feed of feeds) {
        const identity = `chainlink:${chainId}:${feed.proxyAddress.toLowerCase()}`;
        results.set(feed.proxyAddress.toLowerCase(), {
          description: byId.get(`${identity}:description`),
          decimals: byId.get(`${identity}:decimals`),
          round: byId.get(`${identity}:latestRoundData`),
        });
      }
      return results;
    } catch {
      // Try the next reviewed endpoint; per-feed calls are the fallback.
    }
  }
  return null;
}

/**
 * Compute a protocol-rate valuation from two already collected, fresh feeds.
 * It remains evidence on the rate row and cannot cast an independent price vote.
 */
function derivedUsdReference(reading: FeedReadResult, base: FeedReadResult | undefined) {
  if (
    !isRateFeed(reading.feed) ||
    !base ||
    base.feed.chainId !== reading.feed.chainId ||
    base.feed.quote !== 'USD' ||
    base.feed.symbol.toUpperCase() !== reading.feed.quote.toUpperCase()
  ) {
    return undefined;
  }
  const priceE8 = (BigInt(reading.priceE8) * BigInt(base.priceE8)) / 100_000_000n;
  if (priceE8 <= 0n) return undefined;
  return {
    kind: 'rate-derived',
    symbol: `${reading.feed.symbol}/USD`,
    priceE8: priceE8.toString(),
    countsAsIndependentPrice: false,
    baseFeedAddress: base.feed.proxyAddress,
    rateUpdatedAtUtc: new Date(reading.updatedAt * 1000).toISOString(),
    baseUpdatedAtUtc: new Date(base.updatedAt * 1000).toISOString(),
    validUntilUtc: new Date(
      Math.min(reading.updatedAt + reading.maxAgeSeconds, base.updatedAt + base.maxAgeSeconds) *
        1000
    ).toISOString(),
  };
}

function chainlinkRow(
  reading: FeedReadResult,
  observedAtMs: number,
  base?: FeedReadResult
): ForwardOnlyFeedRow {
  const { feed } = reading;
  const derived = derivedUsdReference(reading, base);
  return {
    providerId: 'chainlink',
    networkId: `evm:${feed.chainId}`,
    naturalKey: feed.proxyAddress.toLowerCase(),
    projection: {
      provider: 'chainlink',
      symbol: projectedSymbol(feed),
      chain_id: feed.chainId,
      address: feed.proxyAddress,
      name: `Chainlink ${feed.symbol} / ${feed.quote} (EVM ${feed.chainId})`,
      decimals: reading.decimals,
      category: feed.category,
      is_active: true,
      source: sourceForFeed(feed),
      metadata: {
        base: feed.symbol,
        quote: feed.quote,
        quoteType:
          feed.priceMethod === 'calculated' ? 'calculated-price' : (feed.quoteType ?? 'price'),
        attributeType: feed.attributeType ?? null,
        ...(feed.rateMethod ? { rateMethod: feed.rateMethod } : {}),
        ...(feed.priceMethod === 'calculated' ? { countsAsIndependentPrice: false } : {}),
        ...(derived ? { derivedUsdReference: derived } : {}),
        description: reading.description,
        heartbeatSeconds: feed.heartbeat,
        maxAgeSeconds: reading.maxAgeSeconds,
        roundId: reading.roundId,
        answeredInRound: reading.answeredInRound,
        updatedAtUtc: new Date(reading.updatedAt * 1000).toISOString(),
        observedAtUtc: new Date(observedAtMs).toISOString(),
      },
    },
  };
}

function exclusion(
  chainId: number,
  naturalKey: string,
  reasonCode: string
): ForwardOnlyExcludedCandidate {
  return { providerId: 'chainlink', networkId: `evm:${chainId}`, naturalKey, reasonCode };
}

export interface CollectChainlinkForwardOnlyFeedRegistryOptions {
  nowMs?: number;
  signal?: AbortSignal;
}

/**
 * Collect exact on-chain Chainlink AggregatorV3 observations for the reviewed
 * reserve-plan feed set. Every active row is pinned by chainId + proxy address
 * plus verified description, decimals, and fresh round timestamp; every read
 * response is retained as evidence bytes for the forward-only snapshot digest.
 */
export async function collectChainlinkForwardOnlyFeedRegistrySnapshot(
  options: CollectChainlinkForwardOnlyFeedRegistryOptions = {}
): Promise<ForwardOnlyFeedSourceResult> {
  const feeds = resolveReviewedChainlinkFeedSet();
  if (feeds.length === 0) {
    throw new Error('No reviewed Chainlink feed is bound to the reserve plan');
  }
  const startedAtMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
    throw new Error('Chainlink collection clock is invalid');
  }
  const nowSeconds = Math.floor(startedAtMs / 1000);
  const evidence = new EvidenceBundle();
  const activeRows: ForwardOnlyFeedRow[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];

  const byChain = new Map<number, ReviewedChainlinkFeed[]>();
  for (const feed of feeds) {
    const list = byChain.get(feed.chainId) ?? [];
    list.push(feed);
    byChain.set(feed.chainId, list);
  }

  for (const chainId of REVIEWED_CHAINLINK_CHAIN_IDS) {
    if (options.signal?.aborted) throw new Error('Chainlink collection aborted');
    const chainFeeds = byChain.get(chainId) ?? [];
    if (chainFeeds.length === 0) continue;

    let chainAvailable = false;
    try {
      const chainIdHex = await callSingleWithFailover(
        evidence,
        `chainlink:${chainId}:chainId`,
        chainId,
        'eth_chainId',
        []
      );
      chainAvailable = typeof chainIdHex === 'string' && BigInt(chainIdHex) === BigInt(chainId);
    } catch {
      chainAvailable = false;
    }
    if (!chainAvailable) {
      for (const feed of chainFeeds) {
        excludedCandidates.push(
          exclusion(chainId, feed.proxyAddress.toLowerCase(), 'source_unavailable')
        );
      }
      continue;
    }

    const feedGroups: ReviewedChainlinkFeed[][] = [];
    for (let start = 0; start < chainFeeds.length; start += FEED_BATCH_SIZE) {
      feedGroups.push(chainFeeds.slice(start, start + FEED_BATCH_SIZE));
    }
    const groupedReadings = await mapWithConcurrency(
      feedGroups,
      FEED_CONCURRENCY,
      async (group, groupIndex) => {
        const batch = await readFeedBatchWithFailover(evidence, chainId, group, groupIndex);
        if (!batch) {
          return mapWithConcurrency(group, FEED_CONCURRENCY, (feed) =>
            readFeedSingle(evidence, feed, nowSeconds, maxAgeSecondsForFeed(feed))
          );
        }
        return group.map((feed) => {
          const raw = batch.get(feed.proxyAddress.toLowerCase());
          if (!raw) return null;
          return parseFeedReading(feed, raw, nowSeconds, maxAgeSecondsForFeed(feed));
        });
      }
    );
    const readings = groupedReadings.flat();

    const usdReadings = new Map<string, FeedReadResult>();
    for (const reading of readings) {
      if (
        reading &&
        reading.feed.quote === 'USD' &&
        !isRateFeed(reading.feed) &&
        !reading.feed.priceMethod
      ) {
        usdReadings.set(reading.feed.symbol.toUpperCase(), reading);
      }
    }

    for (let i = 0; i < chainFeeds.length; i++) {
      const feed = chainFeeds[i];
      const reading = readings[i];
      if (!reading) {
        excludedCandidates.push(
          exclusion(chainId, feed.proxyAddress.toLowerCase(), 'stale_or_unusable')
        );
        continue;
      }
      const row = chainlinkRow(reading, startedAtMs, usdReadings.get(feed.quote.toUpperCase()));
      activeRows.push(row);
      // Calculated prices remain visible as protocol valuations and cannot
      // contribute an independent market-price observation.
      if (feed.priceMethod === 'calculated') continue;
      observations.push({
        providerId: 'chainlink',
        networkId: row.networkId,
        naturalKey: row.naturalKey,
        symbol: projectedSymbol(feed),
        source: sourceForFeed(feed),
        priceE8: reading.priceE8,
        sourceTimestampMs: reading.updatedAt * 1000,
        observedAtMs: startedAtMs,
        ttlMs: reading.maxAgeSeconds * 1000,
        sourceTimestampIsOracleUpdate: true,
      });
    }
  }

  if (activeRows.length + excludedCandidates.length !== feeds.length) {
    throw new Error('Chainlink candidate accounting does not match the reviewed feed list');
  }
  if (activeRows.length === 0) {
    throw new Error('No currently verifiable Chainlink feed; refusing an empty source projection');
  }

  const asOfUtc = new Date(startedAtMs).toISOString();
  // The provider source-data watermark is the instant the on-chain aggregator
  // state was read, not the oldest individual round timestamp (some reviewed
  // feeds legitimately have a 24h heartbeat). Each row keeps its own
  // `updatedAtUtc` and `maxAgeSeconds` metadata for per-feed freshness gating.
  const sourceCutoffUtc = asOfUtc;
  const reviewedFeedSet = feeds.map(
    (feed) => `evm:${feed.chainId}:${feed.proxyAddress.toLowerCase()}`
  );
  const sourceRevision = `feedset-${bytesToHex(
    sha256(new TextEncoder().encode(JSON.stringify(reviewedFeedSet)))
  )}`;

  return {
    providerId: 'chainlink',
    evidence: {
      providerId: 'chainlink',
      state: 'complete',
      sourceIdentity: SOURCE_IDENTITY,
      sourceRevision,
      observedAtUtc: asOfUtc,
      sourceCutoffUtc,
      candidateCount: feeds.length,
      responseBytes: evidence.encode(),
    },
    activeRows,
    excludedCandidates,
    observations,
  };
}
