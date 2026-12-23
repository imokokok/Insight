import {
  readActiveFeedRegistryFromWorkerIfBound,
  FeedRegistryUnavailableError,
} from '@/lib/d1/feedRegistry';
import { resolveHourlySnapshotsD1Database } from '@/lib/d1/hourlySnapshotsRepository';

import { listOracleFeeds, getRegistryFeedFreshness } from '../feedListingService';

jest.mock('@/lib/d1/feedRegistry', () => {
  const actual = jest.requireActual('@/lib/d1/feedRegistry');
  return {
    ...actual,
    readActiveFeedRegistryFromWorkerIfBound: jest.fn(),
  };
});
jest.mock('@/lib/d1/hourlySnapshotsRepository');

const mockedReadRegistry = readActiveFeedRegistryFromWorkerIfBound as jest.MockedFunction<
  typeof readActiveFeedRegistryFromWorkerIfBound
>;
const mockedResolveSnapshots = resolveHourlySnapshotsD1Database as jest.MockedFunction<
  typeof resolveHourlySnapshotsD1Database
>;

function registryFeed(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'one',
    provider: 'pyth',
    symbol: 'ETH/USD',
    chain_id: 1,
    address: '0xabc',
    name: 'ETH/USD (pyth)',
    decimals: 8,
    category: 'crypto',
    is_active: true,
    source: 'pyth',
    metadata: { quoteType: 'direct' },
    ...overrides,
  } as never;
}

describe('listOracleFeeds (D1 registry)', () => {
  it('lists registry feeds with neutral health defaults and applies filters/pagination', async () => {
    mockedReadRegistry.mockResolvedValue({
      feeds: [
        registryFeed(),
        registryFeed({ id: 'two', symbol: 'SOL/USD', chain_id: 101, is_active: false }),
        registryFeed({ id: 'three', symbol: 'USDC/USD', category: 'stablecoin' }),
      ],
      version: 'v1-test',
      versionHash: 'hash',
      publishedAtMs: Date.now(),
      freshnessDeadlineMs: Date.now() + 1000,
      sourceCutoffUtc: new Date().toISOString(),
      targetSchemaVersion: 2,
    } as never);

    const result = await listOracleFeeds({
      provider: 'pyth',
      category: 'crypto',
      isActive: true,
      limit: 25,
      offset: 0,
    });

    expect(result.total).toBe(1);
    expect(result.feeds).toHaveLength(1);
    expect(result.feeds[0]).toMatchObject({
      id: 'one',
      provider: 'pyth',
      symbol: 'ETH/USD',
      quote_type: 'direct',
      consecutive_failures: 0,
      last_success_at: null,
      last_failure_at: null,
    });
  });

  it('paginates in memory over the registry snapshot', async () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      registryFeed({ id: `f${i}`, symbol: `S${i}/USD` })
    );
    mockedReadRegistry.mockResolvedValue({
      feeds: many,
      version: 'v1-test',
      versionHash: 'hash',
      publishedAtMs: Date.now(),
      freshnessDeadlineMs: Date.now() + 1000,
      sourceCutoffUtc: new Date().toISOString(),
      targetSchemaVersion: 2,
    } as never);

    const page = await listOracleFeeds({ limit: 2, offset: 2 });
    expect(page.total).toBe(5);
    expect(page.feeds.map((f) => f.id)).toEqual(['f2', 'f3']);
  });

  it('fails closed when the registry binding is absent', async () => {
    mockedReadRegistry.mockResolvedValue(null);
    await expect(listOracleFeeds({ limit: 100, offset: 0 })).rejects.toThrow(
      'registry binding absent or unloaded'
    );
    await expect(listOracleFeeds({ limit: 100, offset: 0 })).rejects.toBeInstanceOf(
      FeedRegistryUnavailableError
    );
  });
});
