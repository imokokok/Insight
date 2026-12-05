import { getTursoPriceClient, readTursoFeedRegistryPolicy } from '@/lib/turso/price/client';
import { canonicalRegistry, readTursoFeedRegistry } from '@/lib/turso/price/controlPlaneRepository';
import { ensureTursoPriceSchema } from '@/lib/turso/price/schema';

import {
  getActiveFeedsMap,
  getAllActiveFeedRowsWithStatus,
  getAllActiveFeedsByProviderWithStatus,
  invalidateAllFeedsCache,
} from '../dynamicFeedResolver';

jest.mock('@/lib/turso/price/client', () => ({
  getTursoPriceClient: jest.fn(),
  readTursoFeedRegistryPolicy: jest.fn(() => ({ maxAgeMs: 24 * 60 * 60 * 1_000 })),
}));

jest.mock('@/lib/turso/price/schema', () => ({
  ensureTursoPriceSchema: jest.fn(),
}));

jest.mock('@/lib/turso/price/controlPlaneRepository', () => ({
  canonicalRegistry: jest.fn(() => ({ payload: 'test', versionHash: 'a'.repeat(64) })),
  readTursoFeedRegistry: jest.fn(),
}));

const mockTursoClient = {};
const mockedGetTursoPriceClient = getTursoPriceClient as jest.MockedFunction<
  typeof getTursoPriceClient
>;
const mockedReadTursoFeedRegistryPolicy = readTursoFeedRegistryPolicy as jest.MockedFunction<
  typeof readTursoFeedRegistryPolicy
>;
const mockedReadTursoFeedRegistry = readTursoFeedRegistry as jest.MockedFunction<
  typeof readTursoFeedRegistry
>;
const mockedCanonicalRegistry = canonicalRegistry as jest.MockedFunction<typeof canonicalRegistry>;
const mockedEnsureTursoPriceSchema = ensureTursoPriceSchema as jest.MockedFunction<
  typeof ensureTursoPriceSchema
>;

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
  mockedReadTursoFeedRegistry.mockResolvedValue({
    feeds,
    versionHash: 'test-registry-hash',
    publishedAtMs,
  });
}

describe('dynamicFeedResolver Turso authority', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedReadTursoFeedRegistry.mockReset();
    mockedGetTursoPriceClient.mockReturnValue(mockTursoClient as never);
    mockedReadTursoFeedRegistryPolicy.mockReturnValue({ maxAgeMs: 24 * 60 * 60 * 1_000 });
    mockedEnsureTursoPriceSchema.mockResolvedValue(undefined as never);
    mockedCanonicalRegistry.mockReturnValue({ payload: 'test', versionHash: 'a'.repeat(64) });
    invalidateAllFeedsCache();
  });

  it('clears provider caches when the Turso registry is invalidated', async () => {
    setSnapshot([feed('redstone', 'ETH', 0, 'ETH')]);
    expect(Array.from((await getActiveFeedsMap('redstone')).values())[0].symbol).toBe('ETH');
    expect(mockedReadTursoFeedRegistry).toHaveBeenCalledTimes(1);

    invalidateAllFeedsCache();
    setSnapshot([feed('redstone', 'BTC', 0, 'BTC')]);
    expect(Array.from((await getActiveFeedsMap('redstone')).values())[0].symbol).toBe('BTC');
    expect(mockedReadTursoFeedRegistry).toHaveBeenCalledTimes(2);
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
    });
    expect(mockedReadTursoFeedRegistry).toHaveBeenCalledTimes(1);
  });

  it('distinguishes an authoritative empty registry from a missing registry', async () => {
    setSnapshot([]);
    const emptyRegistry = await getAllActiveFeedsByProviderWithStatus();
    expect(emptyRegistry).toMatchObject({ feeds: new Map(), errored: false });
    expect(emptyRegistry.registryVersionHash).toMatch(/^[a-f0-9]{64}$/);

    invalidateAllFeedsCache();
    mockedReadTursoFeedRegistry.mockResolvedValueOnce(null);
    const missingRegistry = await getAllActiveFeedsByProviderWithStatus();
    expect(missingRegistry).toEqual({ feeds: new Map(), errored: true, registryVersionHash: null });
  });

  it('uses the last authoritative Turso snapshot after its 24-hour warning age', async () => {
    setSnapshot([feed('chainlink', 'BTC', 1, 'btc')], Date.now() - 25 * 60 * 60 * 1_000);

    const feeds = await getActiveFeedsMap('chainlink');
    expect(feeds.get('BTC-1')).toMatchObject({ symbol: 'BTC' });
    expect(mockedReadTursoFeedRegistry).toHaveBeenCalledTimes(1);
  });

  it('does not resurrect a provider omitted from a refreshed Turso registry', async () => {
    setSnapshot([feed('dia', 'ETH', 1, 'eth')]);
    expect((await getActiveFeedsMap('dia')).size).toBe(1);

    invalidateAllFeedsCache();
    setSnapshot([]);
    await getAllActiveFeedsByProviderWithStatus();
    expect((await getActiveFeedsMap('dia')).size).toBe(0);
  });

  it('fails closed and backs off Turso reads after an unavailable registry', async () => {
    mockedReadTursoFeedRegistry.mockRejectedValueOnce(new Error('Turso unavailable'));

    await expect(getAllActiveFeedsByProviderWithStatus()).resolves.toMatchObject({
      feeds: new Map(),
      errored: true,
      registryVersionHash: null,
    });
    await expect(getActiveFeedsMap('redstone')).resolves.toEqual(new Map());
    expect(mockedReadTursoFeedRegistry).toHaveBeenCalledTimes(1);
  });
});
