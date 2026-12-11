import type { HyperliquidHip3MarketEvidence } from '@/lib/dex/hyperliquidHip3Market';

import {
  assessHyperliquidHip3PerpGuard,
  HyperliquidHip3PerpGuardInputSchema,
  type HyperliquidHip3PerpGuardInput,
} from '../hyperliquidHip3Guard';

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
      marginTierDetailsAvailable: false,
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
  it('caps reviewed leverage and notional and stays CAUTION without full margin tiers', async () => {
    const result = await assessHyperliquidHip3PerpGuard(input, dependencies());
    expect(result.schema).toBe('insight.hyperliquid-hip3-perp-guard.v1');
    expect(result.verdict).toBe('CAUTION');
    expect(result.market).toMatchObject({
      dex: 'xyz',
      coin: 'AAPL',
      maxLeverage: 3,
      marginTierDetailsAvailable: false,
    });
    expect(result.projected.effectiveLeverage).toBe(2.5);
    expect(result.reasons).toContain(
      'The live HIP-3 response did not include the complete margin tier schedule; only the reviewed 3x leverage cap is applied.'
    );
    expect(result.venue.status).toBe('observed');
    expect(result.next.execution).toBe('not_performed');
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
