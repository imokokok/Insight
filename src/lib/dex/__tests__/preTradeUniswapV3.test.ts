import {
  getReviewedUniswapV3PreTradeEvidence,
  type ReviewedUniswapV3PreTradeRequest,
} from '../preTradeUniswapV3';
import { getUniswapV3MarketSnapshot, reviewedUniswapV3PublicProfile } from '../uniswapV3Market';

jest.mock('../uniswapV3Market', () => ({
  ...jest.requireActual('../uniswapV3Market'),
  getUniswapV3MarketSnapshot: jest.fn(),
}));

const mockedSnapshot = getUniswapV3MarketSnapshot as jest.MockedFunction<
  typeof getUniswapV3MarketSnapshot
>;

const BASE_REQUEST: ReviewedUniswapV3PreTradeRequest = {
  chainId: 8453,
  asset: 'WETH',
  destinationAsset: 'USDC',
  amountIn: '1.25',
};

const PANCAKE_REQUEST: ReviewedUniswapV3PreTradeRequest = {
  chainId: 8453,
  asset: 'USDC',
  destinationAsset: 'USDT',
  amountIn: '1250.5',
};

const snapshot = {
  source: 'dex-market',
  venue: 'uniswap-v3',
  chainId: 8453,
  market: 'WETH/USDC',
  sourceFreshnessSeconds: 2,
  observedAt: '2026-10-25T00:00:00.000Z',
  block: {
    number: '123',
    hash: `0x${'11'.repeat(32)}`,
    timestamp: '2026-10-24T23:59:58.000Z',
  },
  contracts: {
    factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
    quoterV2: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
    pool: '0x6c561B446416E1A00E8E93E221854d6eA4171372',
    token0: '0x4200000000000000000000000000000000000006',
    token1: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    feeTier: 3_000,
    codeIdentity: {
      factory: `0x${'aa'.repeat(32)}`,
      quoterV2: `0x${'bb'.repeat(32)}`,
      pool: `0x${'cc'.repeat(32)}`,
    },
  },
  spot: { tick: 1, token1PerToken0: 2000 },
  twap: { windowSeconds: 1800, tick: 1, token1PerToken0: 1999, deviationBpsFromSpot: 5 },
  activeLiquidityRaw: '1',
  poolBalances: { token0Raw: '1', token0: 1, token1Raw: '1', token1: 1 },
  quotes: [
    {
      amountIn: 1.25,
      amountInRaw: '1250000000000000000',
      amountOut: 2500,
      amountOutRaw: '2500000000',
      effectiveToken1PerToken0: 2000,
      initializedTicksCrossed: 1,
      priceImpactBps: 6,
    },
  ],
} as const;

type SnapshotDirection = 'token0-to-token1' | 'token1-to-token0';

function snapshotWithDirection(direction: SnapshotDirection, market = 'WETH/USDC') {
  if (direction === 'token1-to-token0') {
    return {
      ...snapshot,
      market,
      quotes: [
        {
          amountIn: 1250.5,
          amountInRaw: '1250500000',
          amountOut: 1249.875,
          amountOutRaw: '1249875000',
          effectiveToken0PerToken1: 0.9998,
          initializedTicksCrossed: 1,
          priceImpactBps: 6,
          direction,
        },
      ],
    };
  }
  return { ...snapshot, market, quotes: [{ ...snapshot.quotes[0], direction }] };
}

describe('reviewed Uniswap V3 pre-trade evidence', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedSnapshot.mockImplementation(async (profile: { id: string }) => {
      const direction: SnapshotDirection = profile.id.includes('token1-to-token0')
        ? 'token1-to-token0'
        : 'token0-to-token1';
      return snapshotWithDirection(direction) as never;
    });
  });

  it('pins an exact Base input amount into its own short-lived profile', async () => {
    const result = await getReviewedUniswapV3PreTradeEvidence(BASE_REQUEST);

    expect(result).toMatchObject({
      profile: 'base-weth-usdc',
      market: 'WETH/USDC',
      contracts: {
        factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
        codeIdentity: { factory: `0x${'aa'.repeat(32)}` },
      },
      quote: { amountInRaw: '1250000000000000000' },
    });
    const profile = mockedSnapshot.mock.calls[0]?.[0];
    expect(profile).toMatchObject({
      id: expect.stringContaining('1250000000000000000'),
      quoteAmountsToken0: undefined,
      quoteAmountsToken0Raw: [1250000000000000000n],
    });
    expect(mockedSnapshot.mock.calls[0]?.[1]).toMatchObject({ cache: false });
  });

  it('selects only the allowlisted PancakeSwap V3 USDC/USDT direction on Base', async () => {
    const result = await getReviewedUniswapV3PreTradeEvidence(PANCAKE_REQUEST);

    expect(result).toMatchObject({
      profile: 'base-pancakeswap-v3-usdc-usdt',
      venue: 'uniswap-v3',
      market: 'WETH/USDC',
    });
    const profile = mockedSnapshot.mock.calls[0]?.[0];
    expect(profile).toMatchObject({
      id: expect.stringContaining('1250500000'),
      venue: 'pancakeswap-v3',
      market: 'USDC/USDT',
      quoteAmountsToken0Raw: [1250500000n],
    });
  });

  it('binds the explicitly named deeper 0.05% WETH/USDC pool when requested', async () => {
    const result = await getReviewedUniswapV3PreTradeEvidence({
      ...BASE_REQUEST,
      profileId: 'base-uniswap-v3-weth-usdc-500',
    });

    expect(result).toMatchObject({
      profile: 'base-uniswap-v3-weth-usdc-500',
      market: 'WETH/USDC',
      direction: 'token0-to-token1',
    });
    expect(mockedSnapshot.mock.calls[0]?.[0]).toMatchObject({
      id: expect.stringContaining('base-uniswap-v3-weth-usdc-500-pretrade-'),
      quoteAmountsToken0Raw: [1250000000000000000n],
    });
  });

  it('binds the reviewed HyperSwap WHYPE/USDC pool and exact-input direction', async () => {
    const result = await getReviewedUniswapV3PreTradeEvidence({
      chainId: 999,
      asset: 'WHYPE',
      destinationAsset: 'USDC',
      amountIn: '1.25',
      profileId: 'hyperevm-hyperswap-v3-whype-usdc-500',
    });

    expect(result).toMatchObject({
      profile: 'hyperevm-hyperswap-v3-whype-usdc-500',
      direction: 'token0-to-token1',
    });
    expect(mockedSnapshot.mock.calls[0]?.[0]).toMatchObject({
      id: expect.stringContaining('hyperevm-hyperswap-v3-whype-usdc-500-pretrade-'),
      chainId: 999,
      venue: 'hyperswap-v3',
      market: 'WHYPE/USDC',
      pool: '0x264A1f3B9EB574a3E7BE869Ac415DC5430dCf571',
      codeIdentity: {
        factory: '0xd668a05940a3aa339b641289658f88c6ef124b1cfcdfb4e1e129199a99e3ef08',
      },
      quoteAmountsToken0Raw: [1250000000000000000n],
    });
  });

  it('quotes the reviewed reverse HyperSwap pool direction in USDC base units', async () => {
    await getReviewedUniswapV3PreTradeEvidence({
      chainId: 999,
      asset: 'USDC',
      destinationAsset: 'HYPE',
      amountIn: '1250.5',
      profileId: 'hyperevm-hyperswap-v3-whype-usdc-500',
    });

    expect(mockedSnapshot.mock.calls[0]?.[0]).toMatchObject({
      venue: 'hyperswap-v3',
      quoteAmountsToken1Raw: [1250500000n],
    });
  });

  it('quotes the reviewed reverse stable lane USDT→USDC through the PancakeSwap pool', async () => {
    const result = await getReviewedUniswapV3PreTradeEvidence({
      chainId: 8453,
      asset: 'USDT',
      destinationAsset: 'USDC',
      amountIn: '1250.5',
    });

    expect(result).toMatchObject({
      profile: 'base-pancakeswap-v3-usdc-usdt',
      market: 'WETH/USDC',
      direction: 'token1-to-token0',
    });
    expect(mockedSnapshot.mock.calls[0]?.[0]).toMatchObject({
      venue: 'pancakeswap-v3',
      market: 'USDC/USDT',
      quoteAmountsToken1Raw: [1250500000n],
    });
  });

  it('rejects an unreviewed route instead of substituting another pool or direction', async () => {
    await expect(
      getReviewedUniswapV3PreTradeEvidence({ ...BASE_REQUEST, destinationAsset: 'WETH' })
    ).rejects.toThrow('No reviewed Uniswap V3 pre-trade profile');
    expect(mockedSnapshot).not.toHaveBeenCalled();
  });

  it('rejects exponent-form input rather than rounding it into a different trade', async () => {
    await expect(
      getReviewedUniswapV3PreTradeEvidence({ ...BASE_REQUEST, amountIn: '1e-3' })
    ).rejects.toThrow('amountIn');
    expect(mockedSnapshot).not.toHaveBeenCalled();
  });

  it('rejects a zero input before it can become an ambiguous quote request', async () => {
    await expect(
      getReviewedUniswapV3PreTradeEvidence({ ...BASE_REQUEST, amountIn: '0.0' })
    ).rejects.toThrow('amountIn');
    expect(mockedSnapshot).not.toHaveBeenCalled();
  });

  it('pins exact reviewed public pool definitions with canonical token order', () => {
    expect(reviewedUniswapV3PublicProfile('ethereum-uniswap-v3-usdc-weth-3000')).toMatchObject({
      chainId: 1,
      market: 'USDC/WETH',
      pool: '0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8',
      feeTier: 3_000,
      token0: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
      token1: { address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18 },
      codeIdentity: {
        pool: '0xf2b8b58f95b1471751302e520a0e7c410ce9846ed46020be253dbd25fbb6da11',
      },
    });
    expect(reviewedUniswapV3PublicProfile('arbitrum-uniswap-v3-weth-usdc-500')).toMatchObject({
      chainId: 42161,
      market: 'WETH/USDC',
      pool: '0xC6962004f452bE9203591991D15f6b388e09E8D0',
      feeTier: 500,
      token0: { address: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', decimals: 18 },
      token1: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
    });
    expect(reviewedUniswapV3PublicProfile('base-uniswap-v3-usdc-cbbtc-500')).toMatchObject({
      chainId: 8453,
      market: 'USDC/CBBTC',
      pool: '0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef',
      feeTier: 500,
      token0: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
      token1: { address: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', decimals: 8 },
    });
    expect(reviewedUniswapV3PublicProfile('robinhood-uniswap-v3-weth-usdg-100')).toMatchObject({
      chainId: 4663,
      market: 'WETH/USDG',
      pool: '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca',
      feeTier: 100,
      token0: { address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', decimals: 18 },
      token1: { address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', decimals: 6 },
      codeIdentity: {
        factory: '0xec72b1abd1f2faee020cfea9c646bd8994f9fb389054f6e574f103a895091739',
        quoterV2: '0x3db0868d945e9304c9bc6a8b2181948109ea617647142f3c4083e14393496a28',
        pool: '0x3298b5dd4e6f115074c526a55ad05a36fd73a0034ac22ec6cbaab32cc9c1e8d2',
      },
      rpcEndpoints: ['https://rpc.mainnet.chain.robinhood.com'],
    });
  });

  it('binds the Ethereum USDC/WETH 0.3% pool and rejects an unnamed substitution', async () => {
    const result = await getReviewedUniswapV3PreTradeEvidence({
      chainId: 1,
      asset: 'USDC',
      destinationAsset: 'WETH',
      amountIn: '1250.5',
      profileId: 'ethereum-uniswap-v3-usdc-weth-3000',
    });
    expect(result).toMatchObject({
      profile: 'ethereum-uniswap-v3-usdc-weth-3000',
      direction: 'token0-to-token1',
    });
    expect(mockedSnapshot.mock.calls[0]?.[0]).toMatchObject({
      id: expect.stringContaining('ethereum-uniswap-v3-usdc-weth-3000-pretrade-'),
      market: 'USDC/WETH',
      chainId: 1,
      venue: 'uniswap-v3',
      feeTier: 3_000,
      pool: '0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8',
      quoteAmountsToken0Raw: [1250500000n],
    });
    mockedSnapshot.mockClear();
    await expect(
      getReviewedUniswapV3PreTradeEvidence({
        chainId: 1,
        asset: 'USDC',
        destinationAsset: 'WETH',
        amountIn: '1250.5',
      })
    ).rejects.toThrow('No reviewed Uniswap V3 pre-trade profile');
    expect(mockedSnapshot).not.toHaveBeenCalled();
  });

  it('quotes cbBTC and BTCB routes only through their exact reviewed pools', async () => {
    const cbbtc = await getReviewedUniswapV3PreTradeEvidence({
      chainId: 8453,
      asset: 'USDC',
      destinationAsset: 'cbBTC',
      amountIn: '1250.5',
      profileId: 'base-uniswap-v3-usdc-cbbtc-500',
    });
    expect(cbbtc).toMatchObject({
      profile: 'base-uniswap-v3-usdc-cbbtc-500',
    });
    expect(mockedSnapshot.mock.calls[0]?.[0]).toMatchObject({
      market: 'USDC/CBBTC',
      pool: '0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef',
      feeTier: 500,
      quoteAmountsToken0Raw: [1250500000n],
    });

    mockedSnapshot.mockClear();
    const btcb = await getReviewedUniswapV3PreTradeEvidence({
      chainId: 56,
      asset: 'USDT',
      destinationAsset: 'BTCB',
      amountIn: '1250.5',
      profileId: 'bnb-pancakeswap-v3-usdt-btcb-500',
    });
    expect(btcb).toMatchObject({
      profile: 'bnb-pancakeswap-v3-usdt-btcb-500',
    });
    expect(mockedSnapshot.mock.calls[0]?.[0]).toMatchObject({
      venue: 'pancakeswap-v3',
      market: 'USDT/BTCB',
      pool: '0x46Cf1cF8c69595804ba91dFdd8d6b960c9B0a7C4',
      feeTier: 500,
      token0: { address: '0x55d398326f99059fF775485246999027B3197955', symbol: 'USDT' },
      token1: { address: '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c', symbol: 'BTCB' },
    });
  });

  it('binds the reviewed Robinhood WETH/USDG pool in both admitted directions', async () => {
    const forward = await getReviewedUniswapV3PreTradeEvidence({
      chainId: 4663,
      asset: 'WETH',
      destinationAsset: 'USDG',
      amountIn: '1.5',
      profileId: 'robinhood-uniswap-v3-weth-usdg-100',
    });
    expect(forward).toMatchObject({ profile: 'robinhood-uniswap-v3-weth-usdg-100' });
    expect(mockedSnapshot.mock.calls[0]?.[0]).toMatchObject({
      venue: 'uniswap-v3',
      market: 'WETH/USDG',
      pool: '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca',
      feeTier: 100,
      token0: { address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', symbol: 'WETH' },
      token1: { address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', symbol: 'USDG' },
      quoteAmountsToken0Raw: [1_500_000_000_000_000_000n],
    });

    mockedSnapshot.mockClear();
    // The native gas asset is admitted under ETH alongside WETH; the reverse
    // direction quotes USDG base units into the token1 ladder.
    const reverse = await getReviewedUniswapV3PreTradeEvidence({
      chainId: 4663,
      asset: 'USDG',
      destinationAsset: 'ETH',
      amountIn: '2500.5',
      profileId: 'robinhood-uniswap-v3-weth-usdg-100',
    });
    expect(reverse).toMatchObject({ profile: 'robinhood-uniswap-v3-weth-usdg-100' });
    expect(mockedSnapshot.mock.calls[0]?.[0]).toMatchObject({
      quoteAmountsToken1Raw: [2_500_500_000n],
    });
  });
});
