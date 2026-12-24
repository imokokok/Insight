import {
  HyperliquidHip3MarketError,
  type HyperliquidHip3MarketEvidence,
} from '@/lib/dex/hyperliquidHip3Market';

import {
  assessHyperliquidHip3PerpGuard,
  HyperliquidHip3PerpGuardInputSchema,
  type HyperliquidHip3PerpGuardInput,
} from '../hyperliquidHip3Guard';

jest.mock('../xyzEquityReference', () => ({
  ...jest.requireActual('../xyzEquityReference'),
  readXyzEquityReference: async () => null,
}));

const oracle = (verdict = 'PASS', consensusPrice = 200) =>
  ({
    verdict,
    consensusPrice,
    maxDeviationPct: 0.2,
    staleDataRisk: false,
    participantCount: 4,
  }) as never;

function evidence(overrides: Partial<HyperliquidHip3MarketEvidence> = {}) {
  return {
    schema: 'insight.hyperliquid-hip3-market-evidence.v1',
    status: 'REVIEW_REQUIRED',
    network: 'hyperliquid:mainnet',
    dex: {
      name: 'xyz',
      fullName: 'XYZ',
      deployer: `0x${'1'.repeat(40)}`,
      oracleUpdater: null,
      dexIndex: 1,
    },
    market: {
      coin: 'AAPL',
      qualifiedCoin: 'xyz:AAPL',
      assetIndex: 110_000,
      marketIndex: 0,
      sizeDecimals: 3,
      maxLeverage: 20,
      marginTableId: 20,
      collateralToken: 0,
      marginMode: null,
      onlyIsolated: null,
      isDelisted: false,
      tradingStatus: 'unverified',
      tradingStatusSource: 'hyperliquid-info-metaAndAssetCtxs',
      tradingStatusObservedAt: new Date().toISOString(),
      marginTiers: [{ lowerBoundUsd: 0, maxLeverage: 20 }],
      marginTierDetailsAvailable: true,
    },
    oracleAndPerpetual: {
      markPrice: 200.2,
      oraclePrice: 200,
      markOracleDeviationBps: 10,
      fundingRate: 0.0001,
      openInterest: 50_000,
      dayNotionalVolume: 2_000_000,
      source: 'hyperliquid-info-metaAndAssetCtxs',
    },
    book: {
      observedAt: new Date().toISOString(),
      bestBid: 199.9,
      bestBidSize: 50,
      bestAsk: 200.1,
      bestAskSize: 50,
      spreadBps: 10,
      bestBidNotional: 9_995,
      bestAskNotional: 10_005,
      depth: {
        maxLevelsAssessed: 20,
        bidLevelsAssessed: 20,
        askLevelsAssessed: 20,
        bidVisibleNotional: 50_000,
        askVisibleNotional: 50_000,
        bidDeepestPrice: 199,
        askDeepestPrice: 201,
        bidTruncated: false,
        askTruncated: false,
      },
    },
    observedAt: new Date().toISOString(),
    reviewRequirements: [],
    ...overrides,
  } as HyperliquidHip3MarketEvidence;
}

const input: HyperliquidHip3PerpGuardInput = {
  protocolId: 'hyperliquid-hip3-perps-mainnet',
  dex: 'xyz',
  action: 'open_long',
  assetSymbol: 'AAPL',
  marginAssetSymbol: 'USDC',
  sizeUsd: 25_000,
  marginValueUsd: 10_000,
};

function dependencies(
  options: {
    oracleVerdict?: string;
    venue?: HyperliquidHip3MarketEvidence | null;
  } = {}
): Parameters<typeof assessHyperliquidHip3PerpGuard>[1] {
  return {
    checkOracle: (async () => oracle(options.oracleVerdict)) as never,
    fetchVenueEvidence: (async () =>
      options.venue === undefined ? evidence() : options.venue) as never,
  };
}

describe('Hyperliquid HIP-3 guard', () => {
  it('reports the external spot comparison without changing the guard verdict', async () => {
    const baseline = await assessHyperliquidHip3PerpGuard(input, dependencies());
    const result = await assessHyperliquidHip3PerpGuard(input, {
      ...dependencies(),
      readEquityReference: (async () => ({
        status: 'fresh',
        priceUsd: 100,
        affectsVerdict: false,
      })) as never,
    });
    expect(result.verdict).toBe(baseline.verdict);
    expect(result.externalSpotReference).toMatchObject({
      status: 'fresh',
      priceUsd: 100,
      deviationBps: 10_000,
      affectsVerdict: false,
    });
  });

  it('applies the reviewed leverage cap and stays CAUTION while trading status is unverified', async () => {
    const result = await assessHyperliquidHip3PerpGuard(input, dependencies());
    expect(result.schema).toBe('insight.hyperliquid-hip3-perp-guard.v1');
    expect(result.verdict).toBe('CAUTION');
    expect(result.market).toMatchObject({
      dex: 'xyz',
      coin: 'AAPL',
      maxLeverage: 3,
      tradingStatus: 'unverified',
      tradingStatusSource: null,
      tradingStatusObservedAt: null,
      marginTierDetailsAvailable: true,
      appliedMarginTier: { lowerBoundUsd: 0, maxLeverage: 20 },
    });
    expect(result.projected.effectiveLeverage).toBe(2.5);
    expect(result.reasons).toContain(
      'A trustworthy HIP-3 trading status was unavailable; the market remains CAUTION until venue status can be checked.'
    );
    expect(result.venue.status).toBe('observed');
    expect(result.next.execution).toBe('not_performed');
  });

  it('blocks a venue-reported halt or delisting and keeps CAUTION for unrelated status failures', async () => {
    const halted = await assessHyperliquidHip3PerpGuard(input, {
      checkOracle: (async () => oracle()) as never,
      fetchVenueEvidence: (async () => {
        throw new HyperliquidHip3MarketError('market halted', {
          tradingStatus: 'halted_or_delisted',
          tradingStatusObservedAt: new Date().toISOString(),
        });
      }) as never,
    });
    expect(halted).toMatchObject({
      verdict: 'BLOCK',
      market: {
        tradingStatus: 'halted_or_delisted',
        tradingStatusSource: 'hyperliquid-info-metaAndAssetCtxs',
      },
    });

    const unavailable = await assessHyperliquidHip3PerpGuard(input, {
      checkOracle: (async () => oracle()) as never,
      fetchVenueEvidence: (async () => {
        throw new Error('venue metadata unavailable');
      }) as never,
    });
    expect(unavailable).toMatchObject({
      verdict: 'CAUTION',
      market: { tradingStatus: 'unverified', tradingStatusSource: null },
    });
  });

  it('uses the notional-applicable live tier and keeps an incomplete schedule cautious', async () => {
    const tieredEvidence = evidence({
      market: {
        ...evidence().market,
        maxLeverage: 10,
        marginTableId: 51,
        marginTiers: [
          { lowerBoundUsd: 0, maxLeverage: 10 },
          { lowerBoundUsd: 100_000, maxLeverage: 2 },
        ],
        marginTierDetailsAvailable: true,
      },
    });
    const tiered = await assessHyperliquidHip3PerpGuard(
      { ...input, sizeUsd: 120_000, marginValueUsd: 50_000 },
      dependencies({ venue: tieredEvidence })
    );
    expect(tiered.verdict).toBe('BLOCK');
    expect(tiered.market).toMatchObject({
      maxLeverage: 2,
      appliedMarginTier: { lowerBoundUsd: 100_000, maxLeverage: 2 },
    });
    expect(tiered.reasons).toContain(
      'The applicable live HIP-3 market or margin-tier limit 2x is below the reviewed profile cap 3x; the guard uses the lower live limit.'
    );

    const atBoundary = await assessHyperliquidHip3PerpGuard(
      { ...input, sizeUsd: 100_000, marginValueUsd: 40_000 },
      dependencies({ venue: tieredEvidence })
    );
    expect(atBoundary.market).toMatchObject({
      maxLeverage: 3,
      appliedMarginTier: { lowerBoundUsd: 0, maxLeverage: 10 },
    });

    const incompleteEvidence = evidence({
      market: {
        ...evidence().market,
        marginTiers: null,
        marginTierDetailsAvailable: false,
      },
    });
    const incomplete = await assessHyperliquidHip3PerpGuard(
      input,
      dependencies({ venue: incompleteEvidence })
    );
    expect(incomplete.verdict).toBe('CAUTION');
    expect(incomplete.reasons).toContain(
      'The live HIP-3 response did not include a complete, validated margin tier schedule for the declared notional; only the reviewed leverage cap and live market maximum are applied.'
    );
  });

  it('rejects over-limit inputs and blocks at the reviewed leverage cap', async () => {
    expect(
      HyperliquidHip3PerpGuardInputSchema.safeParse({ ...input, sizeUsd: 250_001 }).success
    ).toBe(false);
    await expect(
      assessHyperliquidHip3PerpGuard(
        { ...input, sizeUsd: 30_000, marginValueUsd: 10_000 },
        dependencies()
      )
    ).resolves.toMatchObject({ verdict: 'BLOCK' });
  });

  it('escalates when the visible side depth is below the declared notional', async () => {
    const shallow = evidence({
      book: {
        ...evidence().book,
        depth: { ...evidence().book.depth, askVisibleNotional: 20_000 },
      },
    });
    const result = await assessHyperliquidHip3PerpGuard(
      { ...input, sizeUsd: 25_000 },
      dependencies({ venue: shallow })
    );
    expect(result.verdict).toBe('CAUTION');
    expect(result.projected.visibleSideDepthUsd).toBe(20_000);
  });

  it('blocks when an oracle check fails and cautions when live venue evidence is unavailable', async () => {
    await expect(
      assessHyperliquidHip3PerpGuard(input, dependencies({ oracleVerdict: 'BLOCK' }))
    ).resolves.toMatchObject({ verdict: 'BLOCK' });
    await expect(
      assessHyperliquidHip3PerpGuard(input, dependencies({ venue: null }))
    ).resolves.toMatchObject({ verdict: 'CAUTION' });
  });

  it('fails closed if live collateral or DEX identity differs from the profile', async () => {
    await expect(
      assessHyperliquidHip3PerpGuard(
        input,
        dependencies({ venue: evidence({ market: { ...evidence().market, collateralToken: 1 } }) })
      )
    ).rejects.toThrow('identity mismatch');
  });
});
