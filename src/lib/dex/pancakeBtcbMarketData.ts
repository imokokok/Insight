import { parseAbi, type PublicClient } from 'viem';

// BNB Chain deployment: https://developer.pancakeswap.finance/contracts/v3/addresses
const FACTORY = '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865';
const QUOTER = '0xb048bbc1ee6b733fffcfb9e9cef7375518e25997';
const BTCB = '0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c';
const USDT = '0x55d398326f99059ff775485246999027b3197955';
const FEE = 500;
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

/** Read the BNB BTCB/USDT candidate pool without submitting a transaction. */
export async function readPancakeBtcbMarket(
  client: PublicClient,
  direction: 'btcb-to-usdt' | 'usdt-to-btcb',
  amountIn: bigint
) {
  if (
    amountIn <= 0n ||
    amountIn >= 2n ** 256n ||
    (direction !== 'btcb-to-usdt' && direction !== 'usdt-to-btcb')
  ) {
    throw new Error('PANCAKE_MARKET_INPUT_INVALID');
  }
  if ((await client.getChainId()) !== 56) throw new Error('PANCAKE_CHAIN_MISMATCH');
  const block = await client.getBlock({ blockTag: 'latest' });
  if (block.number === null || block.hash === null) throw new Error('PANCAKE_BLOCK_UNAVAILABLE');
  const blockNumber = block.number;
  const pool = await client.readContract({
    address: FACTORY,
    abi: factoryAbi,
    functionName: 'getPool',
    args: [BTCB, USDT, FEE],
    blockNumber,
  });
  if (/^0x0{40}$/i.test(pool)) throw new Error('PANCAKE_POOL_UNAVAILABLE');
  const [token0, token1, fee, liquidity] = await Promise.all([
    client.readContract({ address: pool, abi: poolAbi, functionName: 'token0', blockNumber }),
    client.readContract({ address: pool, abi: poolAbi, functionName: 'token1', blockNumber }),
    client.readContract({ address: pool, abi: poolAbi, functionName: 'fee', blockNumber }),
    client.readContract({ address: pool, abi: poolAbi, functionName: 'liquidity', blockNumber }),
  ]);
  if (
    token0.toLowerCase() !== USDT ||
    token1.toLowerCase() !== BTCB ||
    fee !== FEE ||
    liquidity === 0n
  ) {
    throw new Error('PANCAKE_POOL_MISMATCH');
  }
  const [tokenIn, tokenOut] =
    direction === 'btcb-to-usdt' ? ([BTCB, USDT] as const) : ([USDT, BTCB] as const);
  const { result } = await client.simulateContract({
    address: QUOTER,
    abi: quoterAbi,
    functionName: 'quoteExactInputSingle',
    args: [{ tokenIn, tokenOut, amountIn, fee: FEE, sqrtPriceLimitX96: 0n }],
    blockNumber,
  });
  return {
    chainId: 56,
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
