/**
 * Isolated regression test for symbol case-normalization in
 * fetchPriceWithDatabase / fetchHistoricalPricesWithDatabase.
 *
 * User-supplied pairs arrive in arbitrary case (e.g. "btc/usd" from API/MCP
 * callers). `baseSymbol` must be uppercased once so it matches the uppercase
 * feed registry; otherwise a valid lowercase symbol is wrongly rejected as
 * unsupported. The normalized base symbol must be what reaches the client.
 */
import { PriceFetchError } from '@/lib/errors';
import { getDefaultFactory } from '@/lib/oracles/factory';
import { type Blockchain, type OracleProvider } from '@/types/oracle';

import { fetchPriceWithDatabase, fetchHistoricalPricesWithDatabase } from '../databaseOperations';

jest.mock('@/lib/utils/logger', () => ({
  normalizeError: (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }),
}));

const mockClientGetPrice = jest.fn();
const mockClientGetHistoricalPrices = jest.fn();
const mockClientIsSymbolSupported = jest.fn(() => true);
const mockClientGetDefaultChain = jest.fn(() => 'ethereum' as Blockchain);
const mockGetClient = jest.fn();

// Keep the factory mock self-contained inside jest.mock (no const reference,
// which would hit a TDZ under jest's mock hoisting) and re-establish it in
// beforeEach because clearAllMocks resets jest.fn implementations.
jest.mock('@/lib/oracles/factory', () => ({
  getDefaultFactory: jest.fn(() => ({ getClient: mockGetClient })),
}));

const mockGetActiveFeedsMap = jest.fn();
const mockMatchesChainId = jest.fn();
jest.mock('../../utils/dynamicFeedResolver', () => ({
  getActiveFeedsMapWithVersion: async (...args: unknown[]) => ({
    feeds: await mockGetActiveFeedsMap(...args),
    registryVersionHash: null,
    freshnessDeadlineMs: null,
  }),
  matchesChainId: (...args: unknown[]) => mockMatchesChainId(...args),
}));

describe('databaseOperations symbol case normalization', () => {
  const provider: OracleProvider = 'dia';
  const chain: Blockchain = 'ethereum';

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetClient.mockReturnValue({
      getPrice: mockClientGetPrice,
      getHistoricalPrices: mockClientGetHistoricalPrices,
      isSymbolSupported: mockClientIsSymbolSupported,
      getDefaultChain: mockClientGetDefaultChain,
    });
    (getDefaultFactory as jest.Mock).mockReturnValue({ getClient: mockGetClient });

    // Live fetch always fails so the wrapper rethrows PriceFetchError — the
    // assertion is on which symbol the client receives, not on the outcome.
    mockClientGetPrice.mockRejectedValue(new Error('Live fetch disabled in test'));
    mockClientGetHistoricalPrices.mockRejectedValue(new Error('Live fetch disabled in test'));
    mockClientIsSymbolSupported.mockReturnValue(true);
    mockClientGetDefaultChain.mockReturnValue(chain);
    mockMatchesChainId.mockReturnValue(true);
    mockGetActiveFeedsMap.mockResolvedValue(
      new Map([['BTC/USD', { symbol: 'BTC/USD', chain_id: 1 } as unknown as never]])
    );
  });

  it('accepts a lowercase base symbol and normalizes it before the client call', async () => {
    await expect(fetchPriceWithDatabase(provider, 'btc/usd', chain)).rejects.toThrow(
      PriceFetchError
    );

    expect(mockClientGetPrice).toHaveBeenCalledWith('BTC', chain, expect.anything());
  });

  it('leaves an already-uppercase symbol unchanged', async () => {
    await expect(fetchPriceWithDatabase(provider, 'BTC/USD', chain)).rejects.toThrow(
      PriceFetchError
    );

    expect(mockClientGetPrice).toHaveBeenCalledWith('BTC', chain, expect.anything());
  });

  it('normalizes the symbol in the historical fetch path too', async () => {
    await expect(fetchHistoricalPricesWithDatabase(provider, 'btc/usd', chain, 24)).rejects.toThrow(
      PriceFetchError
    );

    expect(mockClientGetHistoricalPrices).toHaveBeenCalledWith('BTC', chain, 24, expect.anything());
  });
});
