import { createPublicClient, type Address, type Hex } from 'viem';

import { describeMorphoBlueMarket, readMorphoBlueMarket } from '../morphoBlueMarketData';

jest.mock('viem', () => ({
  ...jest.requireActual('viem'),
  createPublicClient: jest.fn(),
}));

const address = (n: number) => ('0x' + String(n).padStart(40, '0')) as Address;
const id = ('0x' + '1'.repeat(64)) as Hex;
const params = [address(1), address(2), address(3), address(4), 800000000000000000n] as const;
const state = [100n, 100n, 50n, 50n, 1000n, 0n] as const;
const block = { number: 10n, hash: id, timestamp: 1001n };

test('preserves exact assets, oracle and raw amounts for each deployment', () => {
  const eth = describeMorphoBlueMarket(1, id, params, state, block);
  const rh = describeMorphoBlueMarket(4663, id, params, state, block);
  expect(eth.deployment).not.toBe(rh.deployment);
  expect(rh).toMatchObject({
    loanToken: address(1),
    collateralToken: address(2),
    oracle: address(3),
    lltvWad: '800000000000000000',
    oracleAssessment: 'unavailable',
    state: { totalBorrowAssets: '50' },
    blockNumber: '10',
  });
});

test('rejects missing markets and inconsistent state', () => {
  expect(() =>
    describeMorphoBlueMarket(
      1,
      id,
      [address(0), params[1], params[2], params[3], params[4]],
      state,
      block
    )
  ).toThrow('UNAVAILABLE');
  expect(() =>
    describeMorphoBlueMarket(1, id, params, [100n, 0n, 101n, 0n, 1000n, 0n], block)
  ).toThrow('UNAVAILABLE');
  expect(() =>
    describeMorphoBlueMarket(1, id, params, state, { ...block, timestamp: 999n })
  ).toThrow('UNAVAILABLE');
});
test('rejects invalid IDs before making RPC requests', async () => {
  await expect(readMorphoBlueMarket(1, '0x123')).rejects.toThrow('ID_INVALID');
});

test('reads market parameters and state at the same block', async () => {
  const readContract = jest.fn().mockResolvedValueOnce(params).mockResolvedValueOnce(state);
  const getBlock = jest.fn().mockResolvedValue(block);
  jest.mocked(createPublicClient).mockReturnValue({
    getChainId: jest.fn().mockResolvedValue(1),
    getBlock,
    readContract,
  } as unknown as ReturnType<typeof createPublicClient>);

  const result = await readMorphoBlueMarket(1, id);
  expect(getBlock).toHaveBeenCalledTimes(1);
  expect(readContract).toHaveBeenCalledTimes(2);
  expect(readContract.mock.calls.map(([call]) => [call.functionName, call.blockNumber])).toEqual([
    ['idToMarketParams', 10n],
    ['market', 10n],
  ]);
  expect(result).toMatchObject({
    blockNumber: '10',
    blockHash: id,
    oracleAssessment: 'unavailable',
  });
});
