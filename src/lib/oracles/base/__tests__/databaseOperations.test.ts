import { PriceFetchError, UnsupportedSymbolError } from '@/lib/errors';
import { getDefaultFactory } from '@/lib/oracles/factory';
import { Blockchain, OracleProvider, type PriceData } from '@/types/oracle';

import { fetchPriceWithDatabase, fetchHistoricalPricesWithDatabase } from '../databaseOperations';

jest.mock('@/lib/utils/logger', () => ({
  normalizeError: (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
  createLogger: () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  }),
}));

const mockClientGetPrice = jest.fn();
const mockClientGetHistoricalPrices = jest.fn();
const mockClientClearCache = jest.fn();
const mockClientIsSymbolSupported = jest.fn(() => true);
const mockClientGetSupportedSymbols = jest.fn(() => [mockSymbol]);
const mockClientGetDefaultChain = jest.fn(() => mockChain);
const mockGetClient = jest.fn(() => ({
  getPrice: mockClientGetPrice,
  getHistoricalPrices: mockClientGetHistoricalPrices,
  clearCache: mockClientClearCache,
  isSymbolSupported: mockClientIsSymbolSupported,
  getSupportedSymbols: mockClientGetSupportedSymbols,
  getDefaultChain: mockClientGetDefaultChain,
}));

jest.mock('@/lib/oracles/factory', () => ({
  getDefaultFactory: jest.fn(() => ({
    getClient: mockGetClient,
  })),
}));

const mockGetActiveFeedsMap = jest.fn();

jest.mock('../../utils/dynamicFeedResolver', () => ({
  getActiveFeedsMapWithVersion: async (...args: unknown[]) => ({
    feeds: await mockGetActiveFeedsMap(...args),
    registryVersionHash: null,
    freshnessDeadlineMs: null,
  }),
  matchesChainId: (feed: { chain_id: number }, targetChainId: number) =>
    feed.chain_id === 0 || feed.chain_id === targetChainId,
}));

describe('databaseOperations (D1-only, legacy stores retired)', () => {
  const mockProvider: OracleProvider = 'dia';
  const mockSymbol = 'BTC';
  const mockChain: Blockchain = 'ethereum';

  const createMockPriceData = (overrides?: Partial<PriceData>): PriceData => ({
    provider: mockProvider,
    symbol: mockSymbol,
    chain: mockChain,
    price: 50000,
    timestamp: Date.now(),
    decimals: 8,
    confidence: 0.99,
    source: 'test',
    feedId: 'feed',
    ...overrides,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockClientGetPrice.mockReset().mockRejectedValue(new Error('Live fetch disabled in tests'));
    mockClientGetHistoricalPrices
      .mockReset()
      .mockRejectedValue(new Error('Live fetch disabled in tests'));
    mockClientClearCache.mockReset();
    mockClientIsSymbolSupported.mockReset().mockReturnValue(true);
    mockClientGetSupportedSymbols.mockReset().mockReturnValue([mockSymbol]);
    mockClientGetDefaultChain.mockReset().mockReturnValue(mockChain);
    mockGetActiveFeedsMap
      .mockReset()
      .mockResolvedValue(new Map([['BTC', { symbol: 'BTC', chain_id: 0, address: 'feed' }]]));
    mockGetClient.mockReset().mockReturnValue({
      getPrice: mockClientGetPrice,
      getHistoricalPrices: mockClientGetHistoricalPrices,
      clearCache: mockClientClearCache,
      isSymbolSupported: mockClientIsSymbolSupported,
      getSupportedSymbols: mockClientGetSupportedSymbols,
      getDefaultChain: mockClientGetDefaultChain,
    });
    (getDefaultFactory as jest.Mock).mockReset().mockReturnValue({ getClient: mockGetClient });
  });

  describe('feed identity and error semantics', () => {
    it('returns the live price without touching any legacy store', async () => {
      const livePrice = createMockPriceData();
      mockClientGetPrice.mockResolvedValue(livePrice);

      const result = await fetchPriceWithDatabase(mockProvider, mockSymbol, mockChain);

      expect(result).toMatchObject(livePrice);
      // No Turso cache read and no Supabase feed-health write: the legacy
      // price cache and oracle_feeds health columns are retired.
      expect(mockClientGetPrice).toHaveBeenCalledTimes(1);
    });

    it('excludes calculated registry prices from independent quorum', async () => {
      mockGetActiveFeedsMap.mockResolvedValue(
        new Map([
          [
            'BTC',
            {
              symbol: 'BTC',
              chain_id: 0,
              address: 'feed',
              decimals: 8,
              metadata: { countsAsIndependentPrice: false },
            },
          ],
        ])
      );
      mockClientGetPrice.mockResolvedValue(createMockPriceData());
      const result = await fetchPriceWithDatabase(mockProvider, mockSymbol, mockChain);
      expect(result.countsTowardOracleQuorum).toBe(false);
    });

    it('uses the client default chain when the caller omits a chain', async () => {
      const livePrice = createMockPriceData();
      mockClientGetPrice.mockResolvedValue(livePrice);

      const result = await fetchPriceWithDatabase(mockProvider, mockSymbol, undefined);

      expect(result).toMatchObject(livePrice);
      expect(mockClientGetDefaultChain).toHaveBeenCalled();
    });

    it('preserves UnsupportedSymbolError instead of wrapping it', async () => {
      mockGetActiveFeedsMap.mockResolvedValue(
        new Map([['ETH', { symbol: 'ETH', chain_id: 1 } as unknown as never]])
      );

      mockClientIsSymbolSupported.mockReturnValue(false);

      await expect(fetchPriceWithDatabase(mockProvider, 'DOGE', mockChain)).rejects.toThrow(
        UnsupportedSymbolError
      );
      expect(mockClientGetPrice).not.toHaveBeenCalled();
    });

    it('fetches the exact discovered RedStone feed instead of a sibling pair', async () => {
      mockClientGetPrice.mockResolvedValue(createMockPriceData());
      mockGetActiveFeedsMap.mockResolvedValue(
        new Map([
          [
            'etrUSD_FUNDAMENTAL',
            { symbol: 'etrUSD_FUNDAMENTAL', chain_id: 0, address: 'feed' } as unknown as never,
          ],
          ['ETR/USD', { symbol: 'ETR/USD', chain_id: 0, address: 'feed' } as unknown as never],
        ])
      );

      await fetchPriceWithDatabase(
        OracleProvider.REDSTONE,
        'etrUSD_FUNDAMENTAL',
        mockChain,
        false,
        undefined,
        'etrUSD_FUNDAMENTAL'
      );

      expect(mockClientGetPrice).toHaveBeenCalledWith(
        'etrUSD_FUNDAMENTAL',
        mockChain,
        expect.anything()
      );
    });

    it('wraps an unexpected live failure in PriceFetchError without serving a legacy fallback', async () => {
      mockGetActiveFeedsMap.mockResolvedValue(
        new Map([['BTC', { symbol: 'BTC', chain_id: 0, address: 'feed' } as unknown as never]])
      );
      mockClientGetPrice.mockRejectedValue(new Error('upstream timeout'));

      await expect(fetchPriceWithDatabase(mockProvider, mockSymbol, mockChain)).rejects.toThrow(
        PriceFetchError
      );
    });

    it('preserves client-level PriceFetchError instances', async () => {
      mockGetActiveFeedsMap.mockResolvedValue(
        new Map([['BTC', { symbol: 'BTC', chain_id: 0, address: 'feed' } as unknown as never]])
      );
      const original = new PriceFetchError('boom', { provider: mockProvider, symbol: mockSymbol });
      mockClientGetPrice.mockRejectedValue(original);

      await expect(fetchPriceWithDatabase(mockProvider, mockSymbol, mockChain)).rejects.toBe(
        original
      );
    });

    it('does not fetch an unregistered source when the registry is unavailable', async () => {
      mockGetActiveFeedsMap.mockRejectedValue(new Error('D1 unavailable'));
      await expect(fetchPriceWithDatabase(mockProvider, mockSymbol, mockChain)).rejects.toThrow(
        PriceFetchError
      );
      expect(mockClientGetPrice).not.toHaveBeenCalled();
    });

    it('does not use a static client symbol when the registry is empty', async () => {
      mockGetActiveFeedsMap.mockResolvedValue(new Map());
      await expect(fetchPriceWithDatabase(mockProvider, mockSymbol, mockChain)).rejects.toThrow(
        UnsupportedSymbolError
      );
      expect(mockClientGetPrice).not.toHaveBeenCalled();
    });

    it('prefers an exact-chain Supra row over a chain-agnostic DORA row on BNB', async () => {
      const contract = '0xd02cc7a670047b6b012556a88e275c685d25e0c9';
      mockGetActiveFeedsMap.mockResolvedValue(
        new Map([
          [
            'ETH/USD-0',
            {
              symbol: 'ETH/USD',
              chain_id: 0,
              address: 'pair:19',
              decimals: 8,
              metadata: { pairIndex: 19 },
            },
          ],
          [
            'ETH/USD-56',
            {
              symbol: 'ETH/USD',
              chain_id: 56,
              address: contract,
              decimals: 8,
              metadata: {
                pairIndex: 19,
                contractAddress: contract,
                method: 'getSvalue(uint256)+freshness-gate',
              },
            },
          ],
        ])
      );
      mockClientGetPrice.mockResolvedValue(
        createMockPriceData({
          provider: OracleProvider.SUPRA,
          symbol: 'ETH',
          feedId: `${contract}:19`,
          pairIndex: 19,
        } as Partial<PriceData>)
      );

      const result = await fetchPriceWithDatabase(
        OracleProvider.SUPRA,
        'ETH',
        Blockchain.BNB_CHAIN
      );
      expect(result.feedObservation?.sourceType).toBe('push_oracle');
      expect(mockClientGetPrice).toHaveBeenCalledWith(
        'ETH',
        Blockchain.BNB_CHAIN,
        expect.anything()
      );
    });

    it('clears the client cache only on forced refresh', async () => {
      mockClientGetPrice.mockResolvedValue(createMockPriceData());

      await fetchPriceWithDatabase(mockProvider, mockSymbol, mockChain, true);

      expect(mockClientClearCache).toHaveBeenCalledTimes(1);
    });
  });

  describe('historical prices', () => {
    it('serves live history without a legacy Turso cache read', async () => {
      const rows = [createMockPriceData()];
      mockClientGetHistoricalPrices.mockResolvedValue(rows);

      const result = await fetchHistoricalPricesWithDatabase(
        mockProvider,
        mockSymbol,
        mockChain,
        24
      );

      expect(result).toBe(rows);
      expect(mockClientGetHistoricalPrices).toHaveBeenCalledWith(
        mockSymbol,
        mockChain,
        24,
        expect.anything()
      );
    });

    it('rejects unsupported symbols before the live history fetch', async () => {
      mockGetActiveFeedsMap.mockResolvedValue(
        new Map([['ETH', { symbol: 'ETH', chain_id: 1 } as unknown as never]])
      );

      mockClientIsSymbolSupported.mockReturnValue(false);

      await expect(
        fetchHistoricalPricesWithDatabase(mockProvider, 'DOGE', mockChain, 24)
      ).rejects.toThrow(UnsupportedSymbolError);
      expect(mockClientGetHistoricalPrices).not.toHaveBeenCalled();
    });
  });
});
