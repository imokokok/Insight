import { readPancakeBtcbMarket } from '../pancakeBtcbMarketData';

import type { PublicClient } from 'viem';

test('rejects invalid input and wrong chain before reading a pool', async () => {
  const getChainId = jest.fn(async () => 1);
  const client = { getChainId } as unknown as PublicClient;
  await expect(readPancakeBtcbMarket(client, 'btcb-to-usdt', 0n)).rejects.toThrow('INPUT_INVALID');
  expect(getChainId).not.toHaveBeenCalled();
  await expect(readPancakeBtcbMarket(client, 'btcb-to-usdt', 1n)).rejects.toThrow('CHAIN_MISMATCH');
});

test('quotes the selected direction at the observed block', async () => {
  const readContract = jest.fn(async ({ functionName }: { functionName: string }) => {
    if (functionName === 'getPool') return '0x1111111111111111111111111111111111111111';
    if (functionName === 'token0') return '0x55d398326f99059ff775485246999027b3197955';
    if (functionName === 'token1') return '0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c';
    if (functionName === 'fee') return 500;
    return 100n;
  });
  const simulateContract = jest.fn(async () => ({ result: [20n, 30n, 2, 40n] }));
  const client = {
    getChainId: async () => 56,
    getBlock: async () => ({ number: 123n, hash: '0xabc', timestamp: 1000n }),
    readContract,
    simulateContract,
  } as unknown as PublicClient;
  const result = await readPancakeBtcbMarket(client, 'usdt-to-btcb', 10n);
  expect(result.amountOut).toBe(20n);
  expect(result.tokenIn).toBe('0x55d398326f99059ff775485246999027b3197955');
  for (const [call] of readContract.mock.calls) expect(call).toHaveProperty('blockNumber', 123n);
  expect(simulateContract).toHaveBeenCalledWith(expect.objectContaining({ blockNumber: 123n }));
});
