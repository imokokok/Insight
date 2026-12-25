import {
  FEED_REGISTRY_DEFAULT_MAX_AGE_MS,
  readActiveFeedRegistryFromWorkerIfBound,
} from '@/lib/d1/feedRegistry';

import {
  getActiveFeedsMap,
  getAllActiveFeedRowsWithStatus,
  getAllActiveFeedsByProviderWithStatus,
  invalidateAllFeedsCache,
  resolveRegisteredFeedByBaseSymbol,
} from '../dynamicFeedResolver';

jest.mock('@/lib/d1/feedRegistry', () => ({
  FEED_REGISTRY_DEFAULT_MAX_AGE_MS: 24 * 60 * 60 * 1_000,
  readActiveFeedRegistryFromWorkerIfBound: jest.fn(),
}));
const mockedReadD1Registry = readActiveFeedRegistryFromWorkerIfBound as jest.MockedFunction<
  typeof readActiveFeedRegistryFromWorkerIfBound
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

function setSnapshot(
  feeds: ReturnType<typeof feed>[],
  publishedAtMs = Date.now(),
  providerStatuses?: Array<{ providerId: string; state: 'included' | 'omitted' }>
): void {
  mockedReadD1Registry.mockResolvedValue({
    feeds,
    ...(providerStatuses ? { providerStatuses } : {}),
    version: 'registry-test-v1',
    versionHash: 'a'.repeat(64),
    publishedAtMs,
    freshnessDeadlineMs: publishedAtMs + FEED_REGISTRY_DEFAULT_MAX_AGE_MS,
    sourceCutoffUtc: new Date(publishedAtMs).toISOString(),
    targetSchemaVersion: providerStatuses ? 2 : 1,
  });
}

describe('dynamicFeedResolver D1 authority', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedReadD1Registry.mockReset();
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
      includedProviders: null,
    });
  });

  it('exposes only included providers from a forward-only snapshot', async () => {
    setSnapshot([feed('pyth', 'SOL/USD', 0, 'SOL')], Date.now(), [
      { providerId: 'pyth', state: 'included' },
      { providerId: 'chainlink', state: 'omitted' },
    ]);

    const registry = await getAllActiveFeedsByProviderWithStatus();
    expect(registry.errored).toBe(false);
    expect(Array.from(registry.includedProviders ?? [])).toEqual(['pyth']);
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
  });

  it('fails closed without a D1 snapshot and never falls back to Turso', async () => {
    mockedReadD1Registry.mockResolvedValueOnce(null);

    await expect(getAllActiveFeedsByProviderWithStatus()).resolves.toMatchObject({
      errored: true,
      registryVersionHash: null,
      feeds: new Map(),
    });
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

  it('resolves registered `${base}/USD` rows from a bare base symbol', async () => {
    setSnapshot([
      feed('dia', 'BTC/USD', 0, '0xbtc'),
      feed('band', 'ETH/USD', 0, 'CS:ETH-USD'),
      feed('chainlink', 'BTC/EUR', 1, '0xbtceur'),
    ]);

    await expect(resolveRegisteredFeedByBaseSymbol('dia', 'btc', 0)).resolves.toMatchObject({
      symbol: 'BTC/USD',
      address: '0xbtc',
    });
    await expect(resolveRegisteredFeedByBaseSymbol('band', 'ETH', 0)).resolves.toMatchObject({
      symbol: 'ETH/USD',
      address: 'CS:ETH-USD',
    });
    // Never treat a non-USD pair or a different provider's row as the USD feed.
    await expect(resolveRegisteredFeedByBaseSymbol('chainlink', 'BTC', 1)).resolves.toBeNull();
    await expect(resolveRegisteredFeedByBaseSymbol('dia', 'ETH', 0)).resolves.toBeNull();
  });

  it('fails closed when the D1 registry is unavailable', async () => {
    mockedReadD1Registry.mockResolvedValue(null);
    await expect(resolveRegisteredFeedByBaseSymbol('dia', 'BTC', 0)).resolves.toBeNull();
  });
});
