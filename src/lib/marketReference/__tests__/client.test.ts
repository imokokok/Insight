import { readLatestMarketReference } from '@/lib/d1/marketReferenceRepository';
import { customerEligibleMarketReferenceVenues } from '@/lib/dataRights/evidenceRights';
import {
  computeMarketDivergencePct,
  computeMarketReferenceContext,
  getMarketReference,
  installMarketReferenceWorkerBindingResolver,
  MAX_REF_AGE_HOURS,
  resetMarketReferenceCacheForTests,
} from '@/lib/marketReference/client';

jest.mock('@/lib/dataRights/evidenceRights', () => ({
  ...jest.requireActual('@/lib/dataRights/evidenceRights'),
  customerEligibleMarketReferenceVenues: jest.fn(() => ['kraken']),
}));
jest.mock('@/lib/d1/marketReferenceRepository', () => ({
  readLatestMarketReference: jest.fn(),
}));

const mockedCustomerEligibleVenues = jest.mocked(customerEligibleMarketReferenceVenues);
const mockedRead = jest.mocked(readLatestMarketReference);
const database = { prepare: jest.fn(), batch: jest.fn() };

function refRow(symbol: string, refHourIso: string, refPrice: number, exchangeCount = 2) {
  return {
    symbol,
    ref_hour: refHourIso,
    ref_price: refPrice,
    exchange_count: exchangeCount,
    cross_exchange_spread_pct: 0.05,
    median_bid_ask_spread_pct: 0.02,
    median_volume: 1000,
  };
}

describe('marketReference client', () => {
  beforeEach(() => {
    resetMarketReferenceCacheForTests();
    jest.clearAllMocks();
    mockedRead.mockReset();
    mockedCustomerEligibleVenues.mockReturnValue(['kraken']);
    installMarketReferenceWorkerBindingResolver(() => database);
  });

  it('does not query the D1 rollup when no vendor source has reviewed rights', async () => {
    mockedRead.mockResolvedValue(refRow('ETH', new Date().toISOString(), 3000));
    mockedCustomerEligibleVenues.mockReturnValue([]);

    expect(await getMarketReference('ETH')).toBeNull();
    expect(mockedRead).not.toHaveBeenCalled();
  });

  it('returns the latest reference when fresh', async () => {
    mockedRead.mockResolvedValue(refRow('ETH', new Date().toISOString(), 3000));

    const ref = await getMarketReference('ETH');
    expect(ref).not.toBeNull();
    expect(ref!.refPrice).toBe(3000);
    expect(ref!.exchangeCount).toBe(2);
    expect(ref!.medianBidAskSpreadPct).toBe(0.02);
  });

  it('reads the rights-gated rollup from the Worker D1 binding', async () => {
    mockedRead.mockResolvedValue(refRow('ETH', new Date().toISOString(), 3000));

    const ref = await getMarketReference('ETH');
    expect(ref).toMatchObject({ symbol: 'ETH', refPrice: 3000, exchangeCount: 2 });
    expect(mockedRead).toHaveBeenCalledWith(database, 'ETH', [
      expect.objectContaining({ exchange: 'kraken', rightsReference: expect.any(String) }),
    ]);
  });

  it('fail-closes a stale rollup row (>= MAX_REF_AGE_HOURS old) as absent', async () => {
    const staleHour = new Date(Date.now() - (MAX_REF_AGE_HOURS + 1) * 3600_000).toISOString();
    mockedRead.mockResolvedValue(refRow('ETH', staleHour, 3000));

    expect(await getMarketReference('ETH')).toBeNull();
  });

  it('returns null when the rollup is empty, errored, or has no usable price', async () => {
    mockedRead.mockResolvedValue(null);
    expect(await getMarketReference('BTC')).toBeNull();
    resetMarketReferenceCacheForTests();

    mockedRead.mockRejectedValue(new Error('boom'));
    expect(await getMarketReference('BTC')).toBeNull();
  });

  it('computes oracle-vs-market divergence in percent, null without a reference', async () => {
    mockedRead.mockResolvedValue(refRow('ETH', new Date().toISOString(), 3000));

    expect(await computeMarketDivergencePct('ETH', 3060)).toBeCloseTo(2, 4);
    expect(await computeMarketDivergencePct('ETH', 3000)).toBe(0);
    expect(await computeMarketDivergencePct('ETH', null)).toBeNull();
    expect(await computeMarketDivergencePct('ETH', 0)).toBeNull();
  });

  it('returns bounded microstructure features from the same cached row', async () => {
    mockedRead.mockResolvedValue(refRow('ETH', new Date().toISOString(), 3000, 3));

    const context = await computeMarketReferenceContext('ETH', 3030);
    expect(context).toEqual({
      divergencePct: 1,
      exchangeCount: 3,
      crossExchangeSpreadPct: 0.05,
      medianBidAskSpreadPct: 0.02,
      logVolume: expect.any(Number),
    });
    expect(context!.logVolume).toBeCloseTo(Math.log1p(1000), 4);
  });

  it('coalesces concurrent requests and briefly caches absent symbols', async () => {
    mockedRead.mockResolvedValue(null);
    expect(await Promise.all([getMarketReference('SOL'), getMarketReference('sol')])).toEqual([
      null,
      null,
    ]);
    expect(await getMarketReference('SOL')).toBeNull();
    expect(mockedRead).toHaveBeenCalledTimes(1);
  });

  it('rechecks freshness on cache hits and retries negative results after expiry', async () => {
    const now = Date.parse('2026-09-27T06:00:00Z');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      mockedRead.mockResolvedValue(
        refRow('ETH', new Date(now - MAX_REF_AGE_HOURS * 3600_000 + 1000).toISOString(), 3000)
      );
      expect(await getMarketReference('ETH')).not.toBeNull();
      clock.mockReturnValue(now + 1000);
      expect(await getMarketReference('ETH')).toBeNull();
      expect(mockedRead).toHaveBeenCalledTimes(1);
      resetMarketReferenceCacheForTests();
      mockedRead.mockResolvedValue(null);
      expect(await getMarketReference('ETH')).toBeNull();
      clock.mockReturnValue(now + 17000);
      mockedRead.mockResolvedValue(refRow('ETH', new Date(now).toISOString(), 3000));
      expect(await getMarketReference('ETH')).not.toBeNull();
      expect(mockedRead).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects invalid timestamps, wrong symbols and malformed values', async () => {
    for (const row of [
      { ...refRow('ETH', new Date().toISOString(), 3000), ref_hour: 'bad' },
      refRow('BTC', new Date().toISOString(), 3000),
      refRow('ETH', new Date().toISOString(), Infinity),
    ]) {
      resetMarketReferenceCacheForTests();
      mockedRead.mockResolvedValue(row);
      expect(await getMarketReference('ETH')).toBeNull();
    }
  });
});
