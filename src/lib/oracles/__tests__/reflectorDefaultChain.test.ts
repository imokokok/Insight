import { fetchPriceWithDatabase } from '@/lib/oracles/base/databaseOperations';
import { Blockchain, OracleProvider } from '@/types/oracle';

import { ReflectorClient } from '../clients/reflector';
import { getBlockchainByChainId } from '../constants/chainMapping';

const mockFetchLatestPrice = jest.fn();

jest.mock('../services/reflectorDataService', () => ({
  getReflectorDataService: () => ({ fetchLatestPrice: mockFetchLatestPrice }),
}));

jest.mock('../factory', () => ({
  getDefaultFactory: () => ({ getClient: () => new ReflectorClient() }),
}));

jest.mock('../utils/dynamicFeedResolver', () => {
  const reflectorRegistryFeed = {
    provider: 'reflector',
    symbol: 'BTC/USD',
    chain_id: 0,
    address: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    decimals: 14,
  };
  return {
    isSymbolActiveInCacheSync: () => false,
    getActiveFeedsMapWithVersion: async () => ({
      feeds: new Map([['BTC/USD-0', reflectorRegistryFeed]]),
      registryVersionHash: 'test-version',
      freshnessDeadlineMs: null,
    }),
    resolveRegisteredFeedByBaseSymbol: async (provider: string, baseSymbol: string) =>
      provider === 'reflector' && baseSymbol.toUpperCase() === 'BTC' ? reflectorRegistryFeed : null,
    matchesChainId: (feed: { chain_id: number }, chainId: number) =>
      feed.chain_id === 0 || feed.chain_id === chainId,
  };
});

describe('Reflector default chain in snapshot collection', () => {
  beforeEach(() => {
    mockFetchLatestPrice.mockResolvedValue({
      provider: OracleProvider.REFLECTOR,
      symbol: 'BTC',
      price: 75000,
      timestamp: Date.now(),
      decimals: 14,
      confidence: 0.99,
      source: 'reflector',
    });
  });

  it('fetches a chain_id=0 registry feed on Stellar without any legacy-store persistence', async () => {
    const price = await fetchPriceWithDatabase(
      OracleProvider.REFLECTOR,
      'BTC',
      getBlockchainByChainId(0),
      true,
      undefined,
      'BTC/USD'
    );

    expect(mockFetchLatestPrice).toHaveBeenCalledWith('BTC', undefined);
    expect(price).toMatchObject({
      provider: OracleProvider.REFLECTOR,
      symbol: 'BTC',
      chain: Blockchain.STELLAR,
      price: 75000,
    });
  });

  it('still rejects an explicitly unsupported chain before querying the oracle', async () => {
    const client = new ReflectorClient();

    await expect(client.getPrice('BTC', Blockchain.ETHEREUM)).rejects.toMatchObject({
      code: 'SYMBOL_NOT_SUPPORTED',
    });
    expect(mockFetchLatestPrice).not.toHaveBeenCalled();
  });
});
