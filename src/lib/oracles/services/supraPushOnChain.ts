import { decodeFunctionResult, encodeFunctionData } from 'viem';

import {
  SUPRA_PUSH_METHOD,
  type ReviewedSupraPushFeed,
} from '@/lib/oracles/constants/reviewedSupraPushFeedCatalog';

import { CHAINLINK_RPC_CONFIG } from './chainlinkDataSources/rpcConfig';

/**
 * Supra's on-chain S-Value storage contract exposes `getSvalue(uint256)` with
 * a `(round, decimals, time, price)` tuple. `time` is a millisecond epoch.
 */
export const SUPRA_PUSH_SVALUE_ABI = [
  {
    inputs: [{ internalType: 'uint256', name: '_pairIndex', type: 'uint256' }],
    name: 'getSvalue',
    outputs: [
      {
        components: [
          { internalType: 'uint256', name: 'round', type: 'uint256' },
          { internalType: 'uint256', name: 'decimals', type: 'uint256' },
          { internalType: 'uint256', name: 'time', type: 'uint256' },
          { internalType: 'uint256', name: 'price', type: 'uint256' },
        ],
        internalType: 'struct ISupraSValueFeed.priceFeed',
        name: '',
        type: 'tuple',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

const MAX_FUTURE_SKEW_SECONDS = 300;
const RUNTIME_READ_TIMEOUT_MS = 6_000;
const MAX_RPC_ENDPOINTS = 4;
const MILLISECOND_EPOCH_FLOOR = 10_000_000_000;

export interface SupraPushReading {
  price: number;
  priceE8: string;
  /** Source timestamp in milliseconds (from the contract's `time` field). */
  timestampMs: number;
  /** Source timestamp in whole seconds. */
  sourceTimestampSeconds: number;
  maxAgeSeconds: number;
  roundId: string;
  pairIndex: number;
  decimals: number;
}

export function supraPushSvalueCallData(pairIndex: number): `0x${string}` {
  return encodeFunctionData({
    abi: SUPRA_PUSH_SVALUE_ABI,
    functionName: 'getSvalue',
    args: [BigInt(pairIndex)],
  });
}

export function parseSupraPushSvalue(
  feed: ReviewedSupraPushFeed,
  result: string,
  nowMs: number
): SupraPushReading | null {
  if (!result.startsWith('0x') || result.length < 3) return null;
  try {
    const {
      round,
      decimals: decimalsRaw,
      time,
      price,
    } = decodeFunctionResult({
      abi: SUPRA_PUSH_SVALUE_ABI,
      functionName: 'getSvalue',
      data: result as `0x${string}`,
    });
    const decimals = Number(decimalsRaw);
    if (round <= 0n || time <= 0n || price <= 0n) return null;
    if (!Number.isSafeInteger(decimals) || decimals !== feed.decimals) return null;
    if (time < BigInt(MILLISECOND_EPOCH_FLOOR)) return null;
    const timestampMs = Number(time);
    if (!Number.isSafeInteger(timestampMs)) return null;
    const sourceTimestampSeconds = Math.floor(timestampMs / 1000);
    const nowSeconds = Math.floor(nowMs / 1000);
    const ageSeconds = nowSeconds - sourceTimestampSeconds;
    if (ageSeconds < -MAX_FUTURE_SKEW_SECONDS || ageSeconds > feed.maxAgeSeconds) return null;

    const shift = decimals - 8;
    const scaled = shift >= 0 ? price / 10n ** BigInt(shift) : price * 10n ** BigInt(-shift);
    if (scaled <= 0n) return null;
    const priceE8 = scaled.toString();
    const priceNumber = Number(priceE8) / 1e8;
    if (!Number.isFinite(priceNumber) || priceNumber <= 0) return null;
    return {
      price: priceNumber,
      priceE8,
      timestampMs,
      sourceTimestampSeconds,
      maxAgeSeconds: feed.maxAgeSeconds,
      roundId: round.toString(),
      pairIndex: feed.pairIndex,
      decimals,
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

export function supraPushRpcEndpoints(chainId: number): readonly string[] {
  return CHAINLINK_RPC_CONFIG[chainId]?.endpoints ?? [];
}

/**
 * Read a reviewed Supra S-Value directly from the pinned BNB storage contract.
 * One batched JSON-RPC request (eth_chainId + getSvalue) per endpoint with
 * fallback across reviewed RPC endpoints. Returns null on any identity,
 * freshness, or scale failure so callers fail closed.
 */
export async function readSupraPushSvalue(
  feed: ReviewedSupraPushFeed,
  options: { nowMs?: number; signal?: AbortSignal } = {}
): Promise<SupraPushReading | null> {
  const nowMs = options.nowMs ?? Date.now();
  const calls = [
    { jsonrpc: '2.0', id: 'chainId', method: 'eth_chainId', params: [] },
    {
      jsonrpc: '2.0',
      id: 'svalue',
      method: 'eth_call',
      params: [
        { to: feed.contractAddress, data: supraPushSvalueCallData(feed.pairIndex) },
        'latest',
      ],
    },
  ];
  for (const endpoint of supraPushRpcEndpoints(feed.chainId).slice(0, MAX_RPC_ENDPOINTS)) {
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
      const svalue = byId.get('svalue');
      if (!svalue || svalue.error != null || typeof svalue.result !== 'string') continue;
      const reading = parseSupraPushSvalue(feed, svalue.result, nowMs);
      if (reading) return reading;
    } catch {
      // Try the next reviewed endpoint; caller fails closed if none succeeds.
    }
  }
  return null;
}

export { SUPRA_PUSH_METHOD };
