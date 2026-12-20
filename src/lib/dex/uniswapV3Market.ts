import {
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  isAddress,
  keccak256,
  parseAbi,
} from 'viem';

import { CHAINLINK_RPC_CONFIG } from '@/lib/oracles/services/chainlinkDataSources/rpcConfig';

/** Bounded JSON-RPC retry budget for transient public-endpoint failures. */
const RPC_MAX_ATTEMPTS = 5;
const RPC_RETRY_BASE_DELAY_MS = 200;
/** Public endpoints (e.g. Robinhood Chain) rate-limit bursts with HTTP 429. */
const RPC_RATE_LIMIT_BACKOFF_MS = 2_000;
/** Pace serialized requests so a snapshot fan-out stays under the rate limit. */
const RPC_MIN_REQUEST_SPACING_MS = 300;
const RPC_SPACING_JITTER_MS = 200;

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

export type UniswapV3Hex = `0x${string}`;
/**
 * Protocols whose reviewed pools expose the canonical Uniswap V3 pool and
 * quoter interfaces.  This is deliberately a protocol label, not an ABI
 * inference: every non-Uniswap deployment still needs its own identity pins.
 */
export type UniswapV3CompatibleVenue = 'uniswap-v3' | 'pancakeswap-v3' | 'hyperswap-v3';

/**
 * The direction of an exact-input quote inside one reviewed pool. Forward
 * quotes sell token0 for token1; reverse quotes sell token1 for token0. The
 * pool itself is unchanged — only the quoted side of the same reviewed pair.
 */
export type UniswapV3QuoteDirection = 'token0-to-token1' | 'token1-to-token0';

export interface UniswapV3MarketToken {
  address: UniswapV3Hex;
  symbol: string;
  decimals: number;
}

/**
 * Runtime bytecode pins for a reviewed V3 deployment.  A shared ABI is not
 * sufficient provenance: forks can retain the ABI while replacing the
 * implementation or periphery contracts.
 */
export interface UniswapV3CodeIdentity {
  factory: UniswapV3Hex;
  quoterV2: UniswapV3Hex;
  pool: UniswapV3Hex;
}

/**
 * Reviewed configuration for one Uniswap V3 pool on one EVM network.
 *
 * This is deliberately a market-evidence profile rather than an oracle
 * configuration. A profile pins the contracts and pool that a caller asks
 * Insight to observe; it never claims one venue is a fair-price oracle.
 */
export interface UniswapV3MarketProfile {
  id: string;
  chainId: number;
  venue: UniswapV3CompatibleVenue;
  market: string;
  factory: UniswapV3Hex;
  quoterV2: UniswapV3Hex;
  pool: UniswapV3Hex;
  /** Optional for legacy profiles; mandatory for new allowlisted integrations. */
  codeIdentity?: UniswapV3CodeIdentity;
  token0: UniswapV3MarketToken;
  token1: UniswapV3MarketToken;
  feeTier: number;
  twapWindowSeconds: number;
  /** Exact-input quote ladder expressed in whole token0 units. */
  quoteAmountsToken0?: readonly number[];
  /**
   * Exact-input quote ladder expressed in token0 base units.  This is used by
   * the pre-trade path, where rounding an intended amount to a whole token
   * would make the evidence describe a different trade.  It is deliberately
   * not accepted at an HTTP boundary: reviewed callers construct it only after
   * strict decimal parsing.
   */
  quoteAmountsToken0Raw?: readonly bigint[];
  /**
   * Exact-input quote ladder expressed in token1 base units, quoting token1 →
   * token0. Same trust boundary as `quoteAmountsToken0Raw`: internal reviewed
   * callers only, mutually exclusive with the token0 ladders.
   */
  quoteAmountsToken1Raw?: readonly bigint[];
  /** Independently configured HTTPS JSON-RPC endpoints for this network. */
  rpcEndpoints: readonly string[];
  /** Maximum permitted age of the block that supplies a live observation. */
  maxSourceAgeSeconds: number;
  /** Short cache for equivalent live evidence requests. */
  cacheTtlMs: number;
}

/**
 * Explicit, block-replayable profiles admitted for Telegram quote-only routes.
 * Token order follows the pool's canonical sort order, never the marketing
 * pair name; no profile here may be substituted or silently reversed.
 */
export const REVIEWED_UNISWAP_V3_PUBLIC_PROFILE_IDS = [
  'ethereum-uniswap-v3-usdc-weth-3000',
  'ethereum-uniswap-v3-usdc-usdt-100',
  'arbitrum-uniswap-v3-weth-usdc-500',
  'base-uniswap-v3-usdc-cbbtc-500',
  'robinhood-uniswap-v3-weth-usdg-100',
] as const;

export type ReviewedUniswapV3PublicProfileId =
  (typeof REVIEWED_UNISWAP_V3_PUBLIC_PROFILE_IDS)[number];

const ETHEREUM_UNISWAP_V3_FACTORY = '0x1f98431c8ad98523631ae4a59f267346ea31f984' as const;
const ETHEREUM_UNISWAP_V3_QUOTER_V2 = '0x61fFE014bA17989E743c5F6cB21fF9697530B21e' as const;
const ARBITRUM_UNISWAP_V3_FACTORY = ETHEREUM_UNISWAP_V3_FACTORY;
const ARBITRUM_UNISWAP_V3_QUOTER_V2 = ETHEREUM_UNISWAP_V3_QUOTER_V2;
const BASE_UNISWAP_V3_FACTORY = '0x33128a8fC17869897dcE68Ed026d694621f6FDfD' as const;
const BASE_UNISWAP_V3_QUOTER_V2 = '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a' as const;
const ROBINHOOD_CHAIN_ID = 4663;
const ROBINHOOD_UNISWAP_V3_FACTORY = '0x1f7d7550b1b028f7571e69a784071f0205fd2efa' as const;
const ROBINHOOD_UNISWAP_V3_QUOTER_V2 = '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7' as const;

const ETHEREUM_UNISWAP_V3_CODE_IDENTITY = {
  factory: '0x4d7b8525cd5d14343fa67a732fba5b24cddba11620ca88392f4ec6c52f91fd69',
  quoterV2: '0x06148f47d0f41a68d3bc970030a7150e5d608cfbc28d372440a2e41ce543d92b',
} as const;
const UNISWAP_V3_ARBITRUM_CODE_IDENTITY = {
  factory: '0x4d7b8525cd5d14343fa67a732fba5b24cddba11620ca88392f4ec6c52f91fd69',
  quoterV2: '0xd8162b13ba57ce21a146063b10658bda0a3fd15c99f768c86283fce6640858a5',
} as const;
const UNISWAP_V3_BASE_CODE_IDENTITY = {
  factory: '0x95707a4ac71f20181a63ef7d180e3c625be5d20fc8f6f980befa966bad568132',
  quoterV2: '0xceb5b8bc35e09fc64b1c48c6b920e0d2e37d5710e4f3ef214e1a81f75acee51e',
} as const;
const ROBINHOOD_UNISWAP_V3_CODE_IDENTITY = {
  factory: '0xec72b1abd1f2faee020cfea9c646bd8994f9fb389054f6e574f103a895091739',
  quoterV2: '0x3db0868d945e9304c9bc6a8b2181948109ea617647142f3c4083e14393496a28',
} as const;

const ETHEREUM_USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' as const;
const ETHEREUM_WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' as const;
const ETHEREUM_USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7' as const;
const ARBITRUM_WETH = '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1' as const;
const ARBITRUM_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' as const;
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const;
const BASE_CBBTC = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf' as const;
const ROBINHOOD_WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as const;
const ROBINHOOD_USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;

function reviewedRpcEndpoints(chainId: number): string[] {
  return [
    ...new Set(
      (CHAINLINK_RPC_CONFIG[chainId]?.endpoints ?? []).filter((endpoint) => {
        try {
          return new URL(endpoint).protocol === 'https:';
        } catch {
          return false;
        }
      })
    ),
  ];
}

const REVIEWED_UNISWAP_V3_PUBLIC_PROFILES: Record<
  ReviewedUniswapV3PublicProfileId,
  () => UniswapV3MarketProfile
> = {
  'ethereum-uniswap-v3-usdc-weth-3000': () => ({
    id: 'ethereum-uniswap-v3-usdc-weth-3000',
    chainId: 1,
    venue: 'uniswap-v3',
    market: 'USDC/WETH',
    factory: ETHEREUM_UNISWAP_V3_FACTORY,
    quoterV2: ETHEREUM_UNISWAP_V3_QUOTER_V2,
    pool: '0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8',
    codeIdentity: {
      ...ETHEREUM_UNISWAP_V3_CODE_IDENTITY,
      pool: '0xf2b8b58f95b1471751302e520a0e7c410ce9846ed46020be253dbd25fbb6da11',
    },
    token0: { address: ETHEREUM_USDC, symbol: 'USDC', decimals: 6 },
    token1: { address: ETHEREUM_WETH, symbol: 'WETH', decimals: 18 },
    feeTier: 3_000,
    twapWindowSeconds: 1_800,
    quoteAmountsToken0: [1_000, 10_000, 100_000],
    rpcEndpoints: reviewedRpcEndpoints(1),
    maxSourceAgeSeconds: 120,
    cacheTtlMs: 10_000,
  }),
  'ethereum-uniswap-v3-usdc-usdt-100': () => ({
    id: 'ethereum-uniswap-v3-usdc-usdt-100',
    chainId: 1,
    venue: 'uniswap-v3',
    market: 'USDC/USDT',
    factory: ETHEREUM_UNISWAP_V3_FACTORY,
    quoterV2: ETHEREUM_UNISWAP_V3_QUOTER_V2,
    pool: '0x3416cF6C708Da44DB2624D63ea0AAef7113527C6',
    codeIdentity: {
      ...ETHEREUM_UNISWAP_V3_CODE_IDENTITY,
      pool: '0x2ff673bacc60a73fc85c678888296c6bce3de2a9d7475c032fe7aa6e0eacba86',
    },
    token0: { address: ETHEREUM_USDC, symbol: 'USDC', decimals: 6 },
    token1: { address: ETHEREUM_USDT, symbol: 'USDT', decimals: 6 },
    feeTier: 100,
    twapWindowSeconds: 1_800,
    quoteAmountsToken0: [1_000, 10_000, 100_000],
    rpcEndpoints: reviewedRpcEndpoints(1),
    maxSourceAgeSeconds: 120,
    cacheTtlMs: 10_000,
  }),
  'arbitrum-uniswap-v3-weth-usdc-500': () => ({
    id: 'arbitrum-uniswap-v3-weth-usdc-500',
    chainId: 42161,
    venue: 'uniswap-v3',
    market: 'WETH/USDC',
    factory: ARBITRUM_UNISWAP_V3_FACTORY,
    quoterV2: ARBITRUM_UNISWAP_V3_QUOTER_V2,
    pool: '0xC6962004f452bE9203591991D15f6b388e09E8D0',
    codeIdentity: {
      ...UNISWAP_V3_ARBITRUM_CODE_IDENTITY,
      pool: '0xb9d899dac136c1f5179e1987328abb4c9f1ac0abf027ca0ad81750300996af6c',
    },
    token0: { address: ARBITRUM_WETH, symbol: 'WETH', decimals: 18 },
    token1: { address: ARBITRUM_USDC, symbol: 'USDC', decimals: 6 },
    feeTier: 500,
    twapWindowSeconds: 1_800,
    quoteAmountsToken0: [1, 10, 100],
    rpcEndpoints: reviewedRpcEndpoints(42161),
    maxSourceAgeSeconds: 120,
    cacheTtlMs: 10_000,
  }),
  'base-uniswap-v3-usdc-cbbtc-500': () => ({
    id: 'base-uniswap-v3-usdc-cbbtc-500',
    chainId: 8453,
    venue: 'uniswap-v3',
    market: 'USDC/CBBTC',
    factory: BASE_UNISWAP_V3_FACTORY,
    quoterV2: BASE_UNISWAP_V3_QUOTER_V2,
    pool: '0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef',
    codeIdentity: {
      ...UNISWAP_V3_BASE_CODE_IDENTITY,
      pool: '0xee6005c7a98b2bd04deb07f8283a90f61e225b3f005d3014e07f30ba5d14cd78',
    },
    token0: { address: BASE_USDC, symbol: 'USDC', decimals: 6 },
    token1: { address: BASE_CBBTC, symbol: 'CBBTC', decimals: 8 },
    feeTier: 500,
    twapWindowSeconds: 1_800,
    quoteAmountsToken0: [1_000, 10_000, 100_000],
    rpcEndpoints: reviewedRpcEndpoints(8453),
    maxSourceAgeSeconds: 120,
    cacheTtlMs: 10_000,
  }),
  'robinhood-uniswap-v3-weth-usdg-100': () => ({
    id: 'robinhood-uniswap-v3-weth-usdg-100',
    chainId: ROBINHOOD_CHAIN_ID,
    venue: 'uniswap-v3',
    market: 'WETH/USDG',
    factory: ROBINHOOD_UNISWAP_V3_FACTORY,
    quoterV2: ROBINHOOD_UNISWAP_V3_QUOTER_V2,
    pool: '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca',
    codeIdentity: {
      ...ROBINHOOD_UNISWAP_V3_CODE_IDENTITY,
      pool: '0x3298b5dd4e6f115074c526a55ad05a36fd73a0034ac22ec6cbaab32cc9c1e8d2',
    },
    token0: { address: ROBINHOOD_WETH, symbol: 'WETH', decimals: 18 },
    token1: { address: ROBINHOOD_USDG, symbol: 'USDG', decimals: 6 },
    feeTier: 100,
    twapWindowSeconds: 1_800,
    quoteAmountsToken0: [1, 10, 100],
    rpcEndpoints: reviewedRpcEndpoints(ROBINHOOD_CHAIN_ID),
    maxSourceAgeSeconds: 120,
    cacheTtlMs: 10_000,
  }),
};

export function reviewedUniswapV3PublicProfile(
  id: ReviewedUniswapV3PublicProfileId
): UniswapV3MarketProfile {
  const profile = REVIEWED_UNISWAP_V3_PUBLIC_PROFILES[id];
  if (!profile)
    throw new UniswapV3MarketError('Uniswap V3 profile is outside the reviewed allowlist.');
  return profile();
}

export interface UniswapV3MarketBlock {
  number: bigint;
  hash: UniswapV3Hex;
  timestamp: number;
}

export interface UniswapV3RawLog {
  address: UniswapV3Hex;
  blockHash: UniswapV3Hex;
  blockNumber: bigint;
  data: UniswapV3Hex;
  logIndex: bigint;
  topics: UniswapV3Hex[];
  transactionHash: UniswapV3Hex;
}

export interface UniswapV3MarketQuote {
  direction: UniswapV3QuoteDirection;
  amountIn: number;
  amountInRaw: string;
  amountOut: number;
  amountOutRaw: string;
  /** Forward quotes: token1 received per token0 submitted. */
  effectiveToken1PerToken0?: number;
  /** Reverse quotes: token0 received per token1 submitted. */
  effectiveToken0PerToken1?: number;
  initializedTicksCrossed: number;
  priceImpactBps: number;
}

export interface UniswapV3MarketSnapshot {
  source: 'dex-market';
  venue: UniswapV3CompatibleVenue;
  chainId: number;
  market: string;
  sourceFreshnessSeconds: number;
  observedAt: string;
  block: {
    number: string;
    hash: UniswapV3Hex;
    timestamp: string;
  };
  contracts: {
    factory: UniswapV3Hex;
    quoterV2: UniswapV3Hex;
    pool: UniswapV3Hex;
    token0: UniswapV3Hex;
    token1: UniswapV3Hex;
    feeTier: number;
    /** Runtime identities re-verified at the pinned block when configured. */
    codeIdentity?: UniswapV3CodeIdentity;
  };
  spot: {
    tick: number;
    token1PerToken0: number;
  };
  twap: {
    windowSeconds: number;
    tick: number;
    token1PerToken0: number;
    deviationBpsFromSpot: number;
  };
  activeLiquidityRaw: string;
  poolBalances: {
    token0Raw: string;
    token0: number;
    token1Raw: string;
    token1: number;
  };
  quotes: UniswapV3MarketQuote[];
}

export class UniswapV3MarketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UniswapV3MarketError';
  }
}

const FACTORY_ABI = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const POOL_ABI = parseAbi([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
]);
const ERC20_ABI = parseAbi(['function balanceOf(address) view returns (uint256)']);
const QUOTER_ABI = parseAbi([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
]);
const MAX_UINT24 = 2 ** 24 - 1;
const MAX_UINT32 = 2 ** 32 - 1;

type RpcRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RpcRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asHex(value: unknown, field: string): UniswapV3Hex {
  if (typeof value !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) {
    throw new UniswapV3MarketError(`Uniswap V3 RPC returned an invalid ${field}.`);
  }
  return value as UniswapV3Hex;
}

function asHexQuantity(value: unknown, field: string): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new UniswapV3MarketError(`Uniswap V3 RPC returned an invalid ${field}.`);
  }
  try {
    return BigInt(value);
  } catch {
    throw new UniswapV3MarketError(`Uniswap V3 RPC returned an invalid ${field}.`);
  }
}

function isSafePositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** Validate every runtime-controlled boundary in a reviewed profile. */
export function assertUniswapV3MarketProfile(profile: UniswapV3MarketProfile): void {
  if (!profile.id || !profile.market || !isSafePositiveInteger(profile.chainId)) {
    throw new UniswapV3MarketError('Uniswap V3 market profile has invalid identity metadata.');
  }
  if (
    profile.venue !== 'uniswap-v3' &&
    profile.venue !== 'pancakeswap-v3' &&
    profile.venue !== 'hyperswap-v3'
  ) {
    throw new UniswapV3MarketError('Uniswap V3 market profile has an unsupported venue.');
  }
  for (const [label, address] of [
    ['factory', profile.factory],
    ['quoterV2', profile.quoterV2],
    ['pool', profile.pool],
    ['token0', profile.token0.address],
    ['token1', profile.token1.address],
  ] as const) {
    if (!isAddress(address)) {
      throw new UniswapV3MarketError(`Uniswap V3 market profile has an invalid ${label} address.`);
    }
  }
  if (profile.token0.address.toLowerCase() === profile.token1.address.toLowerCase()) {
    throw new UniswapV3MarketError('Uniswap V3 market profile reuses one token address.');
  }
  if (
    !profile.token0.symbol ||
    !profile.token1.symbol ||
    !Number.isSafeInteger(profile.token0.decimals) ||
    !Number.isSafeInteger(profile.token1.decimals) ||
    profile.token0.decimals < 0 ||
    profile.token0.decimals > 36 ||
    profile.token1.decimals < 0 ||
    profile.token1.decimals > 36
  ) {
    throw new UniswapV3MarketError('Uniswap V3 market profile has invalid token metadata.');
  }
  if (
    !isSafePositiveInteger(profile.feeTier) ||
    profile.feeTier > MAX_UINT24 ||
    !isSafePositiveInteger(profile.twapWindowSeconds) ||
    profile.twapWindowSeconds > MAX_UINT32 ||
    !isSafePositiveInteger(profile.maxSourceAgeSeconds) ||
    !isSafePositiveInteger(profile.cacheTtlMs) ||
    ((!profile.quoteAmountsToken0 || profile.quoteAmountsToken0.length === 0) &&
      (!profile.quoteAmountsToken0Raw || profile.quoteAmountsToken0Raw.length === 0) &&
      (!profile.quoteAmountsToken1Raw || profile.quoteAmountsToken1Raw.length === 0)) ||
    (profile.quoteAmountsToken0 !== undefined &&
      (profile.quoteAmountsToken0Raw !== undefined ||
        profile.quoteAmountsToken1Raw !== undefined)) ||
    (profile.quoteAmountsToken0Raw !== undefined && profile.quoteAmountsToken1Raw !== undefined) ||
    (profile.quoteAmountsToken0 !== undefined &&
      profile.quoteAmountsToken0.some(
        (amount, index) =>
          !Number.isSafeInteger(amount) ||
          amount <= 0 ||
          (index > 0 && amount <= profile.quoteAmountsToken0![index - 1]!)
      )) ||
    (profile.quoteAmountsToken0Raw !== undefined &&
      profile.quoteAmountsToken0Raw.some(
        (amount, index) =>
          amount <= 0n || (index > 0 && amount <= profile.quoteAmountsToken0Raw![index - 1]!)
      )) ||
    (profile.quoteAmountsToken1Raw !== undefined &&
      profile.quoteAmountsToken1Raw.some(
        (amount, index) =>
          amount <= 0n || (index > 0 && amount <= profile.quoteAmountsToken1Raw![index - 1]!)
      ))
  ) {
    throw new UniswapV3MarketError('Uniswap V3 market profile has invalid numeric configuration.');
  }
  if (
    profile.codeIdentity &&
    Object.values(profile.codeIdentity).some((hash) => !/^0x[0-9a-fA-F]{64}$/.test(hash))
  ) {
    throw new UniswapV3MarketError('Uniswap V3 market profile has an invalid code identity.');
  }
  if (
    profile.rpcEndpoints.length === 0 ||
    profile.rpcEndpoints.some((endpoint) => {
      try {
        return new URL(endpoint).protocol !== 'https:';
      } catch {
        return true;
      }
    })
  ) {
    throw new UniswapV3MarketError('Uniswap V3 market profile has no valid HTTPS RPC endpoint.');
  }
}

interface PendingRpcCall {
  id: number;
  method: string;
  params: unknown[];
  signal?: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

/** Minimal validated JSON-RPC reader reusable by reviewed EVM market profiles. */
export class UniswapV3MarketRpcClient {
  private readonly endpoints: readonly string[];
  /** Calls issued in the same tick, coalesced into one JSON-RPC batch POST. */
  private pending: PendingRpcCall[] = [];
  private nextId = 1;
  private flushScheduled = false;
  /** Serializes the single-request path (batch fallback and lone calls). */
  private singleQueue: Promise<void> = Promise.resolve();
  /** Earliest time a single request may hit the endpoint after a 429. */
  private cooldownUntil = 0;

  constructor(
    private readonly chainId: number,
    endpoints: readonly string[]
  ) {
    this.endpoints = endpoints;
  }

  private request(method: string, params: unknown[], signal?: AbortSignal): Promise<unknown> {
    if (this.endpoints.length === 0) {
      return Promise.reject(new UniswapV3MarketError('No Uniswap V3 RPC endpoint is configured.'));
    }
    return new Promise<unknown>((resolve, reject) => {
      this.pending.push({ id: this.nextId++, method, params, signal, resolve, reject });
      if (!this.flushScheduled) {
        this.flushScheduled = true;
        // All calls started synchronously in a snapshot's Promise.all land in
        // the same microtask, so one HTTP request carries the whole fan-out.
        queueMicrotask(() => void this.flushPending());
      }
    });
  }

  private async flushPending(): Promise<void> {
    this.flushScheduled = false;
    const batch = this.pending;
    this.pending = [];
    if (batch.length === 0) return;

    if (batch.length === 1) {
      const only = batch[0]!;
      try {
        only.resolve(await this.serializedOnce(only.method, only.params, only.signal));
      } catch (error) {
        only.reject(error);
      }
      return;
    }

    const payload = batch.map((call) => ({
      jsonrpc: '2.0',
      id: call.id,
      method: call.method,
      params: call.params,
    }));
    const results = await this.requestBatch(payload, batch[0]!.signal);
    if (results) {
      for (const call of batch) {
        const result = results.get(call.id);
        if (result !== undefined) call.resolve(result);
        else call.reject(new UniswapV3MarketError(`Uniswap V3 RPC ${call.method} is unavailable.`));
      }
      return;
    }

    // Batch not supported (e.g. rejected body or partial results): fall back
    // to the paced single-request path so behavior stays fail-closed.
    await Promise.all(
      batch.map(async (call) => {
        try {
          call.resolve(await this.serializedOnce(call.method, call.params, call.signal));
        } catch (error) {
          call.reject(error);
        }
      })
    );
  }

  private async serializedOnce(
    method: string,
    params: unknown[],
    signal?: AbortSignal
  ): Promise<unknown> {
    const run = this.singleQueue.then(() => this.requestOnce(method, params, signal));
    this.singleQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async requestOnce(
    method: string,
    params: unknown[],
    signal?: AbortSignal
  ): Promise<unknown> {
    // Pace serialized requests and honor any cooldown set by a prior 429 so a
    // snapshot fan-out stays below the public endpoint's rate limit. An
    // already-aborted signal makes delayWithSignal resolve at once, so the
    // bridged fetch below still sees it.
    const gap = RPC_MIN_REQUEST_SPACING_MS + Math.floor(Math.random() * RPC_SPACING_JITTER_MS);
    await delayWithSignal(gap, signal);
    const cooldownMs = this.cooldownUntil - Date.now();
    if (cooldownMs > 0) await delayWithSignal(cooldownMs, signal);

    let sawRateLimit = false;
    for (let attempt = 0; attempt < RPC_MAX_ATTEMPTS; attempt += 1) {
      for (const endpoint of this.endpoints) {
        const timeout = new AbortController();
        const timeoutId = setTimeout(() => timeout.abort(), 8_000);
        // Bridge an optional caller signal manually instead of AbortSignal.any:
        // the deployed runtime does not consistently expose AbortSignal.any, and
        // swallowing its construction error would misreport every RPC as down.
        let releaseCallerSignal: (() => void) | undefined;
        if (signal) {
          if (signal.aborted) timeout.abort();
          else {
            const onAbort = () => timeout.abort();
            signal.addEventListener('abort', onAbort, { once: true });
            releaseCallerSignal = () => signal.removeEventListener('abort', onAbort);
          }
        }
        try {
          const response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal: timeout.signal,
          });
          if (response.status === 429) {
            sawRateLimit = true;
            // A 429 means the endpoint is actively throttling this client.
            // Hold every queued request off until the bucket has had time to
            // refill, then let this call retry after the same pause.
            const pause = RPC_RATE_LIMIT_BACKOFF_MS * (attempt + 1);
            this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + pause);
            continue;
          }
          if (!response.ok) continue;
          const body: unknown = await response.json();
          if (!isRecord(body) || !('result' in body) || body.error !== undefined) continue;
          return body.result;
        } catch {
          // Try the next independently configured endpoint. Provider-specific
          // errors and URLs may include credentials and never reach callers.
        } finally {
          clearTimeout(timeoutId);
          releaseCallerSignal?.();
        }
      }
      if (signal?.aborted || attempt === RPC_MAX_ATTEMPTS - 1) break;
      // HTTP 429 is an explicit "slow down": use a longer, jittered backoff so
      // retries from separate queued calls do not re-collide in lockstep.
      const base = sawRateLimit ? RPC_RATE_LIMIT_BACKOFF_MS : RPC_RETRY_BASE_DELAY_MS;
      const jitter = Math.floor(Math.random() * base);
      await delayWithSignal(base * (attempt + 1) + jitter, signal);
    }
    throw new UniswapV3MarketError(`Uniswap V3 RPC ${method} is unavailable.`);
  }

  /**
   * Send a JSON-RPC batch and return results keyed by request id, or null when
   * the endpoint does not support batching (non-array body, HTTP error, or a
   * partial response). Partial results are rejected as a whole so the caller
   * can fall back to the single-request path rather than mixing provenance.
   */
  private async requestBatch(
    payload: Array<Record<string, unknown>>,
    signal?: AbortSignal
  ): Promise<Map<number, unknown> | null> {
    for (const endpoint of this.endpoints) {
      const timeout = new AbortController();
      const timeoutId = setTimeout(() => timeout.abort(), 15_000);
      let releaseCallerSignal: (() => void) | undefined;
      if (signal) {
        if (signal.aborted) timeout.abort();
        else {
          const onAbort = () => timeout.abort();
          signal.addEventListener('abort', onAbort, { once: true });
          releaseCallerSignal = () => signal.removeEventListener('abort', onAbort);
        }
      }
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: timeout.signal,
        });
        if (!response.ok) continue;
        const body: unknown = await response.json();
        if (!Array.isArray(body) || body.length !== payload.length) continue;
        const results = new Map<number, unknown>();
        let complete = true;
        for (const item of body) {
          if (
            !isRecord(item) ||
            typeof item.id !== 'number' ||
            !('result' in item) ||
            item.error !== undefined
          ) {
            complete = false;
            break;
          }
          results.set(item.id, item.result);
        }
        if (complete && results.size === payload.length) return results;
      } catch {
        // Try the next independently configured endpoint.
      } finally {
        clearTimeout(timeoutId);
        releaseCallerSignal?.();
      }
    }
    return null;
  }

  async getChainId(signal?: AbortSignal): Promise<number> {
    const chainId = asHexQuantity(await this.request('eth_chainId', [], signal), 'chain ID');
    if (chainId !== BigInt(this.chainId)) {
      throw new UniswapV3MarketError('Uniswap V3 RPC returned an unexpected chain ID.');
    }
    return Number(chainId);
  }

  async getBlockNumber(signal?: AbortSignal): Promise<bigint> {
    await this.getChainId(signal);
    return asHexQuantity(await this.request('eth_blockNumber', [], signal), 'block number');
  }

  async getBlock(blockNumber: bigint, signal?: AbortSignal): Promise<UniswapV3MarketBlock> {
    const raw = await this.request(
      'eth_getBlockByNumber',
      [`0x${blockNumber.toString(16)}`, false],
      signal
    );
    if (!isRecord(raw)) throw new UniswapV3MarketError('Uniswap V3 RPC returned an invalid block.');
    const number = asHexQuantity(raw.number, 'block number');
    const timestamp = asHexQuantity(raw.timestamp, 'block timestamp');
    const hash = asHex(raw.hash, 'block hash');
    if (
      number !== blockNumber ||
      timestamp > BigInt(Number.MAX_SAFE_INTEGER) ||
      !/^0x[0-9a-fA-F]{64}$/.test(hash)
    ) {
      throw new UniswapV3MarketError('Uniswap V3 RPC returned an inconsistent block.');
    }
    return { number, hash, timestamp: Number(timestamp) };
  }

  async call(
    to: UniswapV3Hex,
    data: UniswapV3Hex,
    blockNumber: bigint,
    signal?: AbortSignal
  ): Promise<UniswapV3Hex> {
    return asHex(
      await this.request('eth_call', [{ to, data }, `0x${blockNumber.toString(16)}`], signal),
      'contract call result'
    );
  }

  /**
   * Return runtime code at a pinned block. Reviewed transaction-preparation
   * paths use this to reject a target whose bytecode no longer matches the
   * deployed contract they were audited against.
   */
  async getCode(
    address: UniswapV3Hex,
    blockNumber: bigint,
    signal?: AbortSignal
  ): Promise<UniswapV3Hex> {
    return asHex(
      await this.request('eth_getCode', [address, `0x${blockNumber.toString(16)}`], signal),
      'contract runtime code'
    );
  }

  /**
   * Read one storage slot at a pinned block.  A small number of reviewed
   * integrations use EIP-1967 proxies, where pinning only the proxy shell
   * would not identify the code that actually processes an order or quote.
   */
  async getStorageAt(
    address: UniswapV3Hex,
    slot: UniswapV3Hex,
    blockNumber: bigint,
    signal?: AbortSignal
  ): Promise<UniswapV3Hex> {
    return asHex(
      await this.request(
        'eth_getStorageAt',
        [address, slot, `0x${blockNumber.toString(16)}`],
        signal
      ),
      'contract storage value'
    );
  }

  async getLogs(
    input: { address: UniswapV3Hex; topic0: UniswapV3Hex; fromBlock: bigint; toBlock: bigint },
    signal?: AbortSignal
  ): Promise<UniswapV3RawLog[]> {
    const raw = await this.request(
      'eth_getLogs',
      [
        {
          address: input.address,
          topics: [input.topic0],
          fromBlock: `0x${input.fromBlock.toString(16)}`,
          toBlock: `0x${input.toBlock.toString(16)}`,
        },
      ],
      signal
    );
    if (!Array.isArray(raw))
      throw new UniswapV3MarketError('Uniswap V3 RPC returned invalid logs.');

    return raw.map((item) => {
      if (!isRecord(item) || !Array.isArray(item.topics)) {
        throw new UniswapV3MarketError('Uniswap V3 RPC returned an invalid log.');
      }
      return {
        address: asHex(item.address, 'log address'),
        blockHash: asHex(item.blockHash, 'log block hash'),
        blockNumber: asHexQuantity(item.blockNumber, 'log block number'),
        data: asHex(item.data, 'log data'),
        logIndex: asHexQuantity(item.logIndex, 'log index'),
        topics: item.topics.map((topic) => asHex(topic, 'log topic')),
        transactionHash: asHex(item.transactionHash, 'log transaction hash'),
      };
    });
  }
}

function encodeGetPool(profile: UniswapV3MarketProfile): UniswapV3Hex {
  return encodeFunctionData({
    abi: FACTORY_ABI,
    functionName: 'getPool',
    args: [profile.token0.address, profile.token1.address, profile.feeTier],
  });
}

function encodePoolCall(
  functionName: 'token0' | 'token1' | 'fee' | 'liquidity' | 'slot0'
): UniswapV3Hex {
  return encodeFunctionData({ abi: POOL_ABI, functionName });
}

function encodeObserve(profile: UniswapV3MarketProfile): UniswapV3Hex {
  return encodeFunctionData({
    abi: POOL_ABI,
    functionName: 'observe',
    args: [[profile.twapWindowSeconds, 0]],
  });
}

function encodeBalanceOf(owner: UniswapV3Hex): UniswapV3Hex {
  return encodeFunctionData({ abi: ERC20_ABI, functionName: 'balanceOf', args: [owner] });
}

function encodeQuote(
  profile: UniswapV3MarketProfile,
  amountIn: bigint,
  direction: UniswapV3QuoteDirection
): UniswapV3Hex {
  return encodeFunctionData({
    abi: QUOTER_ABI,
    functionName: 'quoteExactInputSingle',
    args: [
      {
        tokenIn: direction === 'token0-to-token1' ? profile.token0.address : profile.token1.address,
        tokenOut:
          direction === 'token0-to-token1' ? profile.token1.address : profile.token0.address,
        amountIn,
        fee: profile.feeTier,
        sqrtPriceLimitX96: 0n,
      },
    ],
  });
}

function decodeAddressResult(
  data: UniswapV3Hex,
  abi: typeof FACTORY_ABI | typeof POOL_ABI,
  functionName: string
): UniswapV3Hex {
  const result = decodeFunctionResult({ abi, functionName: functionName as never, data });
  const address = String(result);
  if (!isAddress(address))
    throw new UniswapV3MarketError('Uniswap V3 contract returned an invalid address.');
  return getAddress(address) as UniswapV3Hex;
}

function decodeUintResult(
  data: UniswapV3Hex,
  abi: typeof POOL_ABI | typeof ERC20_ABI,
  functionName: string
): bigint {
  const result = decodeFunctionResult({ abi, functionName: functionName as never, data });
  if (typeof result === 'number') {
    if (!Number.isSafeInteger(result) || result < 0) {
      throw new UniswapV3MarketError('Uniswap V3 contract returned an invalid unsigned value.');
    }
    return BigInt(result);
  }
  if (typeof result !== 'bigint' || result < 0n) {
    throw new UniswapV3MarketError('Uniswap V3 contract returned an invalid unsigned value.');
  }
  return result;
}

function floorDivide(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error('denominator must be positive');
  const quotient = numerator / denominator;
  return numerator < 0n && numerator % denominator !== 0n ? quotient - 1n : quotient;
}

/** Uniswap arithmetic-mean ticks use floor division for negative values. */
export function uniswapV3ArithmeticMeanTick(
  olderCumulative: bigint,
  currentCumulative: bigint,
  windowSeconds: number
): number {
  if (!Number.isSafeInteger(windowSeconds) || windowSeconds <= 0) {
    throw new UniswapV3MarketError('Uniswap V3 pool returned an invalid TWAP window.');
  }
  const tick = Number(floorDivide(currentCumulative - olderCumulative, BigInt(windowSeconds)));
  if (!Number.isSafeInteger(tick) || tick < -887_272 || tick > 887_272) {
    throw new UniswapV3MarketError('Uniswap V3 pool returned an invalid TWAP tick.');
  }
  return tick;
}

/** Return token1 units per token0 unit for a Uniswap V3 tick. */
export function uniswapV3Token1PerToken0FromTick(
  tick: number,
  token0Decimals: number,
  token1Decimals: number
): number {
  if (!Number.isInteger(tick) || tick < -887_272 || tick > 887_272) {
    throw new UniswapV3MarketError('Uniswap V3 pool returned an invalid tick.');
  }
  const price = Math.pow(1.0001, tick) * 10 ** (token0Decimals - token1Decimals);
  if (!Number.isFinite(price) || price <= 0) {
    throw new UniswapV3MarketError('Uniswap V3 pool returned an invalid price.');
  }
  return price;
}

function unitsToNumber(raw: bigint, decimals: number): number {
  const value = Number(raw) / 10 ** decimals;
  if (!Number.isFinite(value) || value < 0) {
    throw new UniswapV3MarketError('Uniswap V3 contract returned an out-of-range balance.');
  }
  return value;
}

function boundedBps(numerator: number, denominator: number): number {
  const value = (numerator / denominator) * 10_000;
  if (!Number.isFinite(value) || value < 0 || value > 1_000_000) {
    throw new UniswapV3MarketError('Uniswap V3 quote returned an invalid price impact.');
  }
  return value;
}

async function fetchSnapshot(
  profile: UniswapV3MarketProfile,
  rpc: UniswapV3MarketRpcClient,
  nowMs: number,
  signal?: AbortSignal
): Promise<UniswapV3MarketSnapshot> {
  const blockNumber = await rpc.getBlockNumber(signal);
  const block = await rpc.getBlock(blockNumber, signal);
  const blockTag = block.number;
  const direction: UniswapV3QuoteDirection =
    profile.quoteAmountsToken1Raw !== undefined ? 'token1-to-token0' : 'token0-to-token1';
  const quoteInputs =
    profile.quoteAmountsToken1Raw ??
    profile.quoteAmountsToken0Raw ??
    profile.quoteAmountsToken0!.map(
      (amount) => BigInt(amount) * 10n ** BigInt(profile.token0.decimals)
    );
  const [marketReads, quoteData, runtimeCodes] = await Promise.all([
    Promise.all([
      rpc.call(profile.factory, encodeGetPool(profile), blockTag, signal),
      rpc.call(profile.pool, encodePoolCall('token0'), blockTag, signal),
      rpc.call(profile.pool, encodePoolCall('token1'), blockTag, signal),
      rpc.call(profile.pool, encodePoolCall('fee'), blockTag, signal),
      rpc.call(profile.pool, encodePoolCall('liquidity'), blockTag, signal),
      rpc.call(profile.pool, encodePoolCall('slot0'), blockTag, signal),
      rpc.call(profile.pool, encodeObserve(profile), blockTag, signal),
      rpc.call(profile.token0.address, encodeBalanceOf(profile.pool), blockTag, signal),
      rpc.call(profile.token1.address, encodeBalanceOf(profile.pool), blockTag, signal),
    ]),
    Promise.all(
      quoteInputs.map((amount) =>
        rpc.call(profile.quoterV2, encodeQuote(profile, amount, direction), blockTag, signal)
      )
    ),
    profile.codeIdentity
      ? Promise.all([
          rpc.getCode(profile.factory, blockTag, signal),
          rpc.getCode(profile.quoterV2, blockTag, signal),
          rpc.getCode(profile.pool, blockTag, signal),
        ])
      : Promise.resolve(undefined),
  ]);
  const [
    factoryPoolData,
    token0Data,
    token1Data,
    feeData,
    liquidityData,
    slot0Data,
    observeData,
    token0BalanceData,
    token1BalanceData,
  ] = marketReads;
  if (
    profile.codeIdentity &&
    (!runtimeCodes ||
      runtimeCodes.some((code) => code === '0x') ||
      keccak256(runtimeCodes[0]) !== profile.codeIdentity.factory ||
      keccak256(runtimeCodes[1]) !== profile.codeIdentity.quoterV2 ||
      keccak256(runtimeCodes[2]) !== profile.codeIdentity.pool)
  ) {
    throw new UniswapV3MarketError(
      'Uniswap V3 runtime code does not match the reviewed deployment.'
    );
  }

  const factoryPool = decodeAddressResult(factoryPoolData, FACTORY_ABI, 'getPool');
  const token0 = decodeAddressResult(token0Data, POOL_ABI, 'token0');
  const token1 = decodeAddressResult(token1Data, POOL_ABI, 'token1');
  const fee = decodeUintResult(feeData, POOL_ABI, 'fee');
  const activeLiquidity = decodeUintResult(liquidityData, POOL_ABI, 'liquidity');
  const token0Balance = decodeUintResult(token0BalanceData, ERC20_ABI, 'balanceOf');
  const token1Balance = decodeUintResult(token1BalanceData, ERC20_ABI, 'balanceOf');

  if (
    factoryPool.toLowerCase() !== profile.pool.toLowerCase() ||
    token0.toLowerCase() !== profile.token0.address.toLowerCase() ||
    token1.toLowerCase() !== profile.token1.address.toLowerCase() ||
    fee !== BigInt(profile.feeTier) ||
    activeLiquidity <= 0n
  ) {
    throw new UniswapV3MarketError('Uniswap V3 pool provenance or liquidity validation failed.');
  }

  const slot0 = decodeFunctionResult({ abi: POOL_ABI, functionName: 'slot0', data: slot0Data });
  const spotTick = Number(slot0[1]);
  const observe = decodeFunctionResult({
    abi: POOL_ABI,
    functionName: 'observe',
    data: observeData,
  });
  const tickCumulatives = observe[0];
  const olderCumulative = tickCumulatives[0];
  const currentCumulative = tickCumulatives[1];
  if (
    !Array.isArray(tickCumulatives) ||
    tickCumulatives.length !== 2 ||
    typeof olderCumulative !== 'bigint' ||
    typeof currentCumulative !== 'bigint'
  ) {
    throw new UniswapV3MarketError('Uniswap V3 pool returned an invalid TWAP observation.');
  }
  const twapTick = uniswapV3ArithmeticMeanTick(
    olderCumulative,
    currentCumulative,
    profile.twapWindowSeconds
  );
  const spotPrice = uniswapV3Token1PerToken0FromTick(
    spotTick,
    profile.token0.decimals,
    profile.token1.decimals
  );
  const twapPrice = uniswapV3Token1PerToken0FromTick(
    twapTick,
    profile.token0.decimals,
    profile.token1.decimals
  );

  const inputDecimals =
    direction === 'token0-to-token1' ? profile.token0.decimals : profile.token1.decimals;
  const outputDecimals =
    direction === 'token0-to-token1' ? profile.token1.decimals : profile.token0.decimals;
  const decodedQuotes = quoteData.map((data, index) => {
    const quote = decodeFunctionResult({
      abi: QUOTER_ABI,
      functionName: 'quoteExactInputSingle',
      data,
    });
    const amountOut = quote[0];
    const ticksCrossed = quote[2];
    if (typeof amountOut !== 'bigint' || amountOut <= 0n || typeof ticksCrossed !== 'number') {
      throw new UniswapV3MarketError('Uniswap V3 Quoter returned an invalid quote.');
    }
    const amountInRaw = quoteInputs[index];
    if (amountInRaw === undefined) {
      throw new UniswapV3MarketError('Uniswap V3 quote ladder is inconsistent.');
    }
    const amountIn = unitsToNumber(amountInRaw, inputDecimals);
    const amountOutNumber = unitsToNumber(amountOut, outputDecimals);
    const effective = amountOutNumber / amountIn;
    const entry: Omit<UniswapV3MarketSnapshot['quotes'][number], 'priceImpactBps'> = {
      direction,
      amountIn,
      amountInRaw: amountInRaw.toString(),
      amountOut: amountOutNumber,
      amountOutRaw: amountOut.toString(),
      initializedTicksCrossed: ticksCrossed,
    };
    if (direction === 'token0-to-token1') entry.effectiveToken1PerToken0 = effective;
    else entry.effectiveToken0PerToken1 = effective;
    return entry;
  });
  const referencePrice =
    direction === 'token0-to-token1'
      ? decodedQuotes[0]?.effectiveToken1PerToken0
      : decodedQuotes[0]?.effectiveToken0PerToken1;
  if (!referencePrice || !Number.isFinite(referencePrice) || referencePrice <= 0) {
    throw new UniswapV3MarketError('Uniswap V3 Quoter returned an invalid reference quote.');
  }

  const observedAtMs = Math.max(nowMs, Date.now());
  const rawSourceFreshnessSeconds = (observedAtMs - block.timestamp * 1000) / 1000;
  if (
    !Number.isFinite(rawSourceFreshnessSeconds) ||
    rawSourceFreshnessSeconds < -60 ||
    rawSourceFreshnessSeconds > profile.maxSourceAgeSeconds
  ) {
    throw new UniswapV3MarketError('Uniswap V3 market block is outside the freshness limit.');
  }
  const sourceFreshnessSeconds = Math.max(0, rawSourceFreshnessSeconds);

  return {
    source: 'dex-market',
    venue: profile.venue,
    chainId: profile.chainId,
    market: profile.market,
    sourceFreshnessSeconds,
    observedAt: new Date(observedAtMs).toISOString(),
    block: {
      number: block.number.toString(),
      hash: block.hash,
      timestamp: new Date(block.timestamp * 1000).toISOString(),
    },
    contracts: {
      factory: profile.factory,
      quoterV2: profile.quoterV2,
      pool: profile.pool,
      token0,
      token1,
      feeTier: Number(fee),
      ...(profile.codeIdentity
        ? {
            codeIdentity: {
              factory: keccak256(runtimeCodes![0]),
              quoterV2: keccak256(runtimeCodes![1]),
              pool: keccak256(runtimeCodes![2]),
            },
          }
        : {}),
    },
    spot: { tick: spotTick, token1PerToken0: spotPrice },
    twap: {
      windowSeconds: profile.twapWindowSeconds,
      tick: twapTick,
      token1PerToken0: twapPrice,
      deviationBpsFromSpot: boundedBps(Math.abs(twapPrice - spotPrice), spotPrice),
    },
    activeLiquidityRaw: activeLiquidity.toString(),
    poolBalances: {
      token0Raw: token0Balance.toString(),
      token0: unitsToNumber(token0Balance, profile.token0.decimals),
      token1Raw: token1Balance.toString(),
      token1: unitsToNumber(token1Balance, profile.token1.decimals),
    },
    quotes: decodedQuotes.map((quote) => ({
      ...quote,
      priceImpactBps: boundedBps(
        Math.max(
          0,
          referencePrice -
            (quote.direction === 'token0-to-token1'
              ? quote.effectiveToken1PerToken0!
              : quote.effectiveToken0PerToken1!)
        ),
        referencePrice
      ),
    })),
  };
}

const cachedSnapshots = new Map<string, { value: UniswapV3MarketSnapshot; expiresAt: number }>();
const inFlightSnapshots = new Map<string, Promise<UniswapV3MarketSnapshot>>();

/** Test hook for the short, per-profile live-data cache. */
export function resetUniswapV3MarketCacheForTests(profileId?: string): void {
  if (profileId) {
    cachedSnapshots.delete(profileId);
    inFlightSnapshots.delete(profileId);
    return;
  }
  cachedSnapshots.clear();
  inFlightSnapshots.clear();
}

/**
 * Fetch reproducible, block-pinned market evidence for a reviewed Uniswap V3
 * pool. A shared ABI is not proof of cross-chain support: each network and
 * market must supply its own validated profile.
 */
export async function getUniswapV3MarketSnapshot(
  profile: UniswapV3MarketProfile,
  options: {
    rpc?: UniswapV3MarketRpcClient;
    nowMs?: number;
    signal?: AbortSignal;
    /** Disable the shared profile cache for an untrusted exact-input amount. */
    cache?: boolean;
  } = {}
): Promise<UniswapV3MarketSnapshot> {
  assertUniswapV3MarketProfile(profile);
  const nowMs = options.nowMs ?? Date.now();
  const cacheEnabled = !options.rpc && options.cache !== false;
  if (cacheEnabled) {
    const cached = cachedSnapshots.get(profile.id);
    if (cached && cached.expiresAt > nowMs) return cached.value;
    const inFlight = inFlightSnapshots.get(profile.id);
    if (inFlight) return inFlight;
  }

  const rpc = options.rpc ?? new UniswapV3MarketRpcClient(profile.chainId, profile.rpcEndpoints);
  const request = fetchSnapshot(profile, rpc, nowMs, options.signal);
  if (cacheEnabled) inFlightSnapshots.set(profile.id, request);
  try {
    const value = await request;
    if (cacheEnabled) {
      cachedSnapshots.set(profile.id, { value, expiresAt: nowMs + profile.cacheTtlMs });
    }
    return value;
  } finally {
    if (cacheEnabled) inFlightSnapshots.delete(profile.id);
  }
}
