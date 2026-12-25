import { xdr } from '@stellar/stellar-sdk';

import { getReflectorDataService } from '../reflectorDataService';

jest.mock('@/lib/utils/logger', () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
  normalizeError: (error: unknown) => error,
}));

const CONTRACT_A = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const CONTRACT_B = 'CBKGPWGKCJZC4QL4WYJBWP3VNRQ7PNUH3V6P2VJHQTRHFR4F5ZWCJZC';

function priceScVal(price: number, timestamp: number): xdr.ScVal {
  // SEP-40 PriceData XDR: { price: i128, timestamp: u64 }
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('price'),
      val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0, lo: BigInt(Math.round(price * 1e14)) })),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('timestamp'),
      val: xdr.ScVal.scvU64(xdr.Uint64.fromString(String(timestamp))),
    }),
  ]);
}

describe('Reflector identity-scoped cache and fail-closed metadata', () => {
  const service = getReflectorDataService();
  let simulate: jest.Mock;

  beforeEach(() => {
    service.clearCache();
    simulate = jest.fn();
    (service as unknown as { simulateContractCall: unknown }).simulateContractCall = simulate;
  });

  afterAll(() => service.clearCache());

  it('requires a Registry-resolved contract ID instead of defaulting to the crypto contract', async () => {
    await expect(service.fetchDecimals()).rejects.toThrow('Registry-resolved contract ID');
    await expect(service.fetchResolution()).rejects.toThrow('Registry-resolved contract ID');
    await expect(service.fetchVersion()).rejects.toThrow('Registry-resolved contract ID');
    await expect(service.fetchLastTimestamp()).rejects.toThrow('Registry-resolved contract ID');
    expect(simulate).not.toHaveBeenCalled();
  });

  it('fails closed when decimals cannot be read instead of guessing a default', async () => {
    simulate.mockRejectedValue(new Error('RPC unavailable'));
    await expect(service.fetchDecimals(CONTRACT_A)).rejects.toThrow('RPC unavailable');
  });

  it('does not reuse a cached price across different contracts', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    simulate.mockImplementation(async (contractId: string, method: string) => {
      if (method === 'decimals') return xdr.ScVal.scvU32(14);
      if (method === 'assets') return xdr.ScVal.scvVec([]);
      if (method === 'lastprice') {
        return priceScVal(contractId === CONTRACT_A ? 100 : 200, nowSeconds - 1);
      }
      return xdr.ScVal.scvU32(0);
    });

    const first = await service.fetchLatestPrice('BTC', undefined, CONTRACT_A);
    const second = await service.fetchLatestPrice('BTC', undefined, CONTRACT_B);
    expect(first?.price).toBeCloseTo(100);
    expect(second?.price).toBeCloseTo(200);
  });
});
