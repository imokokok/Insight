import { twapOnChainService } from '@/lib/oracles/services/twapOnChainService';

const mockGetTwapPoolConfigAsync = jest.fn();

jest.mock('@/lib/oracles/constants/twapConstants', () => ({
  ...jest.requireActual('@/lib/oracles/constants/twapConstants'),
  getTwapPoolConfigAsync: (...args: unknown[]) => mockGetTwapPoolConfigAsync(...args),
}));

type EthUsdReader = { getEthUsdPrice: (chainId: number) => Promise<number> };
type Slot0Decoder = { decodeSlot0: (data: `0x${string}`) => { tick: number } };
type EthCaller = {
  ethCall: (chainId: number, to: `0x${string}`, data: `0x${string}`) => Promise<string>;
};

const service = twapOnChainService as unknown as EthUsdReader & Slot0Decoder & EthCaller;
const ethUsdPool = {
  address: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640' as `0x${string}`,
  feeTier: 500,
  token0: 'USDC',
  token1: 'WETH',
};

describe('TWAP USD reference cache', () => {
  let ethCallSpy: jest.SpyInstance;
  let decodeSlot0Spy: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-26T00:00:00.000Z'));
    mockGetTwapPoolConfigAsync.mockReset();
    mockGetTwapPoolConfigAsync.mockImplementation(async (symbol: string, chainId: number) =>
      symbol === 'ETH' && chainId === 1 ? ethUsdPool : null
    );
    ethCallSpy = jest
      .spyOn(service, 'ethCall')
      .mockResolvedValue('0x0000000000000000000000000000000000000000000000000000000000000000');
    decodeSlot0Spy = jest.spyOn(service, 'decodeSlot0').mockReturnValue({
      sqrtPriceX96: 0n,
      tick: 196200,
    });
  });

  afterEach(() => {
    ethCallSpy.mockRestore();
    decodeSlot0Spy.mockRestore();
    jest.useRealTimers();
  });

  it('does not reuse one chain USD reference on another chain', async () => {
    const chain1 = await service.getEthUsdPrice(1);
    expect(chain1).toBeGreaterThan(0);

    await expect(service.getEthUsdPrice(8453)).rejects.toThrow('Failed to fetch ETH/USD price');
  });

  it('does not reuse an expired reference when the fresh read fails', async () => {
    const initial = await service.getEthUsdPrice(1);
    expect(initial).toBeGreaterThan(0);

    jest.advanceTimersByTime(61_000);
    mockGetTwapPoolConfigAsync.mockResolvedValue(null);

    await expect(service.getEthUsdPrice(1)).rejects.toThrow('Failed to fetch ETH/USD price');
  });
});
