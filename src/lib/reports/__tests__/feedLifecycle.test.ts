/** Offline lifecycle regressions: real collectors and clients, simulated upstream and DB. */
import { fetchPriceWithDatabase } from '@/lib/oracles/base/databaseOperations';
import { API3Client } from '@/lib/oracles/clients/api3';
import { getDefaultFactory } from '@/lib/oracles/factory';
import { api3NetworkService } from '@/lib/oracles/services/api3NetworkService';
import {
  getActiveFeedsMap,
  getAllActiveFeedsByProviderWithStatus,
} from '@/lib/oracles/utils/dynamicFeedResolver';
import { type OracleFeed, DatabaseQueries } from '@/lib/supabase/queries';
import { createServiceRoleClient, getAdminQueries } from '@/lib/supabase/server';

import { collectSnapshot } from '../snapshotCollector';

jest.mock('@/lib/oracles/factory', () => ({
  ...jest.requireActual('@/lib/oracles/factory'),
  getDefaultFactory: jest.fn(),
}));
jest.mock('@/lib/oracles/services/api3NetworkService');
jest.mock('@/lib/supabase/server');
jest.mock('@/lib/oracles/utils/dynamicFeedResolver', () => ({
  getActiveFeedsMap: jest.fn(),
  getAllActiveFeedsByProviderWithStatus: jest.fn(),
  invalidateAllFeedsCache: jest.fn(),
  matchesChainId: (feed: { chain_id: number }, chainId: number) =>
    feed.chain_id === 0 || feed.chain_id === chainId,
}));
jest.mock('@/lib/oracles/utils/storage', () => ({
  supportsPricePersistence: (provider: string) => !['chainlink', 'api3'].includes(provider),
  savePricesToDatabase: async () => 0,
  shouldUseDatabase: () => false,
  savePriceToDatabase: () => Promise.resolve(true),
}));
jest.mock('@/lib/reports/hourlySnapshotPersistence', () => ({
  upsertHourlySnapshots: () => Promise.resolve(1),
}));

const feed = (symbol: string): OracleFeed => ({
  id: symbol,
  provider: 'redstone',
  symbol,
  chain_id: 0,
  address: symbol,
  name: symbol,
  decimals: 8,
  category: 'crypto',
  metadata: null,
  is_active: true,
  source: 'redstone-api',
});
const price = (symbol: string) => ({
  provider: 'redstone',
  symbol,
  price: 100,
  timestamp: Date.now(),
  chain: 'ethereum',
});

function setup(feeds = [feed('ETH')]) {
  const getPrice = jest.fn();
  (getDefaultFactory as jest.Mock).mockReturnValue({
    getClient: () => ({
      getPrice,
      isSymbolSupported: () => false,
      getDefaultChain: () => 'ethereum',
      getSupportedSymbols: () => [],
    }),
  });
  (getActiveFeedsMap as jest.Mock).mockResolvedValue(new Map(feeds.map((f) => [f.symbol, f])));
  (getAllActiveFeedsByProviderWithStatus as jest.Mock).mockResolvedValue({
    feeds: new Map([['redstone', feeds]]),
    errored: false,
  });
  const admin = {
    updateFeedHealth: jest.fn().mockResolvedValue(undefined),
    batchUpdateFeedHealth: jest.fn().mockResolvedValue({ updated: 1 }),
    deactivateStaleFeeds: jest.fn().mockResolvedValue(0),
    getOracleFeeds: jest.fn().mockResolvedValue([]),
    markFeedReactivationAttempts: jest.fn().mockResolvedValue(undefined),
  };
  (getAdminQueries as jest.Mock).mockReturnValue(admin);
  return { getPrice, admin };
}

it('health-checks non-report feeds on each selected round without adding report rows', async () => {
  const { getPrice, admin } = setup([feed('ETH'), feed('HYPE')]);
  getPrice.mockRejectedValue(new Error('upstream unavailable'));
  for (let i = 0; i < 3; i++) {
    const result = await collectSnapshot();
    expect(result.inputs.map((r) => r.symbol)).toEqual(['ETH']);
  }
  expect(getPrice.mock.calls.map((c) => c[0])).toEqual([
    'ETH',
    'HYPE',
    'ETH',
    'HYPE',
    'ETH',
    'HYPE',
  ]);
  expect(
    admin.batchUpdateFeedHealth.mock.calls.every(([updates]) =>
      updates.some(
        (u: { symbol: string; isSuccess: boolean }) => u.symbol === 'HYPE' && !u.isSuccess
      )
    )
  ).toBe(true);
});

it('samples every USD-denominated report feed in registry order across chains', async () => {
  const feeds = [
    { ...feed('ETH/USD'), chain_id: 1 },
    { ...feed('eth/USDC'), chain_id: 10 },
    { ...feed('ETH/EUR'), chain_id: 42161 },
    feed('ETH'),
    feed('HYPE'),
  ];
  const { getPrice, admin } = setup(feeds);
  getPrice.mockRejectedValue(new Error('upstream unavailable'));

  const result = await collectSnapshot(undefined, { includeAdditionalHealthChecks: false });
  expect(
    result.results
      .filter((item) => !item.skipped)
      .map((item) => [item.symbol, item.feedSymbol, item.feedChainId])
  ).toEqual([
    ['ETH', 'ETH/USD', 1],
    ['ETH', 'eth/USDC', 10],
    ['ETH', 'ETH', 0],
  ]);
  expect(admin.batchUpdateFeedHealth.mock.calls[0][0]).toEqual([
    { provider: 'redstone', symbol: 'ETH/USD', chainId: 1, isSuccess: false },
    { provider: 'redstone', symbol: 'eth/USDC', chainId: 10, isSuccess: false },
    { provider: 'redstone', symbol: 'ETH', chainId: 0, isSuccess: false },
  ]);
});

it('resets live failure streaks on successful upstream reads', async () => {
  const { getPrice, admin } = setup([feed('HYPE')]);
  let failures = 0;
  admin.updateFeedHealth.mockImplementation(async (_p, _s, _c, success) => {
    failures = success ? 0 : failures + 1;
  });
  for (const ok of [false, true, false, true, false]) {
    if (ok) getPrice.mockResolvedValue(price('HYPE'));
    else getPrice.mockRejectedValue(new Error('transient failure'));
    await fetchPriceWithDatabase('redstone', 'HYPE', undefined, false).catch(() => undefined);
    await Promise.resolve();
  }
  expect(failures).toBe(1);
  expect(admin.updateFeedHealth.mock.calls.map((c) => c[3])).toEqual([
    false,
    true,
    false,
    true,
    false,
  ]);
});

it('records an expired API3 price as failed', async () => {
  const { admin } = setup();
  const api3Feed = { ...feed('ETH/USD'), provider: 'api3', chain_id: 1, address: 'ETH/USD' };
  (getActiveFeedsMap as jest.Mock).mockResolvedValue(new Map([['ETH/USD', api3Feed]]));
  (getAllActiveFeedsByProviderWithStatus as jest.Mock).mockResolvedValue({
    feeds: new Map([['api3', [api3Feed]]]),
    errored: false,
  });
  (api3NetworkService.getPrice as jest.Mock).mockResolvedValue({
    price: 100,
    timestamp: Date.now() - 90 * 86400000,
    dataAge: 90 * 86400,
    confidence: 0.98,
    decimals: 18,
    dapiName: 'ETH/USD',
    source: 'api3-dapi-ethereum',
  });
  const api3 = new API3Client();
  (getDefaultFactory as jest.Mock).mockReturnValue({
    getClient: (p: string) => (p === 'api3' ? api3 : { isSymbolSupported: () => false }),
  });
  const result = await collectSnapshot();
  expect(result.inputs[0].isSuccess).toBe(false);
  expect(admin.batchUpdateFeedHealth.mock.calls[0][0][0].isSuccess).toBe(false);
});

it('rotates bounded health batches through documented non-report candidates', async () => {
  const feeds = Array.from({ length: 205 }, (_, i) => feed(`PT-kHYPE-${i}`));
  const outsidePlan = feed('ADA');
  const { getPrice, admin } = setup([...feeds, outsidePlan]);
  getPrice.mockRejectedValue(new Error('upstream unavailable'));
  admin.batchUpdateFeedHealth.mockImplementation(async (updates: Array<{ symbol: string }>) => {
    for (const update of updates) {
      const row = feeds.find((f) => f.symbol === update.symbol)!;
      row.last_failure_at = new Date().toISOString();
    }
    return { updated: updates.length };
  });
  for (let i = 0; i < 3; i++) {
    getPrice.mockClear();
    const result = await collectSnapshot();
    expect(getPrice.mock.calls.length).toBeLessThanOrEqual(100);
    expect(result.inputs).toEqual([]);
  }
  expect(feeds.every((f) => f.last_failure_at)).toBe(true);
  expect(outsidePlan.last_failure_at).toBeUndefined();
});

it('leaves forced snapshot outcomes to the batch updater without double-counting', async () => {
  const { getPrice, admin } = setup();
  getPrice.mockRejectedValue(new Error('failed probe'));
  await fetchPriceWithDatabase('redstone', 'ETH', undefined, false, true).catch(() => undefined);
  getPrice.mockResolvedValue(price('ETH'));
  await fetchPriceWithDatabase('redstone', 'ETH', undefined, false, true);
  expect(admin.updateFeedHealth).not.toHaveBeenCalled();
});

it('preserves the smaller HTTP fallback sampling budget', async () => {
  const { getPrice, admin } = setup([feed('ETH'), feed('HYPE')]);
  getPrice.mockResolvedValue(price('ETH'));
  await collectSnapshot(undefined, { includeAdditionalHealthChecks: false });
  expect(getPrice.mock.calls.map((c) => c[0])).toEqual(['ETH']);
  expect(admin.batchUpdateFeedHealth.mock.calls[0][0]).toHaveLength(1);
});

it('accepts API3 prices inside the established 48-hour grace period', async () => {
  setup();
  (api3NetworkService.getPrice as jest.Mock).mockResolvedValue({
    price: 100,
    timestamp: Date.now() - 48 * 3600000,
    dataAge: 48 * 3600,
    confidence: 0.98,
    decimals: 18,
    dapiName: 'ETH/USD',
    source: 'api3-dapi-ethereum',
  });
  const api3 = new API3Client();
  await expect(api3.getPrice('ETH')).resolves.toMatchObject({ price: 100 });
});
