import { createServiceRoleClient } from '@/lib/supabase/server';

import { STORK_OTHER_EVM_PUSHED_FEEDS } from '../../constants/storkOtherEvm';
import { seedStorkOtherEvmPushedFeeds } from '../storkOtherEvmFeedSync';
import { storkOtherEvmOnChainService } from '../storkOtherEvmOnChainService';

jest.mock('@/lib/supabase/server');

const mockedCreateServiceRoleClient = createServiceRoleClient as jest.MockedFunction<
  typeof createServiceRoleClient
>;

describe('seedStorkOtherEvmPushedFeeds collection mode', () => {
  afterEach(() => jest.restoreAllMocks());

  it('uses the injected writer and skips Supabase retirement reads in collection mode', async () => {
    const feed = STORK_OTHER_EVM_PUSHED_FEEDS[0];
    jest
      .spyOn(storkOtherEvmOnChainService, 'getPrices')
      .mockResolvedValue([{ feed, encodedAssetId: feed.encodedAssetId }] as never);
    const writeFeeds = jest.fn(async (rows: Array<Record<string, unknown>>) => rows.length);
    mockedCreateServiceRoleClient.mockClear();

    const result = await seedStorkOtherEvmPushedFeeds({
      writeFeeds: writeFeeds as never,
      reconcileRetired: false,
    });

    expect(result.upserted).toBe(1);
    expect(writeFeeds).toHaveBeenCalledTimes(1);
    expect(writeFeeds.mock.calls[0][0][0]).toMatchObject({
      provider: 'stork',
      symbol: feed.alias,
      source: `stork-${feed.chain}-pushed-registry`,
      is_active: true,
    });
    expect(mockedCreateServiceRoleClient).not.toHaveBeenCalled();
  });

  it('keeps the default legacy Supabase writer and does not revive health-deactivated rows', async () => {
    const feed = STORK_OTHER_EVM_PUSHED_FEEDS[0];
    jest
      .spyOn(storkOtherEvmOnChainService, 'getPrices')
      .mockResolvedValue([{ feed, encodedAssetId: feed.encodedAssetId }] as never);
    const selectUpsert = jest.fn().mockResolvedValue({ data: [{}], error: null });
    const upsert = jest.fn().mockReturnValue({ select: selectUpsert });
    const retirementQuery = { select: jest.fn(), eq: jest.fn() };
    retirementQuery.select.mockReturnValue(retirementQuery);
    retirementQuery.eq.mockReturnValue(retirementQuery);
    Object.assign(retirementQuery, {
      then: (resolve: (value: { data: []; error: null }) => unknown) =>
        resolve({ data: [], error: null }),
    });
    const from = jest.fn().mockReturnValueOnce({ upsert }).mockReturnValueOnce(retirementQuery);
    mockedCreateServiceRoleClient.mockReturnValue({ from } as never);

    const result = await seedStorkOtherEvmPushedFeeds();

    expect(result.upserted).toBe(1);
    const rows = upsert.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('is_active');
    expect(upsert).toHaveBeenCalledWith(expect.any(Array), {
      onConflict: 'provider,symbol,chain_id',
    });
    expect(from).toHaveBeenCalledWith('oracle_feeds');
  });
});
