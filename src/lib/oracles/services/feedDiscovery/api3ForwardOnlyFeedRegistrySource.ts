import { computeCommunalApi3ReaderProxyV1Address } from '@api3/contracts';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { decodeFunctionResult, encodeFunctionData } from 'viem';

import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import { API3_MAX_DATA_AGE_SECONDS } from '@/lib/oracles/constants/api3Health';
import { REVIEWED_CHAINLINK_BASE_SYMBOLS } from '@/lib/oracles/constants/reviewedFeedCatalog';
import { API3_AVAILABLE_PAIRS } from '@/lib/oracles/constants/supportedSymbols';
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

const SOURCE_IDENTITY = 'api3.evm-rpc/reviewed-reserve-plan-dapis/communal-proxy-v1';
const MAX_FUTURE_SKEW_SECONDS = 300;
const CHAIN_CONCURRENCY = 3;

const DAPI_ABI = [
  {
    inputs: [],
    name: 'read',
    stateMutability: 'view',
    outputs: [
      { internalType: 'int224', name: 'value', type: 'int224' },
      { internalType: 'uint32', name: 'timestamp', type: 'uint32' },
    ],
    type: 'function',
  },
] as const;

const API3_CHAIN_KEYS: ReadonlyArray<readonly [string, number]> = [
  ['ethereum', 1],
  ['optimism', 10],
  ['bnb-chain', 56],
  ['polygon', 137],
  ['base', 8453],
  ['arbitrum', 42161],
  ['avalanche', 43114],
];

interface ReviewedApi3Feed {
  chainId: number;
  base: string;
  quote: string;
  quoteType: 'price' | 'reference-rate';
  dapiName: string;
  proxyAddress: `0x${string}`;
  projectionSymbol: string;
  category: string;
  source: string;
}

/**
 * API3 exchange-rate dAPIs reviewed as non-USD reference-rate crosses. Pinned
 * from the API3 market catalog on 2026-12-24 and verified by communal-proxy
 * `read()` on Base/Arbitrum; stale rows are still excluded by the shared 48h
 * data-age gate.
 */
interface ReviewedApi3RateDapi {
  chainId: 8453 | 42161;
  dapiName: string;
  base: string;
  quote: string;
}

const API3_REVIEWED_RATE_DAPIS: readonly ReviewedApi3RateDapi[] = [
  {
    chainId: 8453,
    dapiName: 'cbETH/ETH Exchange Rate',
    base: 'CBETH',
    quote: 'ETH',
  },
  {
    chainId: 8453,
    dapiName: 'ezETH/ETH Exchange Rate',
    base: 'EZETH',
    quote: 'ETH',
  },
  {
    chainId: 8453,
    dapiName: 'rETH/ETH Exchange Rate',
    base: 'RETH',
    quote: 'ETH',
  },
  {
    chainId: 8453,
    dapiName: 'weETH/ETH Exchange Rate',
    base: 'WEETH',
    quote: 'ETH',
  },
  {
    chainId: 8453,
    dapiName: 'wstETH/stETH Exchange Rate',
    base: 'WSTETH',
    quote: 'STETH',
  },
  {
    chainId: 42161,
    dapiName: 'ezETH/ETH Exchange Rate',
    base: 'EZETH',
    quote: 'ETH',
  },
  {
    chainId: 42161,
    dapiName: 'rETH/ETH Exchange Rate',
    base: 'RETH',
    quote: 'ETH',
  },
  {
    chainId: 42161,
    dapiName: 'rsETH/ETH Exchange Rate',
    base: 'RSETH',
    quote: 'ETH',
  },
  {
    chainId: 42161,
    dapiName: 'weETH/ETH Exchange Rate',
    base: 'WEETH',
    quote: 'ETH',
  },
];

function resolveReviewedFeeds(): readonly ReviewedApi3Feed[] {
  const reviewedSymbols = new Set<string>(REVIEWED_CHAINLINK_BASE_SYMBOLS);
  const feeds: ReviewedApi3Feed[] = [];
  for (const [chainKey, chainId] of API3_CHAIN_KEYS) {
    if (!CHAINLINK_RPC_CONFIG[chainId]) continue;
    for (const rawSymbol of API3_AVAILABLE_PAIRS[chainKey] ?? []) {
      const symbol = rawSymbol.toUpperCase();
      if (!reviewedSymbols.has(symbol)) continue;
      const dapiName = `${rawSymbol}/USD`;
      try {
        const proxyAddress = computeCommunalApi3ReaderProxyV1Address(
          chainId,
          dapiName
        ) as `0x${string}`;
        feeds.push({
          chainId,
          base: symbol,
          quote: 'USD',
          quoteType: 'price',
          dapiName,
          proxyAddress,
          projectionSymbol: `${symbol}/USD`,
          category: 'crypto',
          source: 'api3-reviewed-dapi',
        });
      } catch {
        // A dAPI without a communal proxy deployment on this chain is not a
        // verifiable feed and is excluded by construction.
      }
    }
  }
  for (const rate of API3_REVIEWED_RATE_DAPIS) {
    if (!CHAINLINK_RPC_CONFIG[rate.chainId]) continue;
    if (!reviewedSymbols.has(rate.base)) continue;
    try {
      const proxyAddress = computeCommunalApi3ReaderProxyV1Address(
        rate.chainId,
        rate.dapiName
      ) as `0x${string}`;
      feeds.push({
        chainId: rate.chainId,
        base: rate.base,
        quote: rate.quote,
        quoteType: 'reference-rate',
        dapiName: rate.dapiName,
        proxyAddress,
        projectionSymbol: `${rate.base}/${rate.quote}`,
        category: 'reference-rate',
        source: 'api3-reviewed-rate-dapi',
      });
    } catch {
      // A rate dAPI without a communal proxy deployment is excluded.
    }
  }
  return feeds.sort(
    (left, right) =>
      left.chainId - right.chainId ||
      left.projectionSymbol.localeCompare(right.projectionSymbol) ||
      left.proxyAddress.localeCompare(right.proxyAddress)
  );
}

interface Api3Reading {
  priceE8: string;
  timestamp: number;
}

async function readChainBatch(
  evidence: EvidenceBundle,
  chainId: number,
  feeds: readonly ReviewedApi3Feed[],
  nowSeconds: number
): Promise<Map<string, Api3Reading>> {
  const calls = feeds.map((feed, index) => ({
    id: `api3-${chainId}-${index}`,
    jsonrpc: '2.0',
    method: 'eth_call',
    params: [
      { to: feed.proxyAddress, data: encodeFunctionData({ abi: DAPI_ABI, functionName: 'read' }) },
      'latest',
    ],
  }));
  let byId: Map<string, unknown> | null = null;
  for (const endpoint of CHAINLINK_RPC_CONFIG[chainId]?.endpoints ?? []) {
    try {
      const parsed = await fetchBoundedJson(evidence, {
        identity: `api3:${chainId}:read:batch`,
        endpoint,
        body: calls,
      });
      if (!Array.isArray(parsed) || parsed.length !== calls.length) {
        throw new Error('API3 RPC rejected the JSON-RPC batch');
      }
      byId = new Map<string, unknown>();
      for (const item of parsed as RpcEnvelope[]) {
        byId.set(item.id, parseRpcEnvelope(item, item.id));
      }
      break;
    } catch {
      byId = null;
    }
  }
  const readings = new Map<string, Api3Reading>();
  if (!byId) return readings;
  for (let i = 0; i < feeds.length; i++) {
    const feed = feeds[i]!;
    try {
      const [value, timestampBig] = decodeFunctionResult({
        abi: DAPI_ABI,
        functionName: 'read',
        data: byId.get(calls[i]!.id) as `0x${string}`,
      });
      const timestamp = Number(timestampBig);
      const ageSeconds = nowSeconds - timestamp;
      const priceE8 = priceE8FromInteger(value, 18);
      if (
        !priceE8 ||
        !Number.isSafeInteger(timestamp) ||
        timestamp <= 0 ||
        ageSeconds < -MAX_FUTURE_SKEW_SECONDS ||
        ageSeconds > API3_MAX_DATA_AGE_SECONDS
      ) {
        continue;
      }
      readings.set(feed.proxyAddress.toLowerCase(), { priceE8, timestamp });
    } catch {
      // Malformed or reverted dAPI read; recorded as an exclusion below.
    }
  }
  return readings;
}

/**
 * Collect exact API3 communal dAPI proxy reads for reserve-plan assets. Proxy
 * addresses are deterministically derived from the dAPI name and chain ID;
 * every included row comes from the retained batch response bytes.
 */
export async function collectApi3ForwardOnlyFeedRegistrySnapshot(
  options: { nowMs?: number } = {}
): Promise<ForwardOnlyFeedSourceResult> {
  const feeds = resolveReviewedFeeds();
  if (feeds.length === 0) {
    throw new Error('No reviewed API3 dAPI is bound to the reserve plan');
  }
  const startedAtMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
    throw new Error('API3 collection clock is invalid');
  }
  const nowSeconds = Math.floor(startedAtMs / 1000);
  const evidence = new EvidenceBundle();

  const byChain = new Map<number, ReviewedApi3Feed[]>();
  for (const feed of feeds) {
    const list = byChain.get(feed.chainId) ?? [];
    list.push(feed);
    byChain.set(feed.chainId, list);
  }
  const chainIds = [...byChain.keys()].sort((left, right) => left - right);
  const batchResults = await mapWithConcurrency(chainIds, CHAIN_CONCURRENCY, (chainId) =>
    readChainBatch(evidence, chainId, byChain.get(chainId)!, nowSeconds)
  );
  const readingsByChain = new Map<number, Map<string, Api3Reading>>();
  for (let i = 0; i < chainIds.length; i++) {
    readingsByChain.set(chainIds[i]!, batchResults[i]!);
  }

  const activeRows: ForwardOnlyFeedRow[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];
  for (const feed of feeds) {
    const naturalKey = feed.proxyAddress.toLowerCase();
    const reading = readingsByChain.get(feed.chainId)?.get(naturalKey);
    if (!reading) {
      excludedCandidates.push({
        providerId: 'api3',
        networkId: `evm:${feed.chainId}`,
        naturalKey,
        reasonCode: 'stale_or_unusable',
      });
      continue;
    }
    const symbol = feed.projectionSymbol;
    activeRows.push({
      providerId: 'api3',
      networkId: `evm:${feed.chainId}`,
      naturalKey,
      projection: {
        provider: 'api3',
        symbol,
        chain_id: feed.chainId,
        address: feed.proxyAddress,
        name: `API3 ${feed.dapiName} (EVM ${feed.chainId})`,
        decimals: 8,
        category: feed.category,
        is_active: true,
        source: feed.source,
        metadata: {
          base: feed.base,
          quote: feed.quote,
          quoteType: feed.quoteType,
          dapiName: feed.dapiName,
          maxAgeSeconds: API3_MAX_DATA_AGE_SECONDS,
          updatedAtUtc: new Date(reading.timestamp * 1000).toISOString(),
          observedAtUtc: new Date(startedAtMs).toISOString(),
        },
      },
    });
    observations.push({
      providerId: 'api3',
      networkId: `evm:${feed.chainId}`,
      naturalKey,
      symbol,
      source: feed.source,
      priceE8: reading.priceE8,
      sourceTimestampMs: reading.timestamp * 1000,
      observedAtMs: startedAtMs,
      ttlMs: API3_MAX_DATA_AGE_SECONDS * 1000,
      sourceTimestampIsOracleUpdate: true,
    });
  }
  if (activeRows.length === 0) {
    throw new Error('No verifiable API3 dAPI; refusing an empty source projection');
  }
  const asOfUtc = new Date(startedAtMs).toISOString();
  const sourceRevision = `feedset-${bytesToHex(
    sha256(
      new TextEncoder().encode(
        feeds
          .map((feed) => `${feed.chainId}:${feed.dapiName}:${feed.proxyAddress.toLowerCase()}`)
          .join('|')
      )
    )
  )}`;
  return {
    providerId: 'api3',
    evidence: {
      providerId: 'api3',
      state: 'complete',
      sourceIdentity: SOURCE_IDENTITY,
      sourceRevision,
      observedAtUtc: asOfUtc,
      sourceCutoffUtc: asOfUtc,
      candidateCount: feeds.length,
      responseBytes: evidence.encode(),
    },
    activeRows,
    excludedCandidates,
    observations,
  };
}
