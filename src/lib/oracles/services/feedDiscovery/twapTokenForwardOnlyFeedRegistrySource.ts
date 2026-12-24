import { decodeFunctionResult, encodeFunctionData } from 'viem';

import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import { CHAINLINK_RPC_CONFIG } from '@/lib/oracles/services/chainlinkDataSources/rpcConfig';

import { EvidenceBundle, fetchBoundedJson, parseRpcEnvelope } from './forwardOnlyEvidenceBundle';

import type {
  ForwardOnlyExcludedCandidate,
  ForwardOnlyFeedRow,
  ForwardOnlyFeedSourceResult,
} from './forwardOnlyFeedSourceContract';

const WINDOW_SECONDS = 1800;
const MAX_BLOCK_AGE_MS = 120_000;
const SOURCE_IDENTITY = 'dex.v3-twap/reviewed-reserve-pools';
const ABI = [
  {
    type: 'function',
    name: 'token0',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'address' }],
  },
  {
    type: 'function',
    name: 'token1',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'address' }],
  },
  {
    type: 'function',
    name: 'factory',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'address' }],
  },
  {
    type: 'function',
    name: 'fee',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint24' }],
  },
  {
    type: 'function',
    name: 'liquidity',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint128' }],
  },
  {
    type: 'function',
    name: 'observe',
    stateMutability: 'view',
    inputs: [{ type: 'uint32[]' }],
    outputs: [{ type: 'int56[]' }, { type: 'uint160[]' }],
  },
] as const;

interface ReviewedPool {
  chainId: number;
  address: `0x${string}`;
  factory: `0x${string}`;
  token0: `0x${string}`;
  token1: `0x${string}`;
  decimals0: number;
  decimals1: number;
  fee: number;
  baseIsToken0: boolean;
  symbol: string;
  /** Exact quote identity used when looking up a same-chain USD reference. */
  usdBaseSymbol: string;
}

// Pool identities are pinned to token ordering and factory. These are market
// rates for the named token pairs, and do not establish redemption value.
const POOLS: readonly ReviewedPool[] = [
  {
    chainId: 56,
    address: '0x46cf1cf8c69595804ba91dfdd8d6b960c9b0a7c4',
    factory: '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865',
    token0: '0x55d398326f99059ff775485246999027b3197955',
    token1: '0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c',
    decimals0: 18,
    decimals1: 18,
    fee: 500,
    baseIsToken0: false,
    symbol: 'BTCB/USDT.RR',
    usdBaseSymbol: 'USDT',
  },
  {
    chainId: 56,
    address: '0xfea53d45d42ece16ad1ec76d93e7e80237c64a55',
    factory: '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865',
    token0: '0x77734e70b6e88b4d82fe632a168edf6e700912b6',
    token1: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
    decimals0: 18,
    decimals1: 18,
    fee: 500,
    baseIsToken0: true,
    symbol: 'ASBNB/WBNB.RR',
    usdBaseSymbol: 'BNB',
  },
  {
    chainId: 1,
    address: '0x64869c8d4b7c5a6a2f102c9fceea7f7de846b672',
    factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
    token0: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',
    token1: '0x73e0c0d45e048d25fc26fa3159b0aa04bfa4db98',
    decimals0: 8,
    decimals1: 8,
    fee: 100,
    baseIsToken0: false,
    symbol: 'KBTC/WBTC.RR',
    usdBaseSymbol: 'WBTC',
  },
  {
    chainId: 1,
    address: '0x7a415b19932c0105c82fdb6b720bb01b0cc2cae3',
    factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
    token0: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    token1: '0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee',
    decimals0: 18,
    decimals1: 18,
    fee: 500,
    baseIsToken0: false,
    symbol: 'WEETH/WETH.RR',
    usdBaseSymbol: 'ETH',
  },
  {
    chainId: 1,
    address: '0x553e9c493678d8606d6a5ba284643db2110df823',
    factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
    token0: '0xae78736cd615f374d3085123a210448e74fc6393',
    token1: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    decimals0: 18,
    decimals1: 18,
    fee: 100,
    baseIsToken0: true,
    symbol: 'RETH/WETH.RR',
    usdBaseSymbol: 'ETH',
  },
];

export function computeTwapRateE8(
  tickCumulatives: readonly bigint[],
  decimals0: number,
  decimals1: number,
  baseIsToken0: boolean
): string | null {
  if (
    tickCumulatives.length !== 2 ||
    !Number.isInteger(decimals0) ||
    !Number.isInteger(decimals1) ||
    decimals0 < 0 ||
    decimals0 > 18 ||
    decimals1 < 0 ||
    decimals1 > 18
  )
    return null;
  const delta = BigInt.asIntN(56, tickCumulatives[1] - tickCumulatives[0]);
  const window = BigInt(WINDOW_SECONDS);
  // Uniswap V3 rounds the arithmetic mean tick toward negative infinity.
  let tick = delta / window;
  if (delta < 0n && delta % window !== 0n) tick -= 1n;
  if (tick < -887272n || tick > 887272n) return null;
  const token1PerToken0 = Math.pow(1.0001, Number(tick)) * Math.pow(10, decimals0 - decimals1);
  const rate = baseIsToken0 ? token1PerToken0 : 1 / token1PerToken0;
  if (!Number.isFinite(rate) || rate < 1e-8 || rate > 1e8) return null;
  const [whole, fraction = ''] = rate.toFixed(8).split('.');
  const scaled = BigInt(whole) * 100_000_000n + BigInt(fraction);
  return scaled > 0n ? scaled.toString() : null;
}

function rpcResult(value: unknown, id: string): unknown {
  return parseRpcEnvelope(value, id);
}

function hexValue(value: unknown): value is `0x${string}` {
  return typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value);
}

async function readChain(
  evidence: EvidenceBundle,
  chainId: number,
  pools: readonly ReviewedPool[],
  nowMs: number
): Promise<ForwardOnlyFeedRow[]> {
  // Two bounded HTTP requests per chain in the normal path. Pin all pool
  // observations to the same block returned by the first request.
  for (const endpoint of (CHAINLINK_RPC_CONFIG[chainId]?.endpoints ?? []).slice(0, 2)) {
    try {
      const headerId = 'twap-header-' + chainId;
      const header = await fetchBoundedJson(evidence, {
        identity: headerId,
        endpoint,
        retry429: false,
        timeoutMs: 7000,
        body: [
          { jsonrpc: '2.0', id: 'chain', method: 'eth_chainId', params: [] },
          {
            jsonrpc: '2.0',
            id: headerId,
            method: 'eth_getBlockByNumber',
            params: ['latest', false],
          },
        ],
      });
      if (!Array.isArray(header) || header.length !== 2) throw new Error('Invalid block response');
      const byHeaderId = new Map(header.map((item: { id?: unknown }) => [item.id, item]));
      const actualChain = rpcResult(byHeaderId.get('chain'), 'chain');
      const block = rpcResult(byHeaderId.get(headerId), headerId) as Record<string, unknown>;
      if (
        !hexValue(actualChain) ||
        BigInt(actualChain) !== BigInt(chainId) ||
        !block ||
        !hexValue(block.number) ||
        !hexValue(block.timestamp)
      )
        throw new Error('Invalid block');
      const blockMs = Number(BigInt(block.timestamp)) * 1000;
      const checkedAtMs = Math.max(nowMs, Date.now());
      if (
        !Number.isSafeInteger(blockMs) ||
        blockMs > checkedAtMs ||
        checkedAtMs - blockMs > MAX_BLOCK_AGE_MS
      )
        throw new Error('Block is not current');
      const methods = ['token0', 'token1', 'factory', 'fee', 'liquidity', 'observe'] as const;
      const calls = pools.flatMap((pool, index) =>
        methods.map((functionName) => ({
          jsonrpc: '2.0',
          id: index + '-' + functionName,
          method: 'eth_call',
          params: [
            {
              to: pool.address,
              data: encodeFunctionData({
                abi: ABI,
                functionName,
                ...(functionName === 'observe' ? { args: [[WINDOW_SECONDS, 0]] } : {}),
              } as Parameters<typeof encodeFunctionData<typeof ABI>>[0]),
            },
            block.number,
          ],
        }))
      );
      const response = await fetchBoundedJson(evidence, {
        identity: 'twap-pools-' + chainId,
        endpoint,
        body: calls,
        retry429: false,
        timeoutMs: 7000,
      });
      if (!Array.isArray(response) || response.length !== calls.length)
        throw new Error('Invalid pool batch');
      const byId = new Map(response.map((item: { id?: unknown }) => [item.id, item]));
      const rows: ForwardOnlyFeedRow[] = [];
      for (const [index, pool] of pools.entries()) {
        try {
          const read = (functionName: (typeof methods)[number]) => {
            const id = index + '-' + functionName;
            const result = rpcResult(byId.get(id), id);
            if (!hexValue(result)) throw new Error('Invalid pool value');
            return decodeFunctionResult({ abi: ABI, functionName, data: result });
          };
          const token0 = read('token0') as string;
          const token1 = read('token1') as string;
          const factory = read('factory') as string;
          const fee = read('fee') as number;
          const liquidity = read('liquidity') as bigint;
          const [ticks, secondsPerLiquidity] = read('observe') as unknown as readonly [
            readonly bigint[],
            readonly bigint[],
          ];
          if (
            token0.toLowerCase() !== pool.token0 ||
            token1.toLowerCase() !== pool.token1 ||
            factory.toLowerCase() !== pool.factory ||
            fee !== pool.fee ||
            liquidity <= 0n ||
            secondsPerLiquidity.length !== 2
          )
            continue;
          const liquidityDelta = BigInt.asUintN(
            160,
            secondsPerLiquidity[1] - secondsPerLiquidity[0]
          );
          if (liquidityDelta === 0n) continue;
          const harmonicLiquidity = (BigInt(WINDOW_SECONDS) << 128n) / liquidityDelta;
          const rateE8 = computeTwapRateE8(
            ticks,
            pool.decimals0,
            pool.decimals1,
            pool.baseIsToken0
          );
          if (!rateE8 || harmonicLiquidity <= 0n) continue;
          rows.push({
            providerId: 'twap-token',
            networkId: 'evm:' + chainId,
            naturalKey: pool.address,
            projection: {
              provider: 'twap-token',
              symbol: pool.symbol,
              chain_id: chainId,
              address: pool.address,
              name: 'V3 pool ' + pool.symbol,
              decimals: 8,
              category: 'reference-rate',
              is_active: true,
              source: 'dex-v3-pool-twap',
              metadata: {
                quoteType: 'market-rate',
                countsAsIndependentPrice: false,
                rateE8,
                usdBaseSymbol: pool.usdBaseSymbol,
                token0: pool.token0,
                token1: pool.token1,
                factory: pool.factory,
                fee: pool.fee,
                windowSeconds: WINDOW_SECONDS,
                blockNumber: block.number,
                blockTimeUtc: new Date(blockMs).toISOString(),
                liquidityRaw: liquidity.toString(),
                harmonicLiquidityRaw: harmonicLiquidity.toString(),
              },
            },
          });
        } catch {
          // An unavailable pool does not invalidate other pools in the same batch.
        }
      }
      return rows;
    } catch {
      // Try at most one alternate endpoint.
    }
  }
  return [];
}

export async function collectTwapTokenForwardOnlyFeedRegistrySnapshot(
  options: { nowMs?: number } = {}
): Promise<ForwardOnlyFeedSourceResult> {
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('Invalid TWAP clock');
  const evidence = new EvidenceBundle();
  const activeRows: ForwardOnlyFeedRow[] = [];
  for (const chainId of [56, 1]) {
    activeRows.push(
      ...(await readChain(
        evidence,
        chainId,
        POOLS.filter((pool) => pool.chainId === chainId),
        nowMs
      ))
    );
  }
  const activeKeys = new Set(activeRows.map((row) => row.naturalKey));
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = POOLS.filter(
    (pool) => !activeKeys.has(pool.address)
  ).map((pool) => ({
    providerId: 'twap-token',
    networkId: 'evm:' + pool.chainId,
    naturalKey: pool.address,
    reasonCode: 'source_unavailable_or_unusable',
  }));
  const observedAtUtc = new Date(Date.now()).toISOString();
  return {
    providerId: 'twap-token',
    activeRows,
    excludedCandidates,
    observations: [],
    evidence: {
      providerId: 'twap-token',
      state: 'complete',
      sourceIdentity: SOURCE_IDENTITY,
      sourceRevision: 'reviewed-v3-pools-v1',
      observedAtUtc,
      sourceCutoffUtc: observedAtUtc,
      candidateCount: POOLS.length,
      responseBytes: evidence.encode(),
    },
  };
}

/** Attach USD valuations only when the same-chain quote has a fresh Chainlink price. */
export function attachTwapUsdReferences(
  rows: ForwardOnlyFeedRow[],
  observations: readonly Omit<FeedPriceObservation, 'registryVersion'>[],
  nowMs: number
): void {
  for (const row of rows) {
    if (row.providerId !== 'twap-token') continue;
    const metadata = row.projection.metadata as Record<string, unknown>;
    if (
      typeof metadata.usdBaseSymbol !== 'string' ||
      typeof metadata.rateE8 !== 'string' ||
      typeof metadata.blockTimeUtc !== 'string'
    )
      continue;
    const blockMs = Date.parse(metadata.blockTimeUtc);
    if (!Number.isFinite(blockMs) || blockMs > nowMs || nowMs - blockMs > MAX_BLOCK_AGE_MS)
      continue;
    const base = observations.find(
      (observation) =>
        observation.providerId === 'chainlink' &&
        observation.networkId === row.networkId &&
        observation.symbol === metadata.usdBaseSymbol + '/USD' &&
        observation.sourceTimestampMs <= nowMs &&
        nowMs - observation.sourceTimestampMs <= observation.ttlMs
    );
    if (!base || !/^[1-9][0-9]*$/.test(base.priceE8) || !/^[1-9][0-9]*$/.test(metadata.rateE8))
      continue;
    const priceE8 = (BigInt(metadata.rateE8) * BigInt(base.priceE8)) / 100_000_000n;
    if (priceE8 <= 0n || priceE8.toString().length > 78) continue;
    const symbol = String(row.projection.symbol).split('/')[0];
    row.projection = {
      ...row.projection,
      metadata: {
        ...metadata,
        derivedUsdReference: {
          kind: 'market-rate-derived',
          symbol: symbol + '/USD',
          priceE8: priceE8.toString(),
          countsAsIndependentPrice: false,
          baseFeedKey: base.naturalKey,
          baseUpdatedAtUtc: new Date(base.sourceTimestampMs).toISOString(),
          validUntilUtc: new Date(
            Math.min(blockMs + MAX_BLOCK_AGE_MS, base.sourceTimestampMs + base.ttlMs)
          ).toISOString(),
        },
      },
    };
  }
}
