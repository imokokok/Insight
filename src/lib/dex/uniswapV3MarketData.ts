import { createPublicClient, http, parseAbi, type Address, type PublicClient } from 'viem';

/** Candidate pools only. Availability and depth must be checked at the observed block. */
export const UNISWAP_V3_MARKET_DATA_PROFILES = {
  'ethereum-weth-usdc': {
    chainId: 1,
    token0: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    token1: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    fee: 500,
  },
  'ethereum-usdc-usdt': {
    chainId: 1,
    token0: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    token1: '0xdac17f958d2ee523a2206206994597c13d831ec7',
    fee: 100,
  },
  'base-cbbtc-usdc': {
    chainId: 8453,
    token0: '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf',
    token1: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    fee: 500,
  },
  'arbitrum-weth-usdc': {
    chainId: 42161,
    token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
    token1: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    fee: 500,
  },
} as const;

export type UniswapV3MarketDataProfileId = keyof typeof UNISWAP_V3_MARKET_DATA_PROFILES;
export type MarketDataDirection = 'token0-to-token1' | 'token1-to-token0';

// Deployment addresses from the Uniswap V3 Ethereum and Arbitrum deployment lists.
const DEPLOYMENTS = {
  1: {
    factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
    quoter: '0x61ffe014ba17989e743c5f6cb21bf9697530b21e',
  },
  42161: {
    factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
    quoter: '0x61ffe014ba17989e743c5f6cb21bf9697530b21e',
  },
  8453: {
    factory: '0x33128a8fc17869897dce68ed026d694621f6fdfd',
    quoter: '0x3d4e44eb1374240ce5f1b871ab261cd16335b76a',
  },
} as const;
const FACTORY_ABI = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const POOL_ABI = parseAbi([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
  'function liquidity() view returns (uint128)',
]);
const QUOTER_ABI = parseAbi([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
]);

export function createUniswapV3MarketClient(rpcUrl: string) {
  return createPublicClient({ transport: http(rpcUrl, { timeout: 8_000, retryCount: 0 }) });
}

/** Read a single candidate pool and exact-input quote at one block. No transaction is sent. */
export async function readUniswapV3MarketData(
  client: PublicClient,
  profileId: UniswapV3MarketDataProfileId,
  direction: MarketDataDirection,
  amountIn: bigint
) {
  const profile = UNISWAP_V3_MARKET_DATA_PROFILES[profileId];
  if (!profile || amountIn <= 0n || amountIn >= 2n ** 256n) {
    throw new Error('INVALID_MARKET_DATA_INPUT');
  }
  if (direction !== 'token0-to-token1' && direction !== 'token1-to-token0') {
    throw new Error('INVALID_MARKET_DATA_DIRECTION');
  }
  const chainId = await client.getChainId();
  if (chainId !== profile.chainId) throw new Error('MARKET_DATA_CHAIN_MISMATCH');
  const block = await client.getBlock({ blockTag: 'latest' });
  if (block.number === null || block.hash === null)
    throw new Error('MARKET_DATA_BLOCK_UNAVAILABLE');
  const blockNumber = block.number;
  const pool = await client.readContract({
    address: DEPLOYMENTS[profile.chainId].factory,
    abi: FACTORY_ABI,
    functionName: 'getPool',
    args: [profile.token0, profile.token1, profile.fee],
    blockNumber,
  });
  if (/^0x0{40}$/i.test(pool)) throw new Error('MARKET_DATA_POOL_UNAVAILABLE');
  const [first, second, fee, liquidity] = await Promise.all([
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'token0', blockNumber }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'token1', blockNumber }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'fee', blockNumber }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: 'liquidity', blockNumber }),
  ]);
  const matches = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
  if (
    !(
      (matches(first, profile.token0) && matches(second, profile.token1)) ||
      (matches(first, profile.token1) && matches(second, profile.token0))
    ) ||
    fee !== profile.fee ||
    liquidity === 0n
  )
    throw new Error('MARKET_DATA_POOL_MISMATCH');
  const [tokenIn, tokenOut] =
    direction === 'token0-to-token1'
      ? [profile.token0, profile.token1]
      : [profile.token1, profile.token0];
  const { result } = await client.simulateContract({
    address: DEPLOYMENTS[profile.chainId].quoter,
    abi: QUOTER_ABI,
    functionName: 'quoteExactInputSingle',
    args: [{ tokenIn, tokenOut, amountIn, fee: profile.fee, sqrtPriceLimitX96: 0n }],
    blockNumber,
  });
  return {
    profileId,
    chainId,
    pool,
    fee,
    liquidity,
    blockNumber,
    blockHash: block.hash,
    blockTimestamp: block.timestamp,
    tokenIn,
    tokenOut,
    amountIn,
    amountOut: result[0],
    sqrtPriceX96After: result[1],
    initializedTicksCrossed: result[2],
    gasEstimate: result[3],
  };
}
