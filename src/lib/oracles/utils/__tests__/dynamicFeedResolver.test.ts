import { getAdminQueries } from '@/lib/supabase/server';

import {
  getActiveFeedsMap,
  getAllActiveFeedRowsWithStatus,
  getAllActiveFeedsByProviderWithStatus,
  invalidateAllFeedsCache,
} from '../dynamicFeedResolver';

jest.mock('@/lib/supabase/server');

const mockedGetAdminQueries = getAdminQueries as jest.MockedFunction<typeof getAdminQueries>;

function feed(provider: string, symbol: string, chain_id: number, address: string) {
  return {
    id: `${provider}-${symbol}`,
    provider,
    symbol,
    chain_id,
    address,
    name: symbol,
    decimals: 8,
    category: 'crypto',
    is_active: true,
    source: 'test',
    metadata: null,
  };
}

describe('dynamicFeedResolver cache invalidation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    invalidateAllFeedsCache();
  });

  it('clears per-provider caches as well as the aggregate cache', async () => {
    const getOracleFeeds = jest
      .fn()
      .mockResolvedValueOnce([feed('redstone', 'ETH', 0, 'ETH')])
      .mockResolvedValueOnce([feed('redstone', 'BTC', 0, 'BTC')]);
    mockedGetAdminQueries.mockReturnValue({ getOracleFeeds } as never);

    expect(Array.from((await getActiveFeedsMap('redstone')).values())[0].symbol).toBe('ETH');
    invalidateAllFeedsCache();
    expect(Array.from((await getActiveFeedsMap('redstone')).values())[0].symbol).toBe('BTC');
    expect(getOracleFeeds).toHaveBeenCalledTimes(2);
  });

  it('shares complete raw registry rows with catalog consumers', async () => {
    const rows = [feed('chainlink', 'BTC', 0, 'btc'), feed('twap-token', 'WETH', 1, 'weth')];
    const getOracleFeedsWithStatus = jest.fn().mockResolvedValue({ feeds: rows, errored: false });
    mockedGetAdminQueries.mockReturnValue({ getOracleFeedsWithStatus } as never);

    await expect(getAllActiveFeedRowsWithStatus()).resolves.toEqual({
      feeds: rows,
      errored: false,
    });
    await expect(getAllActiveFeedsByProviderWithStatus()).resolves.toMatchObject({
      errored: false,
    });
    expect(getOracleFeedsWithStatus).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a successful empty registry from a database failure', async () => {
    const getOracleFeedsWithStatus = jest
      .fn()
      .mockResolvedValueOnce({ feeds: [], errored: false })
      .mockResolvedValueOnce({ feeds: [], errored: true });
    mockedGetAdminQueries.mockReturnValue({ getOracleFeedsWithStatus } as never);

    const emptyRegistry = await getAllActiveFeedsByProviderWithStatus();
    expect(emptyRegistry).toMatchObject({ feeds: new Map(), errored: false });
    expect(emptyRegistry.registryVersionHash).toMatch(/^[a-f0-9]{64}$/);
    invalidateAllFeedsCache();
    const failedRegistry = await getAllActiveFeedsByProviderWithStatus();
    expect(failedRegistry).toEqual({ feeds: new Map(), errored: true, registryVersionHash: null });
  });

  it('backs off provider reads after an aggregate registry outage', async () => {
    const getOracleFeeds = jest.fn();
    const getOracleFeedsWithStatus = jest.fn().mockResolvedValue({ feeds: [], errored: true });
    mockedGetAdminQueries.mockReturnValue({ getOracleFeeds, getOracleFeedsWithStatus } as never);

    await expect(getAllActiveFeedsByProviderWithStatus()).resolves.toMatchObject({
      feeds: new Map(),
      errored: true,
      registryVersionHash: null,
    });
    await expect(getActiveFeedsMap('redstone')).resolves.toEqual(new Map());
    expect(getOracleFeeds).not.toHaveBeenCalled();
  });
  it('reuses one complete registry read for every provider', async () => {
    const getOracleFeeds = jest
      .fn()
      .mockResolvedValue([
        feed('redstone', 'etrUSD_FUNDAMENTAL', 0, 'a'),
        feed('dia', 'BTC', 1, 'b'),
      ]);
    const getOracleFeedsWithStatus = jest.fn().mockResolvedValue({
      feeds: [feed('redstone', 'etrUSD_FUNDAMENTAL', 0, 'a'), feed('dia', 'BTC', 1, 'b')],
      errored: false,
    });
    mockedGetAdminQueries.mockReturnValue({ getOracleFeeds, getOracleFeedsWithStatus } as never);
    await getAllActiveFeedsByProviderWithStatus();
    expect(Array.from((await getActiveFeedsMap('redstone')).values())[0].symbol).toBe(
      'etrUSD_FUNDAMENTAL'
    );
    expect((await getActiveFeedsMap('dia')).size).toBe(1);
    expect((await getActiveFeedsMap('api3')).size).toBe(0);
    expect(getOracleFeedsWithStatus).toHaveBeenCalledTimes(1);
  });

  it('retries a transient registry failure twice with 2s/5s backoff', async () => {
    jest.useFakeTimers();
    try {
      const getOracleFeedsWithStatus = jest
        .fn()
        .mockResolvedValueOnce({ feeds: [], errored: true })
        .mockResolvedValueOnce({ feeds: [], errored: true })
        .mockResolvedValueOnce({ feeds: [], errored: false });
      mockedGetAdminQueries.mockReturnValue({ getOracleFeedsWithStatus } as never);

      const pending = getAllActiveFeedsByProviderWithStatus();
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(7_000);

      await expect(pending).resolves.toMatchObject({ feeds: new Map(), errored: false });
      expect(getOracleFeedsWithStatus).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stays fail-closed after both registry retries are exhausted', async () => {
    jest.useFakeTimers();
    try {
      const getOracleFeedsWithStatus = jest.fn().mockResolvedValue({ feeds: [], errored: true });
      mockedGetAdminQueries.mockReturnValue({ getOracleFeedsWithStatus } as never);

      const pending = getAllActiveFeedsByProviderWithStatus();
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(7_000);

      await expect(pending).resolves.toMatchObject({
        feeds: new Map(),
        errored: true,
        registryVersionHash: null,
      });
      expect(getOracleFeedsWithStatus).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not resurrect an obsolete provider cache after complete registry refresh', async () => {
    const getOracleFeeds = jest
      .fn()
      .mockResolvedValueOnce([feed('dia', 'ETH', 1, 'a')])
      .mockResolvedValueOnce([]);
    const getOracleFeedsWithStatus = jest.fn().mockResolvedValue({ feeds: [], errored: false });
    mockedGetAdminQueries.mockReturnValue({ getOracleFeeds, getOracleFeedsWithStatus } as never);
    await getActiveFeedsMap('dia');
    await getAllActiveFeedsByProviderWithStatus();
    expect((await getActiveFeedsMap('dia')).size).toBe(0);
    expect(getOracleFeeds).toHaveBeenCalledTimes(1);
    expect(getOracleFeedsWithStatus).toHaveBeenCalledTimes(1);
  });
});
