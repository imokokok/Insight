import { getWINkLinkRealDataService } from '@/lib/oracles/services/winklinkRealDataService';
import {
  getActiveFeedsMapWithVersion,
  resolveRegisteredFeedByBaseSymbol,
} from '@/lib/oracles/utils/dynamicFeedResolver';

const CONTRACT_A = 'TQoijQ1iZKRgJsAAWNPMu6amgtCJ3WMUV7';
const CONTRACT_B = 'TR2yWYWovJaSM7TfZq7L7sT7ZRugdJJQmL';

jest.mock('@/lib/oracles/utils/dynamicFeedResolver', () => ({
  resolveRegisteredFeedByBaseSymbol: jest.fn(),
  getActiveFeedsMapWithVersion: jest.fn(),
}));

jest.mock('@/lib/utils/logger', () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
  normalizeError: (error: unknown) => error,
}));

const mockResolve = jest.mocked(resolveRegisteredFeedByBaseSymbol);
const mockActiveFeeds = jest.mocked(getActiveFeedsMapWithVersion);

describe('WINkLink on-chain data cache boundaries', () => {
  const service = getWINkLinkRealDataService();
  const rpcSpy = jest.spyOn(service as never, 'callContractMethodWithRetry' as never);

  function setRegisteredContract(address: string | null): void {
    mockResolve.mockImplementation(async () =>
      address ? { address, symbol: 'BTC/USD', chain_id: 0 } : null
    );
    mockActiveFeeds.mockImplementation(async () => ({
      feeds: new Map(address ? [['BTC/USD-0', { address } as never]] : []),
      registryVersionHash: 'v1',
      freshnessDeadlineMs: null,
    }));
  }

  beforeEach(() => {
    service.clearCache();
    setRegisteredContract(CONTRACT_A);
    rpcSpy.mockReset();
    rpcSpy.mockImplementation(async (_address: string, method: string) => {
      if (method === 'decimals') return '0x8';
      if (method === 'latestAnswer') return '0x5f5e100';
      if (method === 'latestTimestamp') return `0x${Math.floor(Date.now() / 1000).toString(16)}`;
      return null;
    });
  });

  afterAll(() => {
    rpcSpy.mockRestore();
    service.destroy();
  });

  it('does not reuse on-chain data when the source timestamp is unknown', async () => {
    rpcSpy.mockImplementation(async (_address: string, method: string) => {
      if (method === 'decimals') return '0x8';
      if (method === 'latestAnswer') return '0x5f5e100';
      return null;
    });
    const first = await service.getTokenOnChainData('BTC');
    const second = await service.getTokenOnChainData('BTC');
    expect(first?.priceUpdateTime).toBeNull();
    expect(second?.priceUpdateTime).toBeNull();
    expect(rpcSpy).toHaveBeenCalledTimes(6);
  });

  it('isolates cached on-chain data by exact Registry contract identity', async () => {
    const first = await service.getTokenOnChainData('BTC');
    const cached = await service.getTokenOnChainData('BTC');
    expect(first?.feedContractAddress).toBe(CONTRACT_A);
    expect(cached?.dataFeedsCount).toBe(1);
    expect(rpcSpy).toHaveBeenCalledTimes(3);

    setRegisteredContract(CONTRACT_B);
    const rotated = await service.getTokenOnChainData('BTC');
    expect(rotated?.feedContractAddress).toBe(CONTRACT_B);
    expect(rpcSpy).toHaveBeenCalledTimes(6);
  });

  it('fails closed when the Registry has no WINkLink feed', async () => {
    setRegisteredContract(null);
    await expect(service.getTokenOnChainData('BTC')).resolves.toBeNull();
    expect(rpcSpy).not.toHaveBeenCalled();
  });
});
