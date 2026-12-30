import { keccak256, toBytes } from 'viem';

import { readPublicLendingPosition } from '../publicPositionRead';

describe('readPublicLendingPosition', () => {
  it('reports an observed empty position for the zero address without calling a protocol reader', async () => {
    const zero = `0x${'0'.repeat(40)}`;
    const result = await readPublicLendingPosition('aave-v3-base', zero);
    expect(result).toMatchObject({
      status: 'observed',
      addressHash: keccak256(toBytes(zero)),
      protocolId: 'aave-v3-base',
      collaterals: [],
      borrows: [],
      skippedAssets: 0,
      zeroAddress: true,
    });
  });
});
