import {
  FEED_REGISTRY_DEFAULT_MAX_AGE_MS,
  readActiveFeedRegistryFromWorkerIfBound,
} from '@/lib/d1/feedRegistry';
import { getTursoPriceClient, readTursoFeedRegistryPolicy } from '@/lib/turso/price/client';
import { readTursoFeedRegistry } from '@/lib/turso/price/controlPlaneRepository';
import { ensureTursoPriceSchema } from '@/lib/turso/price/schema';

import {
  getActiveFeedsMap,
  getAllActiveFeedRowsWithStatus,
  getAllActiveFeedsByProviderWithStatus,
  invalidateAllFeedsCache,
} from '../dynamicFeedResolver';

jest.mock('@/lib/d1/feedRegistry', () => ({
  FEED_REGISTRY_DEFAULT_MAX_AGE_MS: 24 * 60 * 60 * 1_000,
  readActiveFeedRegistryFromWorkerIfBound: jest.fn(),
}));
jest.mock('@/lib/turso/price/client', () => ({
  getTursoPriceClient: jest.fn(),
  readTursoFeedRegistryPolicy: jest.fn(() => ({ maxAgeMs: 24 * 60 * 60 * 1_000 })),
}));
jest.mock('@/lib/turso/price/schema', () => ({ ensureTursoPriceSchema: jest.fn() }));
jest.mock('@/lib/turso/price/controlPlaneRepository', () => ({
  readTursoFeedRegistry: jest.fn(),
}));

const mockedReadD1Registry = readActiveFeedRegistryFromWorkerIfBound as jest.MockedFunction<
  typeof readActiveFeedRegistryFromWorkerIfBound
>;
const mockedGetTursoPriceClient = getTursoPriceClient as jest.MockedFunction<
  typeof getTursoPriceClient
>;
const mockedReadTursoFeedRegistryPolicy = readTursoFeedRegistryPolicy as jest.MockedFunction<
  typeof readTursoFeedRegistryPolicy
>;
const mockedReadTursoFeedRegistry = readTursoFeedRegistry as jest.MockedFunction<
  typeof readTursoFeedRegistry
>;
const mockedEnsureTursoPriceSchema = ensureTursoPriceSchema as jest.MockedFunction<
  typeof ensureTursoPriceSchema
>;

afterEach(() => jest.useRealTimers());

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
    is_active: true as const,
    source: 'test',
    metadata: null,
  };
}

function setSnapshot(feeds: ReturnType<typeof feed>[], publishedAtMs = Date.now()): void {
  mockedReadD1Registry.mockResolvedValue({
    feeds,
    version: 'registry-test-v1',
    versionHash: 'a'.repeat(64),
    publishedAtMs,
    freshnessDeadlineMs: publishedAtMs + FEED_REGISTRY_DEFAULT_MAX_AGE_MS,
    sourceCutoffUtc: new Date(publishedAtMs).toISOString(),
    targetSchemaVersion: 1,
  });
}

describe('dynamicFeedResolver D1 authority', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedReadD1Registry.mockReset();
    mockedReadTursoFeedRegistry.mockReset();
    mockedGetTursoPriceClient.mockReturnValue({} as never);
    mockedReadTursoFeedRegistryPolicy.mockReturnValue({ maxAgeMs: 24 * 60 * 60 * 1_000 });
    mockedEnsureTursoPriceSchema.mockResolvedValue(undefined as never);
    invalidateAllFeedsCache();
  });

  it('clears provider caches when the D1 registry is invalidated', async () => {
    setSnapshot([feed('redstone', 'ETH', 0, 'ETH')]);
    expect(Array.from((await getActiveFeedsMap('redstone')).values())[0].symbol).toBe('ETH');
    expect(mockedReadD1Registry).toHaveBeenCalledTimes(1);

    invalidateAllFeedsCache();
    setSnapshot([feed('redstone', 'BTC', 0, 'BTC')]);
    expect(Array.from((await getActiveFeedsMap('redstone')).values())[0].symbol).toBe('BTC');
    expect(mockedReadD1Registry).toHaveBeenCalledTimes(2);
  });

  it('shares complete raw registry rows with catalog consumers', async () => {
    const rows = [feed('chainlink', 'BTC', 0, 'btc'), feed('twap-token', 'WETH', 1, 'weth')];
    setSnapshot(rows);

    await expect(getAllActiveFeedRowsWithStatus()).resolves.toEqual({
      feeds: rows,
      errored: false,
    });
    await expect(getAllActiveFeedsByProviderWithStatus()).resolves.toMatchObject({
      errored: false,
      registryVersionHash: 'a'.repeat(64),
    });
    expect(mockedReadD1Registry).toHaveBeenCalledTimes(1);
  });

  it('distinguishes an authoritative empty registry from an unavailable registry', async () => {
    setSnapshot([]);
    const emptyRegistry = await getAllActiveFeedsByProviderWithStatus();
    expect(emptyRegistry).toMatchObject({ feeds: new Map(), errored: false });
    expect(emptyRegistry.registryVersionHash).toBe('a'.repeat(64));

    invalidateAllFeedsCache();
    mockedReadD1Registry.mockRejectedValueOnce(new Error('D1 registry unavailable'));
    const unavailableRegistry = await getAllActiveFeedsByProviderWithStatus();
    expect(unavailableRegistry).toEqual({
      feeds: new Map(),
      errored: true,
      registryVersionHash: null,
      freshnessDeadlineMs: null,
    });
  });

  it('does not resurrect a provider omitted from a refreshed D1 registry', async () => {
    setSnapshot([feed('dia', 'ETH', 1, 'eth')]);
    expect((await getActiveFeedsMap('dia')).size).toBe(1);

    invalidateAllFeedsCache();
    setSnapshot([]);
    await getAllActiveFeedsByProviderWithStatus();
    expect((await getActiveFeedsMap('dia')).size).toBe(0);
  });

  it('fails closed and backs off D1 reads after an unavailable registry', async () => {
    mockedReadD1Registry.mockRejectedValueOnce(new Error('D1 unavailable'));

    await expect(getAllActiveFeedsByProviderWithStatus()).resolves.toMatchObject({
      feeds: new Map(),
      errored: true,
      registryVersionHash: null,
    });
    await expect(getActiveFeedsMap('redstone')).resolves.toEqual(new Map());
    expect(mockedReadD1Registry).toHaveBeenCalledTimes(1);
    expect(mockedReadTursoFeedRegistry).not.toHaveBeenCalled();
  });

  it('uses the existing Turso registry only before the D1 binding is installed', async () => {
    const rows = [feed('chainlink', 'BTC', 1, 'btc')];
    mockedReadD1Registry.mockResolvedValueOnce(null);
    mockedReadTursoFeedRegistry.mockResolvedValueOnce({
      feeds: rows,
      versionHash: 'b'.repeat(64),
      publishedAtMs: Date.now(),
    });

    await expect(getAllActiveFeedsByProviderWithStatus()).resolves.toMatchObject({
      errored: false,
      registryVersionHash: 'b'.repeat(64),
      feeds: new Map([['chainlink', rows]]),
    });
    expect(mockedReadTursoFeedRegistry).toHaveBeenCalledTimes(1);
  });

  it('expires the warm D1 cache at the registry source freshness deadline', async () => {
    const initialTime = Date.now();
    jest.useFakeTimers().setSystemTime(initialTime);
    const rows = [feed('chainlink', 'BTC', 1, 'btc')];
    setSnapshot(rows, initialTime - FEED_REGISTRY_DEFAULT_MAX_AGE_MS + 1);

    await expect(getAllActiveFeedsByProviderWithStatus()).resolves.toMatchObject({
      errored: false,
    });
    jest.setSystemTime(initialTime + 1);
    await expect(getAllActiveFeedsByProviderWithStatus()).resolves.toMatchObject({
      errored: false,
    });
    expect(mockedReadD1Registry).toHaveBeenCalledTimes(1);

    jest.setSystemTime(initialTime + 2);
    mockedReadD1Registry.mockRejectedValueOnce(new Error('stale D1 snapshot'));
    await expect(getAllActiveFeedsByProviderWithStatus()).resolves.toMatchObject({
      feeds: new Map(),
      errored: true,
      registryVersionHash: null,
    });
    await expect(getActiveFeedsMap('chainlink')).resolves.toEqual(new Map());
    expect(mockedReadD1Registry).toHaveBeenCalledTimes(2);
  });
});
