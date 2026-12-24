import { z } from 'zod';

import {
  getHyperliquidHip3MarketEvidence,
  HyperliquidHip3MarketError,
  type HyperliquidHip3MarketEvidence,
  type HyperliquidHip3MarginTier,
  type HyperliquidHip3TradingStatus,
} from '@/lib/dex/hyperliquidHip3Market';
import {
  HYPERLIQUID_HIP3_MAX_NOTIONAL_USD,
  HYPERLIQUID_HIP3_ORACLE_CHAIN_ID,
  HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID,
  hyperliquidHip3MarketProfile,
} from '@/lib/dex/hyperliquidHip3Profiles';
import {
  bps,
  computeConsensusVenueDeviationPct,
  escalatePerpGuardVerdict,
  evaluatePerpGuardLeverageBand,
  evaluatePerpGuardLeverageVerdicts,
  evaluatePerpGuardVenueIntegrity,
  isBlockingOracleVerdict,
  summarizeOracleCheck,
  type PerpGuardOracleCheckSummary,
  type PerpGuardVerdict,
} from '@/lib/perps/perpGuardKernel';
import { preTradeSafetyCheck } from '@/lib/safety/preTrade';

import { readXyzEquityReference, type XyzEquityAsset } from './xyzEquityReference';

export const HyperliquidHip3PerpGuardInputSchema = z
  .object({
    protocolId: z.literal(HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID),
    dex: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,31}$/),
    action: z.enum(['open_long', 'open_short']),
    assetSymbol: z.string().regex(/^[A-Za-z][A-Za-z0-9.-]{0,15}$/),
    marginAssetSymbol: z.literal('USDC'),
    sizeUsd: z.number().finite().positive().max(HYPERLIQUID_HIP3_MAX_NOTIONAL_USD),
    marginValueUsd: z.number().finite().positive().max(HYPERLIQUID_HIP3_MAX_NOTIONAL_USD),
  })
  .strict();
export type HyperliquidHip3PerpGuardInput = z.infer<typeof HyperliquidHip3PerpGuardInputSchema>;

export interface HyperliquidHip3PerpGuardDependencies {
  checkOracle?: typeof preTradeSafetyCheck;
  fetchVenueEvidence?: (dex: string, coin: string) => Promise<HyperliquidHip3MarketEvidence>;
  now?: () => Date;
  readEquityReference?: typeof readXyzEquityReference;
}

export interface HyperliquidHip3PerpGuardResult {
  schema: 'insight.hyperliquid-hip3-perp-guard.v1';
  verdict: PerpGuardVerdict;
  protocolId: typeof HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID;
  action: HyperliquidHip3PerpGuardInput['action'];
  evaluatedAt: string;
  scope: {
    venue: 'hyperliquid-hip3';
    network: 'hyperliquid:mainnet';
    oracleChainId: typeof HYPERLIQUID_HIP3_ORACLE_CHAIN_ID;
    transactionAuthority: 'none';
    valuation: 'caller_declared_post_action_usd';
  };
  market: {
    dex: string;
    coin: string;
    qualifiedCoin: string;
    assetIndex: number | null;
    deployerAddress: string | null;
    oracleUpdaterAddress: string | null;
    marginAssetSymbol: 'USDC';
    collateralToken: number;
    marginTableId: number | null;
    marginMode: 'strictIsolated' | 'noCross' | null;
    onlyIsolated: boolean | null;
    tradingStatus: HyperliquidHip3TradingStatus;
    tradingStatusSource: 'hyperliquid-info-metaAndAssetCtxs' | null;
    tradingStatusObservedAt: string | null;
    marginTiers: HyperliquidHip3MarginTier[] | null;
    appliedMarginTier: HyperliquidHip3MarginTier | null;
    maxLeverage: number;
    maxLeverageSource: string;
    marginTierDetailsAvailable: boolean;
  };
  projected: {
    sizeUsd: number;
    marginValueUsd: number;
    effectiveLeverage: number;
    liquidationBufferPct: number;
    conservativeMaxSizeUsd: number;
    visibleSideDepthUsd: number | null;
  };
  externalSpotReference: Awaited<ReturnType<typeof readXyzEquityReference>>;
  oracleChecks: {
    underlying: PerpGuardOracleCheckSummary;
    margin: PerpGuardOracleCheckSummary;
  };
  venue: {
    status: 'observed' | 'unavailable';
    observedAt: string | null;
    markPrice: number | null;
    oraclePrice: number | null;
    markOracleDeviationBps: number | null;
    consensusOracleDeviationPct: number | null;
    spreadBps: number | null;
    liveMaxLeverage: number | null;
    fundingRate: number | null;
    openInterest: number | null;
    dayNotionalVolume: number | null;
    visibleSideDepthUsd: number | null;
  };
  reasons: string[];
  next: { execution: 'not_performed'; priorSeal: string };
}

type Hip3LeverageBand = ReturnType<typeof evaluatePerpGuardLeverageBand>;
type Hip3OracleResult = Awaited<ReturnType<typeof preTradeSafetyCheck>>;

function marginTierForNotional(
  tiers: HyperliquidHip3MarginTier[] | null,
  sizeUsd: number
): HyperliquidHip3MarginTier | null {
  if (!tiers) return null;
  let applicable: HyperliquidHip3MarginTier | null = null;
  for (const tier of tiers) {
    if (tier.lowerBoundUsd >= sizeUsd) break;
    applicable = tier;
  }
  return applicable;
}

function createHip3VenueEvidence(
  evidence: HyperliquidHip3MarketEvidence | null,
  action: HyperliquidHip3PerpGuardInput['action'],
  consensusPrice: number
): {
  venue: HyperliquidHip3PerpGuardResult['venue'];
  visibleSideDepthUsd: number | null;
} {
  const visibleSideDepthUsd = evidence
    ? action === 'open_long'
      ? evidence.book.depth.askVisibleNotional
      : evidence.book.depth.bidVisibleNotional
    : null;
  return {
    visibleSideDepthUsd,
    venue: {
      status: evidence ? 'observed' : 'unavailable',
      observedAt: evidence?.observedAt ?? null,
      markPrice: evidence?.oracleAndPerpetual.markPrice ?? null,
      oraclePrice: evidence?.oracleAndPerpetual.oraclePrice ?? null,
      markOracleDeviationBps: evidence
        ? Math.abs(
            bps(evidence.oracleAndPerpetual.markPrice, evidence.oracleAndPerpetual.oraclePrice)
          )
        : null,
      consensusOracleDeviationPct: evidence
        ? computeConsensusVenueDeviationPct(evidence.oracleAndPerpetual.oraclePrice, consensusPrice)
        : null,
      spreadBps: evidence?.book.spreadBps ?? null,
      liveMaxLeverage: evidence?.market.maxLeverage ?? null,
      fundingRate: evidence?.oracleAndPerpetual.fundingRate ?? null,
      openInterest: evidence?.oracleAndPerpetual.openInterest ?? null,
      dayNotionalVolume: evidence?.oracleAndPerpetual.dayNotionalVolume ?? null,
      visibleSideDepthUsd,
    },
  };
}

function evaluateHip3Verdict(input: {
  guardInput: HyperliquidHip3PerpGuardInput;
  profile: NonNullable<ReturnType<typeof hyperliquidHip3MarketProfile>>;
  underlyingResult: Hip3OracleResult;
  marginResult: Hip3OracleResult;
  evidence: HyperliquidHip3MarketEvidence | null;
  appliedMarginTier: HyperliquidHip3MarginTier | null;
  effectiveLiveMaxLeverage: number | null;
  band: Hip3LeverageBand;
  tradingStatus: HyperliquidHip3TradingStatus;
  venue: HyperliquidHip3PerpGuardResult['venue'];
  visibleSideDepthUsd: number | null;
}): { verdict: PerpGuardVerdict; reasons: string[] } {
  const {
    guardInput,
    profile,
    underlyingResult,
    marginResult,
    evidence,
    band,
    tradingStatus,
    venue,
  } = input;
  let verdict: PerpGuardVerdict = 'ALLOW';
  const reasons: string[] = [];
  if (tradingStatus === 'halted_or_delisted') {
    verdict = 'BLOCK';
    reasons.push(
      'Hyperliquid metadata reports this HIP-3 market is halted or delisted; it is not treated as tradable.'
    );
  }
  if (
    isBlockingOracleVerdict(underlyingResult.verdict) ||
    isBlockingOracleVerdict(marginResult.verdict)
  ) {
    verdict = 'BLOCK';
    reasons.push('The underlying or USDC cross-oracle check is DANGER or BLOCK.');
  }
  const leverage = evaluatePerpGuardLeverageVerdicts(band.effectiveLeverage, band.maxLeverage);
  verdict = escalatePerpGuardVerdict(verdict, leverage.verdict);
  reasons.push(...leverage.reasons);
  if (underlyingResult.verdict === 'CAUTION' || marginResult.verdict === 'CAUTION') {
    verdict = escalatePerpGuardVerdict(verdict, 'CAUTION');
    reasons.push('An underlying or USDC oracle check requires review.');
  }
  if (evidence) {
    const integrity = evaluatePerpGuardVenueIntegrity({
      venueLabel: `Hyperliquid HIP-3 ${profile.dex}`,
      indexPriceLabel: 'deployer oracle price',
      divergenceLabel: 'mark/oracle',
      markIndexDeviationBps: venue.markOracleDeviationBps,
      consensusVenueDeviationPct: venue.consensusOracleDeviationPct,
      marketStatus: null,
    });
    verdict = escalatePerpGuardVerdict(verdict, integrity.verdict);
    reasons.push(...integrity.reasons);
    if (input.visibleSideDepthUsd !== null && guardInput.sizeUsd > input.visibleSideDepthUsd) {
      verdict = escalatePerpGuardVerdict(verdict, 'CAUTION');
      reasons.push(
        'Declared notional exceeds the visible 20-level order-book depth on the order side.'
      );
    }
    if (!input.appliedMarginTier) {
      verdict = escalatePerpGuardVerdict(verdict, 'CAUTION');
      reasons.push(
        'The live HIP-3 response did not include a complete, validated margin tier schedule for the declared notional; only the reviewed leverage cap and live market maximum are applied.'
      );
    }
    if (band.cappedByLive && input.effectiveLiveMaxLeverage !== null) {
      reasons.push(
        `The applicable live HIP-3 market or margin-tier limit ${input.effectiveLiveMaxLeverage}x is below the reviewed profile cap ${profile.maxLeverage}x; the guard uses the lower live limit.`
      );
    }
  } else {
    verdict = escalatePerpGuardVerdict(verdict, 'CAUTION');
    reasons.push(
      'Live HIP-3 market and order-book evidence was unavailable; no ALLOW verdict is issued.'
    );
  }
  reasons.push(
    `This reviewed profile is limited to $${HYPERLIQUID_HIP3_MAX_NOTIONAL_USD.toLocaleString('en-US')} notional and 3x leverage, capped further by the live venue limit.`
  );
  reasons.push(
    'HIP-3 markets use deployer-operated oracles and independent margin settings; this assessment is not a liquidation prediction or execution approval.'
  );
  if (tradingStatus === 'unverified') {
    verdict = escalatePerpGuardVerdict(verdict, 'CAUTION');
    reasons.push(
      'A trustworthy HIP-3 trading status was unavailable; the market remains CAUTION until venue status can be checked.'
    );
  }
  reasons.push(
    'Funding, open interest, and 24-hour volume are disclosed market context only; they do not change this guard verdict.'
  );
  return { verdict, reasons };
}

export async function assessHyperliquidHip3PerpGuard(
  rawInput: HyperliquidHip3PerpGuardInput,
  dependencies: HyperliquidHip3PerpGuardDependencies = {}
): Promise<HyperliquidHip3PerpGuardResult> {
  const input = HyperliquidHip3PerpGuardInputSchema.parse(rawInput);
  const profile = hyperliquidHip3MarketProfile(input.dex, input.assetSymbol);
  if (!profile) throw new Error('Market is not in the reviewed Hyperliquid HIP-3 set');
  const checkOracle = dependencies.checkOracle ?? preTradeSafetyCheck;
  const fetchEvidence =
    dependencies.fetchVenueEvidence ??
    ((dex, coin) => getHyperliquidHip3MarketEvidence({ dex, coin }));
  const evaluatedAt = (dependencies.now ?? (() => new Date()))().toISOString();
  const readEquity = dependencies.readEquityReference ?? readXyzEquityReference;
  const [underlyingResult, marginResult, venueObservation, spotReference] = await Promise.all([
    checkOracle({
      asset: profile.coin,
      chainId: HYPERLIQUID_HIP3_ORACLE_CHAIN_ID,
      action: 'swap',
      tradeAmountUsd: input.sizeUsd,
    }),
    checkOracle({
      asset: 'USDC',
      chainId: HYPERLIQUID_HIP3_ORACLE_CHAIN_ID,
      action: 'swap',
      tradeAmountUsd: input.marginValueUsd,
    }),
    fetchEvidence(profile.dex, profile.coin).then(
      (evidence) =>
        evidence
          ? {
              evidence,
              tradingStatus: evidence.market.tradingStatus,
              tradingStatusObservedAt: evidence.market.tradingStatusObservedAt,
            }
          : {
              evidence: null,
              tradingStatus: 'unverified' as const,
              tradingStatusObservedAt: null,
            },
      (error: unknown) => ({
        evidence: null,
        tradingStatus: (error instanceof HyperliquidHip3MarketError
          ? (error.tradingStatus ?? 'unverified')
          : 'unverified') as HyperliquidHip3TradingStatus,
        tradingStatusObservedAt:
          error instanceof HyperliquidHip3MarketError ? error.tradingStatusObservedAt : null,
      })
    ),
    readEquity(profile.coin as XyzEquityAsset, null, Date.parse(evaluatedAt)).catch(() => null),
  ]);
  const { evidence, tradingStatus, tradingStatusObservedAt } = venueObservation;

  if (evidence && evidence.market.maxLeverage <= 0) {
    throw new Error('Hyperliquid HIP-3 returned an invalid live leverage limit');
  }
  if (
    evidence &&
    (evidence.market.coin !== profile.coin ||
      evidence.dex.name !== profile.dex ||
      evidence.market.collateralToken !== profile.collateralToken)
  ) {
    throw new Error('Hyperliquid HIP-3 market evidence identity mismatch');
  }
  const liveMaxLeverage = evidence?.market.maxLeverage ?? null;
  const appliedMarginTier = marginTierForNotional(
    evidence?.market.marginTiers ?? null,
    input.sizeUsd
  );
  const effectiveLiveMaxLeverage =
    liveMaxLeverage === null
      ? null
      : Math.min(liveMaxLeverage, appliedMarginTier?.maxLeverage ?? liveMaxLeverage);
  const band = evaluatePerpGuardLeverageBand(
    input.sizeUsd,
    input.marginValueUsd,
    profile.maxLeverage,
    effectiveLiveMaxLeverage
  );
  const { venue, visibleSideDepthUsd } = createHip3VenueEvidence(
    evidence,
    input.action,
    underlyingResult.consensusPrice
  );
  const outcome = evaluateHip3Verdict({
    guardInput: input,
    profile,
    underlyingResult,
    marginResult,
    evidence,
    appliedMarginTier,
    effectiveLiveMaxLeverage,
    band,
    tradingStatus,
    venue,
    visibleSideDepthUsd,
  });

  return {
    schema: 'insight.hyperliquid-hip3-perp-guard.v1',
    verdict: outcome.verdict,
    protocolId: HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID,
    action: input.action,
    evaluatedAt,
    scope: {
      venue: 'hyperliquid-hip3',
      network: 'hyperliquid:mainnet',
      oracleChainId: HYPERLIQUID_HIP3_ORACLE_CHAIN_ID,
      transactionAuthority: 'none',
      valuation: 'caller_declared_post_action_usd',
    },
    market: {
      dex: profile.dex,
      coin: profile.coin,
      qualifiedCoin: `${profile.dex}:${profile.coin}`,
      assetIndex: evidence?.market.assetIndex ?? null,
      deployerAddress: evidence?.dex.deployer ?? null,
      oracleUpdaterAddress: evidence?.dex.oracleUpdater ?? null,
      marginAssetSymbol: 'USDC',
      collateralToken: profile.collateralToken,
      marginTableId: evidence?.market.marginTableId ?? null,
      marginMode: evidence?.market.marginMode ?? null,
      onlyIsolated: evidence?.market.onlyIsolated ?? null,
      tradingStatus,
      tradingStatusSource:
        tradingStatus === 'unverified' ? null : 'hyperliquid-info-metaAndAssetCtxs',
      tradingStatusObservedAt:
        tradingStatus === 'unverified' ? null : (tradingStatusObservedAt ?? null),
      marginTiers: evidence?.market.marginTiers ?? null,
      appliedMarginTier,
      maxLeverage: band.maxLeverage,
      maxLeverageSource: band.maxLeverageSource,
      marginTierDetailsAvailable: evidence?.market.marginTierDetailsAvailable ?? false,
    },
    projected: {
      sizeUsd: input.sizeUsd,
      marginValueUsd: input.marginValueUsd,
      effectiveLeverage: band.effectiveLeverage,
      liquidationBufferPct: band.liquidationBufferPct,
      conservativeMaxSizeUsd: band.conservativeMaxSizeUsd,
      visibleSideDepthUsd,
    },
    externalSpotReference: spotReference
      ? {
          ...spotReference,
          deviationBps:
            spotReference.status === 'fresh' && evidence
              ? (Math.abs(evidence.oracleAndPerpetual.oraclePrice - spotReference.priceUsd) /
                  spotReference.priceUsd) *
                10_000
              : null,
        }
      : null,
    oracleChecks: {
      underlying: summarizeOracleCheck(underlyingResult),
      margin: summarizeOracleCheck(marginResult),
    },
    venue,
    reasons: outcome.reasons,
    next: {
      execution: 'not_performed',
      priorSeal:
        'Bind any separate execution to a venue-specific exact-order assessment and current user authorization.',
    },
  };
}
