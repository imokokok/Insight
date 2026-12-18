import { readUniswapV3MarketData, UNISWAP_V3_MARKET_DATA_PROFILES } from '../uniswapV3MarketData';

import type { PublicClient } from 'viem';

describe('Uniswap V3 candidate market data', () => {
  it('defines the requested Ethereum, Arbitrum and Base pairs', () => {
    expect(Object.keys(UNISWAP_V3_MARKET_DATA_PROFILES)).toHaveLength(4);
    expect(UNISWAP_V3_MARKET_DATA_PROFILES['arbitrum-weth-usdc'].chainId).toBe(42161);
  });

  it('rejects invalid amounts before making RPC calls', async () => {
    const getChainId = jest.fn();
    const client = { getChainId } as unknown as PublicClient;
    await expect(
      readUniswapV3MarketData(client, 'ethereum-weth-usdc', 'token0-to-token1', 0n)
    ).rejects.toThrow('INVALID_MARKET_DATA_INPUT');
    expect(getChainId).not.toHaveBeenCalled();
  });

  it('rejects a different chain before reading a pool', async () => {
    const getBlock = jest.fn();
    const client = { getChainId: async () => 42161, getBlock } as unknown as PublicClient;
    await expect(
      readUniswapV3MarketData(client, 'ethereum-weth-usdc', 'token0-to-token1', 1n)
    ).rejects.toThrow('MARKET_DATA_CHAIN_MISMATCH');
    expect(getBlock).not.toHaveBeenCalled();
  });

  it('reads and quotes at the same block in either direction', async () => {
    const profile = UNISWAP_V3_MARKET_DATA_PROFILES['ethereum-weth-usdc'];
    const pool = '0x1111111111111111111111111111111111111111';
    const readContract = jest.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'getPool') return pool;
      if (functionName === 'token0') return profile.token1;
      if (functionName === 'token1') return profile.token0;
      if (functionName === 'fee') return profile.fee;
      return 100n;
    });
    const simulateContract = jest.fn(async () => ({ result: [20n, 30n, 2, 40n] }));
    const client = {
      getChainId: async () => 1,
      getBlock: async () => ({ number: 123n, hash: '0xabc', timestamp: 1000n }),
      readContract,
      simulateContract,
    } as unknown as PublicClient;
    const result = await readUniswapV3MarketData(
      client,
      'ethereum-weth-usdc',
      'token1-to-token0',
      10n
    );
    expect(result.amountOut).toBe(20n);
    expect(result.tokenIn).toBe(profile.token1);
    for (const [call] of readContract.mock.calls) expect(call).toHaveProperty('blockNumber', 123n);
    expect(simulateContract).toHaveBeenCalledWith(expect.objectContaining({ blockNumber: 123n }));
  });
});
