import { decodeFunctionResult } from 'viem';

import type { ReviewedRedstonePushFeed } from '@/lib/oracles/constants/reviewedRedstonePushFeedCatalog';
import { redstonePushMaxAgeSeconds } from '@/lib/oracles/constants/reviewedRedstonePushFeedCatalog';

import { CHAINLINK_RPC_CONFIG } from './chainlinkDataSources/rpcConfig';

/**
 * RedStone Push aggregators implement the Chainlink AggregatorV3 read surface.
 * These selectors are shared by the registry collector and runtime reader.
 */
export const REDSTONE_PUSH_AGGREGATOR_ABI = [
  {
    inputs: [],
    name: 'description',
    outputs: [{ internalType: 'string', name: '', type: 'string' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'decimals',
    outputs: [{ internalType: 'uint8', name: '', type: 'uint8' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'latestRoundData',
    outputs: [
      { internalType: 'uint80', name: 'roundId', type: 'uint80' },
      { internalType: 'int256', name: 'answer', type: 'int256' },
      { internalType: 'uint256', name: 'startedAt', type: 'uint256' },
      { internalType: 'uint256', name: 'updatedAt', type: 'uint256' },
      { internalType: 'uint80', name: 'answeredInRound', type: 'uint80' },
    ],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

export const REDSTONE_PUSH_AGGREGATOR_SELECTORS = {
  description: '0x7284e416',
  decimals: '0x313ce567',
  latestRoundData: '0xfeaf968c',
} as const;

// Ink mainnet is the deployment chain of RedStone's USDT0/USD push feed. It is
// not part of the Chainlink RPC config, so keep reviewed public endpoints here.
const REDSTONE_PUSH_EXTRA_RPC_ENDPOINTS: Record<number, readonly string[]> = {
  57073: ['https://rpc-qnd.inkonchain.com', 'https://rpc-gel.inkonchain.com'],
};

const MAX_FUTURE_SKEW_SECONDS = 300;
const RUNTIME_READ_TIMEOUT_MS = 6_000;

export function redstonePushRpcEndpoints(chainId: number): readonly string[] {
  const base = CHAINLINK_RPC_CONFIG[chainId]?.endpoints ?? [];
  const extra = REDSTONE_PUSH_EXTRA_RPC_ENDPOINTS[chainId] ?? [];
  return Array.from(new Set([...base, ...extra]));
}

export interface RedstonePushRawReading {
  descriptionResult: string;
  decimalsResult: string;
  latestRoundDataResult: string;
}

export interface RedstonePushReading {
  price: number;
  priceE8: string;
  timestampMs: number;
  maxAgeSeconds: number;
}

export function parseRedstonePushRawReading(
  feed: ReviewedRedstonePushFeed,
  raw: RedstonePushRawReading,
  nowSeconds: number
): RedstonePushReading | null {
  if (
    !raw.descriptionResult.startsWith('0x') ||
    !raw.decimalsResult.startsWith('0x') ||
    !raw.latestRoundDataResult.startsWith('0x')
  ) {
    return null;
  }
  try {
    const description = decodeFunctionResult({
      abi: REDSTONE_PUSH_AGGREGATOR_ABI,
      functionName: 'description',
      data: raw.descriptionResult as `0x${string}`,
    });
    if (description.trim() !== feed.expectedDescription) return null;

    const decimals = decodeFunctionResult({
      abi: REDSTONE_PUSH_AGGREGATOR_ABI,
      functionName: 'decimals',
      data: raw.decimalsResult as `0x${string}`,
    });
    if (Number(decimals) !== feed.decimals) return null;

    const [roundId, answer, , updatedAt] = decodeFunctionResult({
      abi: REDSTONE_PUSH_AGGREGATOR_ABI,
      functionName: 'latestRoundData',
      data: raw.latestRoundDataResult as `0x${string}`,
    });
    if (roundId <= 0n || answer <= 0n || updatedAt <= 0n) return null;

    const maxAgeSeconds = redstonePushMaxAgeSeconds(feed);
    const updatedAtSeconds = Number(updatedAt);
    const ageSeconds = nowSeconds - updatedAtSeconds;
    if (
      !Number.isSafeInteger(updatedAtSeconds) ||
      ageSeconds < -MAX_FUTURE_SKEW_SECONDS ||
      ageSeconds > maxAgeSeconds
    ) {
      return null;
    }

    const shift = feed.decimals - 8;
    const scaled = shift >= 0 ? answer / 10n ** BigInt(shift) : answer * 10n ** BigInt(-shift);
    if (scaled <= 0n) return null;
    const priceE8 = scaled.toString();
    return {
      price: Number(priceE8) / 1e8,
      priceE8,
      timestampMs: updatedAtSeconds * 1000,
      maxAgeSeconds,
    };
  } catch {
    return null;
  }
}

interface JsonRpcResponse {
  id?: unknown;
  result?: unknown;
  error?: unknown;
}

function chainIdMatches(result: unknown, chainId: number): boolean {
  if (typeof result !== 'string') return false;
  try {
    return BigInt(result) === BigInt(chainId);
  } catch {
    return false;
  }
}

/**
 * Read a reviewed RedStone Push aggregator directly from its deployment chain.
 * One batched JSON-RPC request per endpoint (eth_chainId + description +
 * decimals + latestRoundData); returns null on any identity or freshness
 * failure so callers fail closed.
 */
export async function readRedstonePushAggregator(
  feed: ReviewedRedstonePushFeed,
  options: { nowMs?: number; signal?: AbortSignal } = {}
): Promise<RedstonePushReading | null> {
  const nowSeconds = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const calls = [
    { jsonrpc: '2.0', id: 'chainId', method: 'eth_chainId', params: [] },
    {
      jsonrpc: '2.0',
      id: 'description',
      method: 'eth_call',
      params: [
        { to: feed.address, data: REDSTONE_PUSH_AGGREGATOR_SELECTORS.description },
        'latest',
      ],
    },
    {
      jsonrpc: '2.0',
      id: 'decimals',
      method: 'eth_call',
      params: [{ to: feed.address, data: REDSTONE_PUSH_AGGREGATOR_SELECTORS.decimals }, 'latest'],
    },
    {
      jsonrpc: '2.0',
      id: 'latestRoundData',
      method: 'eth_call',
      params: [
        { to: feed.address, data: REDSTONE_PUSH_AGGREGATOR_SELECTORS.latestRoundData },
        'latest',
      ],
    },
  ];

  for (const endpoint of redstonePushRpcEndpoints(feed.chainId).slice(0, 4)) {
    const timeoutSignal = AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(calls),
        signal: options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal,
      });
      if (!response.ok) continue;
      const parsed: unknown = await response.json();
      if (!Array.isArray(parsed)) continue;
      const byId = new Map<string, JsonRpcResponse>();
      for (const item of parsed as JsonRpcResponse[]) {
        if (typeof item?.id === 'string') byId.set(item.id, item);
      }
      if (byId.get('chainId')?.error != null) continue;
      if (!chainIdMatches(byId.get('chainId')?.result, feed.chainId)) continue;
      const description = byId.get('description');
      const decimals = byId.get('decimals');
      const latest = byId.get('latestRoundData');
      if (!description || !decimals || !latest) continue;
      if (description.error != null || decimals.error != null || latest.error != null) continue;
      if (
        typeof description.result !== 'string' ||
        typeof decimals.result !== 'string' ||
        typeof latest.result !== 'string'
      ) {
        continue;
      }
      const reading = parseRedstonePushRawReading(
        feed,
        {
          descriptionResult: description.result,
          decimalsResult: decimals.result,
          latestRoundDataResult: latest.result,
        },
        nowSeconds
      );
      if (reading) return reading;
    } catch {
      // Try the next reviewed endpoint; caller fails closed if none succeeds.
    }
  }
  return null;
}
