import { decodeHypercoreReserveState } from '../hypercoreEvmEvidence';

describe('HyperCore L1 read evidence', () => {
  it('decodes the eight uint64 reserve words without precision loss', () => {
    const result = `0x${['1f4', '0', '5c9719489630c', '0', '3ef3d7d', '1964', '5c9719489630c', '0']
      .map((value) => value.padStart(64, '0'))
      .join('')}` as `0x${string}`;

    expect(decodeHypercoreReserveState(result)).toEqual({
      borrowYearlyRateBps: '500',
      supplyYearlyRateBps: '0',
      balanceRaw: '1628864544072460',
      utilizationBps: '0',
      oraclePxRaw: '66010493',
      ltvBps: '6500',
      totalSuppliedRaw: '1628864544072460',
      totalBorrowedRaw: '0',
    });
  });

  it('rejects malformed precompile output', () => {
    expect(() => decodeHypercoreReserveState('0x1234')).toThrow('HYPERCORE_L1_READ_INVALID');
  });
});
