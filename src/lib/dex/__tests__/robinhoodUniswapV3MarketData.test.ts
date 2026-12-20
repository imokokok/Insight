import { encodeFunctionData, encodeFunctionResult, parseAbi, type Hex } from 'viem';

import {
  readRobinhoodUniswapV3MarketData,
  ROBINHOOD_V3_CANDIDATES,
  type RobinhoodV3Candidate,
} from '../robinhoodUniswapV3MarketData';

import type { UniswapV3MarketRpcClient } from '../uniswapV3Market';

test('all candidates use distinct pools', () => {
  expect(Object.keys(ROBINHOOD_V3_CANDIDATES)).toHaveLength(4);
  expect(new Set(Object.values(ROBINHOOD_V3_CANDIDATES).map((p) => p.pool)).size).toBe(4);
});

test('reads one block and quotes the requested direction', async () => {
  const p = ROBINHOOD_V3_CANDIDATES['nvda-usdg'];
  const factory = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
  const pool = parseAbi([
    'function token0() view returns (address)',
    'function token1() view returns (address)',
    'function fee() view returns (uint24)',
    'function liquidity() view returns (uint128)',
  ]);
  const quoter = parseAbi([
    'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
  ]);
  const selectors = {
    token0: encodeFunctionData({ abi: pool, functionName: 'token0' }),
    token1: encodeFunctionData({ abi: pool, functionName: 'token1' }),
    fee: encodeFunctionData({ abi: pool, functionName: 'fee' }),
    liquidity: encodeFunctionData({ abi: pool, functionName: 'liquidity' }),
  };
  const call = jest.fn(async (_to: Hex, data: Hex, _block: bigint) => {
    if (data === selectors.token0)
      return encodeFunctionResult({ abi: pool, functionName: 'token0', result: p.token0 });
    if (data === selectors.token1)
      return encodeFunctionResult({ abi: pool, functionName: 'token1', result: p.token1 });
    if (data === selectors.fee)
      return encodeFunctionResult({ abi: pool, functionName: 'fee', result: p.fee });
    if (data === selectors.liquidity)
      return encodeFunctionResult({ abi: pool, functionName: 'liquidity', result: 100n });
    if (data.startsWith('0x1698ee82'))
      return encodeFunctionResult({ abi: factory, functionName: 'getPool', result: p.pool });
    return encodeFunctionResult({
      abi: quoter,
      functionName: 'quoteExactInputSingle',
      result: [90n, 1n, 2, 3n],
    });
  });
  const client = {
    getChainId: async () => 4663,
    getBlockNumber: async () => 10n,
    getBlock: async () => ({ number: 10n, hash: '0x1234', timestamp: 100 }),
    call,
  } as unknown as UniswapV3MarketRpcClient;
  const result = await readRobinhoodUniswapV3MarketData(
    client,
    'nvda-usdg',
    'token1-to-token0',
    100n
  );
  expect(result).toMatchObject({
    status: 'REVIEW_REQUIRED',
    tokenIn: p.token1,
    tokenOut: p.token0,
    amountOut: 90n,
  });
  expect(call.mock.calls.every(([, , block]) => block === 10n)).toBe(true);
});

test('rejects invalid input before making RPC calls', async () => {
  const client = {} as UniswapV3MarketRpcClient;
  await expect(
    readRobinhoodUniswapV3MarketData(
      client,
      'unknown' as RobinhoodV3Candidate,
      'token0-to-token1',
      1n
    )
  ).rejects.toThrow('INPUT_INVALID');
  await expect(
    readRobinhoodUniswapV3MarketData(client, 'weth-usdg', 'token0-to-token1', 0n)
  ).rejects.toThrow('INPUT_INVALID');
});
