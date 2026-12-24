/** @jest-environment node */

const mockGetAllActiveFeedRowsWithStatus = jest.fn();

jest.mock('@/lib/oracles/utils/dynamicFeedResolver', () => ({
  getAllActiveFeedRowsWithStatus: () => mockGetAllActiveFeedRowsWithStatus(),
}));

type FeedRow = {
  provider: string;
  symbol: string;
  is_active: boolean;
  category?: string | null;
};

const activeFeed = (overrides: Partial<FeedRow> = {}): FeedRow => ({
  provider: 'chainlink',
  symbol: 'BTC/USD',
  is_active: true,
  category: 'crypto',
  ...overrides,
});

async function loadFreshModule() {
  jest.resetModules();
  const symbolsModule = await import('../symbolsService');
  return symbolsModule.loadSymbolsFromDatabase;
}

beforeEach(() => {
  jest.clearAllMocks();
});

it('builds the catalog from active feeds on a successful read', async () => {
  mockGetAllActiveFeedRowsWithStatus.mockResolvedValue({
    feeds: [
      activeFeed(),
      activeFeed({ provider: 'pyth', symbol: 'ETH' }),
      activeFeed({ provider: 'chainlink', symbol: 'ETH' }),
      // Inactive feeds are excluded by the query itself, but the service
      // also guards against them defensively.
      activeFeed({ provider: 'dia', symbol: 'SOL', is_active: false }),
    ],
    errored: false,
  });

  const load = await loadFreshModule();
  const data = await load();

  expect(data.symbols).toContain('BTC');
  expect(data.symbols).toContain('ETH');
  expect(data.oracleSymbols.chainlink).toContain('BTC');
  expect(data.oracleSymbols.pyth).toContain('ETH');
  expect(data.oracleSymbols.dia).toBeDefined();
  expect(data.categories.BTC).toBe('crypto');
});

it('rejects an unavailable registry and recovers on a later read', async () => {
  mockGetAllActiveFeedRowsWithStatus.mockResolvedValueOnce({ feeds: [], errored: true });
  mockGetAllActiveFeedRowsWithStatus.mockResolvedValueOnce({
    feeds: [activeFeed()],
    errored: false,
  });
  const load = await loadFreshModule();
  await expect(load()).rejects.toThrow('Feed registry unavailable');
  expect((await load()).symbols).toEqual(['BTC']);
});

it('keeps a successfully empty registry empty', async () => {
  mockGetAllActiveFeedRowsWithStatus.mockResolvedValue({ feeds: [], errored: false });
  const load = await loadFreshModule();
  expect((await load()).symbols).toEqual([]);
});

it('does not supplement a small registry with unregistered symbols', async () => {
  mockGetAllActiveFeedRowsWithStatus.mockResolvedValue({
    feeds: [activeFeed({ provider: 'pyth', symbol: 'REVIEWED0/USD' })],
    errored: false,
  });
  const load = await loadFreshModule();
  const data = await load();
  expect(data.symbols).toEqual(['REVIEWED0']);
  expect(data.oracleSymbols.pyth).toEqual(['REVIEWED0']);
});
