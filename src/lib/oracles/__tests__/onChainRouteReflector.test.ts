import { fetchReflectorData } from '@/app/api/oracles/on-chain/route';
import { getReflectorContractIdAsync } from '@/lib/oracles/constants/reflectorConstants';
import { getReflectorDataService } from '@/lib/oracles/services/reflectorDataService';

jest.mock('@/lib/oracles/constants/reflectorConstants', () => ({
  ...jest.requireActual('@/lib/oracles/constants/reflectorConstants'),
  getReflectorContractIdAsync: jest.fn(),
}));

jest.mock('@/lib/oracles/services/reflectorDataService', () => ({
  getReflectorDataService: jest.fn(),
}));

const mockGetContractId = getReflectorContractIdAsync as jest.Mock;
const mockGetService = getReflectorDataService as jest.Mock;

describe('on-chain route Reflector identity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('uses the same Registry-resolved contract for every Reflector read', async () => {
    const contractId = 'CREGISTRYCONTRACTID';
    mockGetContractId.mockResolvedValue(contractId);
    const service = {
      fetchLatestPrice: jest.fn().mockResolvedValue({
        symbol: 'BTC',
        price: 100,
        timestamp: Date.now(),
      }),
      fetchDecimals: jest.fn().mockResolvedValue({ decimals: 14 }),
      fetchResolution: jest.fn().mockResolvedValue(300),
      fetchVersion: jest.fn().mockResolvedValue(1),
      fetchAssets: jest.fn().mockResolvedValue([]),
      fetchLastTimestamp: jest.fn().mockResolvedValue(Date.now()),
    };
    mockGetService.mockReturnValue(service);

    const data = await fetchReflectorData('BTC', new AbortController().signal);

    expect(data).not.toBeNull();
    expect(mockGetContractId).toHaveBeenCalledWith('BTC');
    for (const method of [
      'fetchDecimals',
      'fetchResolution',
      'fetchVersion',
      'fetchLastTimestamp',
    ]) {
      expect(service[method]).toHaveBeenCalledWith(contractId, expect.any(AbortSignal));
    }
  });

  it('fails closed when Registry has no Reflector contract for the symbol', async () => {
    mockGetContractId.mockResolvedValue(null);
    const service = { fetchLatestPrice: jest.fn() };
    mockGetService.mockReturnValue(service);

    const data = await fetchReflectorData('UNREGISTERED', new AbortController().signal);

    expect(data).toBeNull();
    expect(service.fetchLatestPrice).not.toHaveBeenCalled();
  });
});
