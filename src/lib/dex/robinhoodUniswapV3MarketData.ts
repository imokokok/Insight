import { decodeFunctionResult, encodeFunctionData, parseAbi, type Address } from 'viem';

import { type UniswapV3MarketRpcClient, type UniswapV3QuoteDirection } from './uniswapV3Market';

// Deployment: Uniswap/contracts deployments/4663.md. Token contracts: Robinhood
// /rhj/assets and chain/contracts. Pool addresses and fees: V3 factory getPool.
const DEPLOYMENT = {
  chainId: 4663,
  factory: '0x1f7d7550b1b028f7571e69a784071f0205fd2efa',
  quoter: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7',
} as const;
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
export const ROBINHOOD_V3_CANDIDATES = {
  'weth-usdg': {
    token0: '0x0bd7d308f8e1639fab988df18a8011f41eacad73',
    token1: USDG,
    fee: 100,
    pool: '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca',
  },
  'nvda-usdg': {
    token0: USDG,
    token1: '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec',
    fee: 500,
    pool: '0xd4eb21209c4d6093f80b5b84f5c45cc093ea14a3',
  },
  'spy-usdg': {
    token0: '0x117cc2133c37b721f49de2a7a74833232b3b4c0c',
    token1: USDG,
    fee: 500,
    pool: '0xa7bb1ac63bbab0c44316e6c8c455213441689167',
  },
  'googl-usdg': {
    token0: '0x2e0847e8910a9732eb3fb1bb4b70a580adad4fe3',
    token1: USDG,
    fee: 100,
    pool: '0xa3617bb4d7dc9dd20f79165486097a54b3593164',
  },
} as const;
export type RobinhoodV3Candidate = keyof typeof ROBINHOOD_V3_CANDIDATES;
const factoryAbi = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const poolAbi = parseAbi([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
  'function liquidity() view returns (uint128)',
]);
const quoterAbi = parseAbi([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
]);

/** Read one candidate pool and quote at a single block. No Telegram activation. */
export async function readRobinhoodUniswapV3MarketData(
  client: UniswapV3MarketRpcClient,
  id: RobinhoodV3Candidate,
  direction: UniswapV3QuoteDirection,
  amountIn: bigint
) {
  if (
    !Object.hasOwn(ROBINHOOD_V3_CANDIDATES, id) ||
    (direction !== 'token0-to-token1' && direction !== 'token1-to-token0') ||
    amountIn <= 0n ||
    amountIn >= 2n ** 256n
  )
    throw new Error('ROBINHOOD_MARKET_INPUT_INVALID');
  const profile = ROBINHOOD_V3_CANDIDATES[id];
  if ((await client.getChainId()) !== DEPLOYMENT.chainId)
    throw new Error('ROBINHOOD_CHAIN_MISMATCH');
  const blockNumber = await client.getBlockNumber();
  const block = await client.getBlock(blockNumber);
  const pool = decodeFunctionResult({
    abi: factoryAbi,
    functionName: 'getPool',
    data: await client.call(
      DEPLOYMENT.factory,
      encodeFunctionData({
        abi: factoryAbi,
        functionName: 'getPool',
        args: [profile.token0, profile.token1, profile.fee],
      }),
      blockNumber
    ),
  });
  if (pool.toLowerCase() !== profile.pool) throw new Error('ROBINHOOD_POOL_UNAVAILABLE');
  const readPool = async (functionName: 'token0' | 'token1' | 'fee' | 'liquidity') =>
    decodeFunctionResult({
      abi: poolAbi,
      functionName,
      data: await client.call(
        pool,
        encodeFunctionData({ abi: poolAbi, functionName }),
        blockNumber
      ),
    });
  const [token0, token1, fee, liquidity] = await Promise.all([
    readPool('token0'),
    readPool('token1'),
    readPool('fee'),
    readPool('liquidity'),
  ]);
  if (
    typeof token0 !== 'string' ||
    typeof token1 !== 'string' ||
    token0.toLowerCase() !== profile.token0 ||
    token1.toLowerCase() !== profile.token1 ||
    fee !== profile.fee ||
    liquidity === 0n
  )
    throw new Error('ROBINHOOD_POOL_UNAVAILABLE');
  const [tokenIn, tokenOut]: [Address, Address] =
    direction === 'token0-to-token1'
      ? [profile.token0, profile.token1]
      : [profile.token1, profile.token0];
  const result = decodeFunctionResult({
    abi: quoterAbi,
    functionName: 'quoteExactInputSingle',
    data: await client.call(
      DEPLOYMENT.quoter,
      encodeFunctionData({
        abi: quoterAbi,
        functionName: 'quoteExactInputSingle',
        args: [{ tokenIn, tokenOut, amountIn, fee: profile.fee, sqrtPriceLimitX96: 0n }],
      }),
      blockNumber
    ),
  });
  return {
    status: 'REVIEW_REQUIRED' as const,
    id,
    chainId: DEPLOYMENT.chainId,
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
