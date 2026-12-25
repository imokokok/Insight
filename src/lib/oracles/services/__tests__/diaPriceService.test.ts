import { getDIAAssetConfigAsync } from '@/lib/oracles/constants/diaConstants';
import { fetchWithTimeout } from '@/lib/oracles/diaUtils';
import { diaPriceService } from '@/lib/oracles/services/diaPriceService';

jest.mock('@/lib/utils/logger', () => ({
  normalizeError: (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
  createLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

jest.mock('@/lib/oracles/constants/diaConstants', () => ({
  getDIAAssetConfigAsync: jest.fn(),
}));

jest.mock('@/lib/oracles/diaUtils', () => ({
  DIA_API_BASE_URL: 'https://api.diadia.org/v1',
  fetchWithTimeout: jest.fn(),
}));

const mockGetConfig = getDIAAssetConfigAsync as jest.Mock;
const mockFetch = fetchWithTimeout as jest.Mock;

function quotation(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    Symbol: 'MOCK',
    Name: 'Mock',
    Address: '0x0',
    Blockchain: 'Ethereum',
    Price: 1,
    PriceYesterday: 0.9,
    VolumeYesterdayUSD: 100,
    Time: new Date().toISOString(),
    Source: 'MOCK',
    ...overrides,
  };
}

describe('DIAPriceService registered identity only', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    diaPriceService.clearCache();
  });

  it('fails closed when no registered address mapping exists', async () => {
    mockGetConfig.mockResolvedValue(null);

    const result = await diaPriceService.getAssetPrice('DOGE');

    expect(result).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('fails closed when the Registry is unavailable instead of using symbol matching', async () => {
    mockGetConfig.mockResolvedValue(null);
    mockFetch.mockResolvedValue(null);

    const result = await diaPriceService.getAssetPrice('FAKECOIN');

    expect(result).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('still uses precise assetQuotation when a mapping exists', async () => {
    mockGetConfig.mockResolvedValue({ symbol: 'ETH', blockchain: 'Ethereum', address: '0x0' });
    mockFetch.mockResolvedValue(quotation({ Symbol: 'ETH', Price: 3000, PriceYesterday: 2950 }));

    const result = await diaPriceService.getAssetPrice('ETH');

    expect(result?.price).toBe(3000);
    // Native identity proof consumed by the shared read layer.
    expect(result?.feedId).toBe('Ethereum:0x0');
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.diadia.org/v1/assetQuotation/Ethereum/0x0',
      expect.any(Object)
    );
  });

  it('isolates cached prices by pinned native asset identity', async () => {
    mockGetConfig.mockResolvedValue({ symbol: 'ETH', blockchain: 'Ethereum', address: '0x0' });
    mockFetch.mockResolvedValue(quotation({ Symbol: 'ETH', Price: 3000, PriceYesterday: 2950 }));
    await diaPriceService.getAssetPrice('ETH');
    await diaPriceService.getAssetPrice('ETH');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // A Registry rotation to a different native asset must not reuse the price.
    mockGetConfig.mockResolvedValue({ symbol: 'ETH', blockchain: 'Ethereum', address: '0x1' });
    mockFetch.mockResolvedValue(quotation({ Symbol: 'ETH', Price: 3100, PriceYesterday: 2950 }));
    const rotated = await diaPriceService.getAssetPrice('ETH');
    expect(rotated?.price).toBe(3100);
    expect(rotated?.feedId).toBe('Ethereum:0x1');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
