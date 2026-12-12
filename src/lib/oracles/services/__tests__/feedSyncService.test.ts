import { createServiceRoleClient } from '@/lib/supabase/server';

import {
  CHAINLINK_SOLANA_MAINNET_CAIP2,
  CHAINLINK_SOLANA_STORE_PROGRAM_ID,
} from '../../constants/chainlinkSolana';
import { PYTH_HYPEREVM_SPONSORED_FEEDS } from '../../constants/pythHyperEvm';
import {
  PYTH_SOLANA_PRICE_UPDATE_OWNER_PROGRAM_ID,
  PYTH_SOLANA_SPONSORED_FEEDS,
} from '../../constants/pythSolana';
import { SUPRA_PAIR_INDEX_MAP } from '../../constants/supraConstants';
import { chainlinkSolanaOnChainService } from '../chainlinkSolanaOnChainService';
import { collectProviderSeedFeeds, feedSyncService } from '../feedSyncService';
import { pythHyperEvmOnChainService } from '../pythHyperEvmOnChainService';
import { pythSolanaOnChainService } from '../pythSolanaOnChainService';
import { storkOtherEvmOnChainService } from '../storkOtherEvmOnChainService';
import { getSupraDataService } from '../supraDataService';

jest.mock('@/lib/supabase/server');

const mockedCreateServiceRoleClient = createServiceRoleClient as jest.MockedFunction<
  typeof createServiceRoleClient
>;

describe('feedSyncService seed lifecycle', () => {
  afterEach(() => jest.restoreAllMocks());

  it('does not reactivate existing health-deactivated rows during a metadata seed', async () => {
    const select = jest.fn().mockResolvedValue({ data: [{}], error: null });
    const upsert = jest.fn().mockReturnValue({ select });
    mockedCreateServiceRoleClient.mockReturnValue({
      from: jest.fn().mockReturnValue({ upsert }),
    } as never);

    await feedSyncService.seedSupraFeedsFromHardcoded();

    const rows = upsert.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => !Object.hasOwn(row, 'is_active'))).toBe(true);
  });

  it('fails closed on a fresh Supra snapshot without upstream catalogue proof', async () => {
    mockedCreateServiceRoleClient.mockClear();
    const fetchLatestPrices = jest
      .spyOn(getSupraDataService(), 'fetchLatestPrices')
      .mockImplementation(async (pairIndexes) =>
        pairIndexes.map((pairIndex) => ({
          pairIndex,
          symbol: Object.entries(SUPRA_PAIR_INDEX_MAP).find(([, index]) => index === pairIndex)![0],
          price: 12,
          decimals: 8,
          timestamp: Date.now(),
        }))
      );

    const result = await collectProviderSeedFeeds('supra');

    expect(result.complete).toBe(true);
    expect(result.feeds).toHaveLength(Object.keys(SUPRA_PAIR_INDEX_MAP).length);
    expect(result.discovered).toBe(Object.keys(SUPRA_PAIR_INDEX_MAP).length);
    expect(result.sourceCompleteness).toMatchObject({
      status: 'unverified',
      candidateCount: Object.keys(SUPRA_PAIR_INDEX_MAP).length,
      acceptedCount: Object.keys(SUPRA_PAIR_INDEX_MAP).length,
      rejectedCount: 0,
    });
    expect(result.errors).toEqual([]);
    expect(result.sourceCompleteness).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('reviewed seed snapshot'),
    });
    expect(fetchLatestPrices).toHaveBeenCalled();
    expect(mockedCreateServiceRoleClient).not.toHaveBeenCalled();
  });

  it('captures live Pyth seed rows in memory and still marks the reviewed snapshot unverified', async () => {
    mockedCreateServiceRoleClient.mockClear();
    jest.spyOn(pythSolanaOnChainService, 'getPrices').mockResolvedValue(
      PYTH_SOLANA_SPONSORED_FEEDS.map((feed, index) => ({
        symbol: feed.alias,
        feedId: `0x${feed.id}`,
        price: 1,
        conf: 0,
        exponent: -8,
        publishTime: Math.floor(Date.now() / 1000),
        timestamp: Date.now(),
        confidenceRatio: 0,
        maxAgeSeconds: feed.timeDifferenceSeconds * 2,
        priceDeviationPercent: feed.priceDeviationPercent,
        accountAddress: `PythSolanaAccount${index}`,
        accountOwner: PYTH_SOLANA_PRICE_UPDATE_OWNER_PROGRAM_ID,
        postedSlot: String(index),
        observationSlot: 123_456_789,
        accountDataHash: `0x${index.toString(16).padStart(64, '0')}`,
      })) as never
    );
    jest.spyOn(pythHyperEvmOnChainService, 'getPrices').mockResolvedValue(
      PYTH_HYPEREVM_SPONSORED_FEEDS.map((feed, index) => ({
        alias: feed.alias,
        feedId: feed.feedId ?? (`0x${index.toString(16).padStart(64, '0')}` as `0x${string}`),
        rawPrice: '100',
        rawConfidence: '0',
        price: 1,
        confidence: 0,
        exponent: -8,
        publishTime: Math.floor(Date.now() / 1000),
        timestamp: Date.now(),
        confidenceRatio: 0,
        maxAgeSeconds: feed.timeDifferenceSeconds,
      })) as never
    );

    const result = await collectProviderSeedFeeds('pyth');

    expect(result.complete).toBe(true);
    expect(result.feeds).toHaveLength(result.discovered);
    expect(result.sourceCompleteness).toMatchObject({
      status: 'unverified',
      acceptedCount: result.discovered,
      rejectedCount: 0,
    });
    expect(result.errors).toEqual([]);
    expect(result.sourceCompleteness).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('reviewed seed snapshot'),
    });
    expect(mockedCreateServiceRoleClient).not.toHaveBeenCalled();
  });

  it('rejects a Supra live batch when one reviewed pair index is omitted', async () => {
    mockedCreateServiceRoleClient.mockClear();
    const omittedIndex = Object.values(SUPRA_PAIR_INDEX_MAP)[0];
    jest.spyOn(getSupraDataService(), 'fetchLatestPrices').mockImplementation(async (pairIndexes) =>
      pairIndexes
        .filter((pairIndex) => pairIndex !== omittedIndex)
        .map((pairIndex) => ({
          pairIndex,
          symbol: Object.entries(SUPRA_PAIR_INDEX_MAP).find(([, index]) => index === pairIndex)![0],
          price: 12,
          decimals: 8,
          timestamp: Date.now(),
        }))
    );

    const result = await collectProviderSeedFeeds('supra');

    expect(result.complete).toBe(false);
    expect(result.feeds).toHaveLength(Object.keys(SUPRA_PAIR_INDEX_MAP).length - 1);
    expect(result.errors).toContainEqual(expect.stringContaining('omitted pair index'));
    expect(mockedCreateServiceRoleClient).not.toHaveBeenCalled();
  });

  it('fails a Stork seed collection closed when the on-chain batch omits reviewed feeds', async () => {
    mockedCreateServiceRoleClient.mockClear();
    jest.spyOn(storkOtherEvmOnChainService, 'getPrices').mockResolvedValue([]);

    const result = await collectProviderSeedFeeds('stork');

    expect(result.complete).toBe(false);
    expect(result.feeds).toEqual([]);
    expect(result.errors).toContainEqual(expect.stringContaining('seed validation rejected'));
    expect(mockedCreateServiceRoleClient).not.toHaveBeenCalled();
  });

  it('seeds every currently usable Pyth Solana sponsored feed with its verified account evidence', async () => {
    const select = jest.fn().mockResolvedValue({ data: PYTH_SOLANA_SPONSORED_FEEDS, error: null });
    const upsert = jest.fn().mockReturnValue({ select });
    const registryQuery = {
      select: jest.fn(),
      eq: jest.fn(),
    };
    registryQuery.select.mockReturnValue(registryQuery);
    registryQuery.eq.mockReturnValue(registryQuery);
    Object.assign(registryQuery, {
      then: (resolve: (value: { data: []; error: null }) => unknown) =>
        resolve({ data: [], error: null }),
    });
    mockedCreateServiceRoleClient.mockReturnValue({
      from: jest.fn().mockReturnValueOnce({ upsert }).mockReturnValueOnce(registryQuery),
    } as never);
    jest.spyOn(pythSolanaOnChainService, 'getPrices').mockResolvedValue(
      PYTH_SOLANA_SPONSORED_FEEDS.map((feed, index) => ({
        symbol: feed.alias,
        feedId: `0x${feed.id}`,
        price: 1,
        conf: 0,
        exponent: -8,
        publishTime: Math.floor(Date.now() / 1000),
        timestamp: Date.now(),
        confidenceRatio: 0,
        maxAgeSeconds: feed.timeDifferenceSeconds * 2,
        priceDeviationPercent: feed.priceDeviationPercent,
        accountAddress: `PythSolanaAccount${index}`,
        accountOwner: PYTH_SOLANA_PRICE_UPDATE_OWNER_PROGRAM_ID,
        postedSlot: String(index),
        observationSlot: 123_456_789,
        accountDataHash: `0x${index.toString(16).padStart(64, '0')}`,
      })) as never
    );

    const result = await feedSyncService.seedPythSolanaSponsoredFeeds();

    expect(result).toEqual({
      provider: 'pyth',
      discovered: 37,
      upserted: 37,
      deactivated: 0,
      errors: 0,
    });
    const rows = upsert.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(37);
    expect(rows.find((row) => row.symbol === 'SOL/USD')).toMatchObject({
      chain_id: 0,
      address: 'PythSolanaAccount0',
      source: 'pyth-solana-sponsored-registry',
      metadata: {
        feedId: `0x${PYTH_SOLANA_SPONSORED_FEEDS[0].id}`,
        solanaNetwork: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        shardId: 0,
      },
    });
    expect(rows.find((row) => row.symbol === 'JITOSOL/SOL.RR')?.metadata).toMatchObject({
      quoteType: 'reference-rate',
    });
  });

  it('seeds Chainlink Solana only after the official directory entry passes its native account gates', async () => {
    const select = jest.fn().mockResolvedValue({ data: [{}], error: null });
    const upsert = jest.fn().mockReturnValue({ select });
    const registryQuery = {
      select: jest.fn(),
      eq: jest.fn(),
    };
    registryQuery.select.mockReturnValue(registryQuery);
    registryQuery.eq.mockReturnValue(registryQuery);
    Object.assign(registryQuery, {
      then: (resolve: (value: { data: []; error: null }) => unknown) =>
        resolve({ data: [], error: null }),
    });
    mockedCreateServiceRoleClient.mockReturnValue({
      from: jest.fn().mockReturnValueOnce({ upsert }).mockReturnValueOnce(registryQuery),
    } as never);
    jest.spyOn(chainlinkSolanaOnChainService, 'getOfficialFeeds').mockResolvedValue([
      {
        alias: 'SOL/USD',
        accountAddress: 'CH31Xns5z3M1cTAbKW34jcxPPciazARpijcHj9rxtemt',
        heartbeatSeconds: 60,
        category: 'Crypto',
      },
    ]);
    jest.spyOn(chainlinkSolanaOnChainService, 'getPrices').mockResolvedValue([
      {
        symbol: 'SOL/USD',
        price: 101.25,
        timestamp: Date.now(),
        decimals: 8,
        roundId: '42',
        answer: '10125000000',
        accountAddress: 'CH31Xns5z3M1cTAbKW34jcxPPciazARpijcHj9rxtemt',
        accountOwner: CHAINLINK_SOLANA_STORE_PROGRAM_ID,
        description: 'SOL / USD',
        heartbeatSeconds: 60,
        maxAgeSeconds: 120,
        observationSlot: 460_973_132,
        transmissionSlot: '460973100',
        accountDataHash: `0x${'12'.repeat(32)}`,
      },
    ]);

    await expect(feedSyncService.syncChainlinkSolanaFeeds()).resolves.toEqual({
      provider: 'chainlink',
      discovered: 1,
      upserted: 1,
      deactivated: 0,
      errors: 0,
    });

    const rows = upsert.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      expect.objectContaining({
        provider: 'chainlink',
        symbol: 'SOL/USD',
        chain_id: 0,
        address: 'CH31Xns5z3M1cTAbKW34jcxPPciazARpijcHj9rxtemt',
        source: 'chainlink-solana-rdd',
        metadata: expect.objectContaining({
          solanaNetwork: CHAINLINK_SOLANA_MAINNET_CAIP2,
          accountOwner: CHAINLINK_SOLANA_STORE_PROGRAM_ID,
          roundId: '42',
          heartbeatSeconds: 60,
        }),
      }),
    ]);
  });
});
