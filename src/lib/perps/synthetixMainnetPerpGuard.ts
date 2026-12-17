import { z } from 'zod';

import {
  fetchSynthetixPerpMarketSnapshot,
  SYNTHETIX_ORDERBOOK_LEVELS,
  type SynthetixMainnetMarketConfiguration,
} from '@/lib/dex/synthetixPerpMarket';
import {
  computeConsensusVenueDeviationPct,
  escalatePerpGuardVerdict,
  evaluatePerpGuardVenueIntegrity,
} from '@/lib/perps/perpGuardKernel';
import { preTradeSafetyCheck, type PreTradeSafetyResult } from '@/lib/safety/preTrade';

import {
  SYNTHETIX_MAINNET_PERPS_CHAIN_ID,
  SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID,
} from './synthetixMainnetConstants';

const MAX_MARKET_PRICE_AGE_MS = 60_000;

export const SynthetixMainnetPerpGuardInputSchema = z
  .object({
    protocolId: z.literal(SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID),
    action: z.enum(['open_long', 'open_short']),
    assetSymbol: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,15}$/),
    /** The scenario uses USD-valued margin estimates, with USDT as the settlement reference. */
    marginAssetSymbol: z.literal('USDT'),
    /** Caller-declared post-action position notional in USD. */
    sizeUsd: z.number().finite().positive().max(1_000_000_000_000),
    /** Caller-declared post-action margin value in USD. */
    marginValueUsd: z.number().finite().positive().max(1_000_000_000_000),
  })
  .strict()
  .superRefine((input, context) => {
    if (!Number.isFinite(input.sizeUsd / input.marginValueUsd)) {
      context.addIssue({
        code: 'custom',
        path: ['marginValueUsd'],
        message: 'Effective leverage is outside the finite assessment range',
      });
    }
  });
export type SynthetixMainnetPerpGuardInput = z.infer<typeof SynthetixMainnetPerpGuardInputSchema>;

export type SynthetixMainnetPerpGuardVerdict = 'ALLOW' | 'CAUTION' | 'BLOCK';

type OracleSummary = {
  verdict: PreTradeSafetyResult['verdict'];
  maxDeviationPct: number;
  staleDataRisk: boolean;
  participantCount: number;
  attestationUid: string | null;
  attester: string | null;
};

export type SynthetixMainnetPerpGuardResult = {
  schema: 'insight.synthetix-mainnet-perp-guard.v1';
  verdict: SynthetixMainnetPerpGuardVerdict;
  protocolId: typeof SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID;
  action: SynthetixMainnetPerpGuardInput['action'];
  evaluatedAt: string;
  scope: {
    chainId: 1;
    transactionAuthority: 'none';
    valuation: 'caller_declared_post_action_usd';
  };
  market: {
    assetSymbol: string;
    symbol: string;
    quoteAsset: string;
    settleAsset: string;
    isOpen: boolean | null;
    isCloseOnly: boolean | null;
    maxLeverage: number | null;
    parameterSource: 'synthetix-mainnet-info-api' | 'unavailable';
    parametersObservedAt: string | null;
  };
  projected: {
    sizeUsd: number;
    marginValueUsd: number;
    effectiveLeverage: number;
    remainingMaxLeverageHeadroomPct: number | null;
  };
  oracleChecks: {
    underlying?: OracleSummary;
    settlement?: OracleSummary;
  };
  venue: {
    status: 'observed' | 'unavailable';
    source: 'synthetix-mainnet-info-api';
    exchangeStatus: string | null;
    observedAt: string | null;
    sourceFreshnessSeconds: number | null;
    markPrice: number | null;
    indexPrice: number | null;
    lastPrice: number | null;
    bestBid: number | null;
    bestAsk: number | null;
    spreadBps: number | null;
    markIndexDeviationBps: number | null;
    estimatedFundingRate: number | null;
    fundingIntervalMs: number | null;
    nextFundingTime: string | null;
    visibleSideDepthUsd: number | null;
    visibleSideDepthLevels: number;
  };
  reasons: string[];
  next: {
    execution: 'not_performed';
    priorSeal: string;
  };
};

export interface SynthetixMainnetPerpGuardDependencies {
  fetcher?: typeof fetch;
  checkOracle?: typeof preTradeSafetyCheck;
  now?: () => Date;
}

function numeric(value: string): number {
  const result = Number(value);
  if (!Number.isFinite(result)) throw new Error('SYNTHETIX_NUMERIC_VALUE_INVALID');
  return result;
}

function maxLeverageForNotional(
  market: SynthetixMainnetMarketConfiguration,
  sizeUsd: number
): number | null {
  const matchingTiers = market.maintenanceMarginTiers.filter((candidate) => {
    const min = numeric(candidate.minPositionSize);
    const max =
      candidate.maxPositionSize === ''
        ? Number.POSITIVE_INFINITY
        : numeric(candidate.maxPositionSize);
    return sizeUsd >= min && sizeUsd <= max;
  });
  if (matchingTiers.length === 0) return null;
  return Math.min(...matchingTiers.map((tier) => tier.maxLeverage));
}

function visibleDepthUsd(levels: readonly (readonly [string, string])[]): number {
  const total = levels.slice(0, SYNTHETIX_ORDERBOOK_LEVELS).reduce((sum, [priceText, sizeText]) => {
    const price = numeric(priceText);
    const size = numeric(sizeText);
    return sum + price * size;
  }, 0);
  if (!Number.isFinite(total)) throw new Error('SYNTHETIX_ORDERBOOK_NUMERIC_INVALID');
  return total;
}

function oracleSummary(result: PreTradeSafetyResult): OracleSummary {
  return {
    verdict: result.verdict,
    maxDeviationPct: result.maxDeviationPct,
    staleDataRisk: result.staleDataRisk,
    participantCount: result.participantCount,
    attestationUid: result.attestation?.uid ?? null,
    attester: result.attestation?.attester ?? null,
  };
}

function isBlockingOracleVerdict(verdict: PreTradeSafetyResult['verdict']): boolean {
  return verdict === 'DANGER' || verdict === 'BLOCK';
}

function blockedResult(
  input: SynthetixMainnetPerpGuardInput,
  evaluatedAt: string,
  reason: string,
  options: {
    exchangeStatus?: string | null;
    market?: SynthetixMainnetMarketConfiguration | null;
    marketObservedAt?: string | null;
    venueObservation?: Partial<SynthetixMainnetPerpGuardResult['venue']>;
  } = {}
): SynthetixMainnetPerpGuardResult {
  const symbol = `${input.assetSymbol.trim().toUpperCase()}-USDT`;
  const market = options.market ?? null;
  const venue: SynthetixMainnetPerpGuardResult['venue'] = {
    status: market || options.exchangeStatus === 'ok' ? 'observed' : 'unavailable',
    source: 'synthetix-mainnet-info-api',
    exchangeStatus: options.exchangeStatus ?? null,
    observedAt: options.marketObservedAt ?? null,
    sourceFreshnessSeconds: null,
    markPrice: null,
    indexPrice: null,
    lastPrice: null,
    bestBid: null,
    bestAsk: null,
    spreadBps: null,
    markIndexDeviationBps: null,
    estimatedFundingRate: null,
    fundingIntervalMs: null,
    nextFundingTime: null,
    visibleSideDepthUsd: null,
    visibleSideDepthLevels: 0,
    ...options.venueObservation,
  };
  return {
    schema: 'insight.synthetix-mainnet-perp-guard.v1',
    verdict: 'BLOCK',
    protocolId: SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID,
    action: input.action,
    evaluatedAt,
    scope: {
      chainId: 1,
      transactionAuthority: 'none',
      valuation: 'caller_declared_post_action_usd',
    },
    market: {
      assetSymbol: input.assetSymbol.trim().toUpperCase(),
      symbol: market?.symbol ?? symbol,
      quoteAsset: market?.quoteAsset ?? 'USDT',
      settleAsset: market?.settleAsset ?? 'USDT',
      isOpen: market?.isOpen ?? null,
      isCloseOnly: market?.isCloseOnly ?? null,
      maxLeverage: market ? maxLeverageForNotional(market, input.sizeUsd) : null,
      parameterSource: market ? 'synthetix-mainnet-info-api' : 'unavailable',
      parametersObservedAt: options.marketObservedAt ?? null,
    },
    projected: {
      sizeUsd: input.sizeUsd,
      marginValueUsd: input.marginValueUsd,
      effectiveLeverage: input.sizeUsd / input.marginValueUsd,
      remainingMaxLeverageHeadroomPct: null,
    },
    oracleChecks: {},
    venue,
    reasons: [reason],
    next: {
      execution: 'not_performed',
      priorSeal: 'Review the current Synthetix Exchange market and account state independently.',
    },
  };
}

export async function assessSynthetixMainnetPerpGuard(
  rawInput: SynthetixMainnetPerpGuardInput,
  dependencies: SynthetixMainnetPerpGuardDependencies = {}
): Promise<SynthetixMainnetPerpGuardResult> {
  const input = SynthetixMainnetPerpGuardInputSchema.parse(rawInput);
  const fetcher = dependencies.fetcher ?? fetch;
  const checkOracle = dependencies.checkOracle ?? preTradeSafetyCheck;
  const now = dependencies.now ?? (() => new Date());
  const evaluatedAt = now().toISOString();
  const symbol = `${input.assetSymbol.trim().toUpperCase()}-USDT`;

  const snapshot = await fetchSynthetixPerpMarketSnapshot(symbol, { fetcher, now });
  const { exchangeStatus, market, marketObservedAt } = snapshot;
  if (exchangeStatus !== 'ok') {
    return blockedResult(
      input,
      evaluatedAt,
      'Synthetix Exchange is not reporting operational status.',
      {
        exchangeStatus,
        venueObservation: { status: 'unavailable', observedAt: evaluatedAt },
      }
    );
  }

  if (!market) {
    return blockedResult(
      input,
      evaluatedAt,
      'The selected market is not listed by Synthetix Exchange.',
      {
        exchangeStatus,
        marketObservedAt,
      }
    );
  }
  if (market.baseAsset.toUpperCase() !== input.assetSymbol.trim().toUpperCase()) {
    return blockedResult(
      input,
      evaluatedAt,
      'Synthetix market metadata does not match the selected asset.',
      { exchangeStatus, market, marketObservedAt }
    );
  }
  if (market.quoteAsset !== 'USDT' || market.settleAsset !== 'USDT') {
    return blockedResult(
      input,
      evaluatedAt,
      'The selected market does not use the reviewed USDT quote and settlement unit.',
      { exchangeStatus, market, marketObservedAt }
    );
  }
  if (!market.isOpen || market.isCloseOnly) {
    return blockedResult(
      input,
      evaluatedAt,
      market.isCloseOnly
        ? 'Synthetix reports this market as close-only; opening a position is not assessed.'
        : 'Synthetix reports this market as closed; opening a position is not assessed.',
      { exchangeStatus, market, marketObservedAt }
    );
  }

  const { price, funding, orderbook } = snapshot;
  if (!price || !funding || !orderbook) throw new Error('SYNTHETIX_LIVE_DATA_UNAVAILABLE');
  const observedAtMs = price.timestamp;
  const nowMs = now().getTime();
  const ageMs = nowMs - observedAtMs;
  if (ageMs < 0 || ageMs > MAX_MARKET_PRICE_AGE_MS) {
    return blockedResult(
      input,
      evaluatedAt,
      'Synthetix market price data is stale or has a future timestamp; no risk assessment was issued.',
      {
        exchangeStatus,
        market,
        marketObservedAt,
        venueObservation: {
          status: 'unavailable',
          observedAt: new Date(observedAtMs).toISOString(),
          sourceFreshnessSeconds: Math.max(0, ageMs / 1_000),
        },
      }
    );
  }

  const markPrice = numeric(price.markPrice);
  const indexPrice = numeric(price.indexPrice);
  const lastPrice = numeric(price.lastPrice);
  const bids = orderbook.bids.slice(0, SYNTHETIX_ORDERBOOK_LEVELS);
  const asks = orderbook.asks.slice(0, SYNTHETIX_ORDERBOOK_LEVELS);
  if (bids.length === 0 || asks.length === 0) {
    return blockedResult(
      input,
      evaluatedAt,
      'The live Synthetix order book is empty on one side; no risk assessment was issued.',
      {
        exchangeStatus,
        market,
        marketObservedAt,
        venueObservation: {
          status: 'unavailable',
          observedAt: new Date(observedAtMs).toISOString(),
          sourceFreshnessSeconds: Math.max(0, ageMs / 1_000),
          markPrice,
          indexPrice,
          lastPrice,
        },
      }
    );
  }

  const sortedBids = bids.slice().sort((left, right) => numeric(right[0]) - numeric(left[0]));
  const sortedAsks = asks.slice().sort((left, right) => numeric(left[0]) - numeric(right[0]));
  const bestBid = numeric(sortedBids[0]![0]);
  const bestAsk = numeric(sortedAsks[0]![0]);
  if (bestBid <= 0 || bestAsk <= 0 || bestAsk < bestBid) {
    return blockedResult(
      input,
      evaluatedAt,
      'The live Synthetix order book has invalid or crossed top-of-book prices.',
      {
        exchangeStatus,
        market,
        marketObservedAt,
        venueObservation: {
          status: 'unavailable',
          observedAt: new Date(observedAtMs).toISOString(),
          sourceFreshnessSeconds: Math.max(0, ageMs / 1_000),
          markPrice,
          indexPrice,
          lastPrice,
          bestBid,
          bestAsk,
        },
      }
    );
  }
  const midPrice = (bestBid + bestAsk) / 2;
  const spreadBps = ((bestAsk - bestBid) / midPrice) * 10_000;
  const markIndexDeviationBps = Math.abs(((markPrice - indexPrice) / indexPrice) * 10_000);
  const sideLevels = input.action === 'open_long' ? sortedAsks : sortedBids;
  const sideDepthUsd = visibleDepthUsd(sideLevels);
  if (![spreadBps, markIndexDeviationBps].every(Number.isFinite))
    throw new Error('SYNTHETIX_MARKET_METRICS_INVALID');
  const maxLeverage = maxLeverageForNotional(market, input.sizeUsd);
  if (maxLeverage === null) {
    return blockedResult(
      input,
      evaluatedAt,
      'The selected notional does not match any live Synthetix margin tier; no leverage assessment was issued.',
      { exchangeStatus, market, marketObservedAt }
    );
  }

  const [underlyingResult, settlementResult] = await Promise.all([
    checkOracle({
      asset: input.assetSymbol.trim().toUpperCase(),
      chainId: SYNTHETIX_MAINNET_PERPS_CHAIN_ID,
      action: 'swap',
      tradeAmountUsd: input.sizeUsd,
    }),
    checkOracle({
      asset: input.marginAssetSymbol,
      chainId: SYNTHETIX_MAINNET_PERPS_CHAIN_ID,
      action: 'swap',
      tradeAmountUsd: input.marginValueUsd,
    }),
  ]);

  const effectiveLeverage = input.sizeUsd / input.marginValueUsd;
  const remainingMaxLeverageHeadroomPct = Math.max(0, (1 - effectiveLeverage / maxLeverage) * 100);
  const reasons: string[] = [];
  let verdict: SynthetixMainnetPerpGuardVerdict = 'ALLOW';
  if (
    isBlockingOracleVerdict(underlyingResult.verdict) ||
    isBlockingOracleVerdict(settlementResult.verdict)
  ) {
    verdict = 'BLOCK';
    reasons.push(
      'At least one underlying or USDT settlement-reference oracle assessment is DANGER or BLOCK.'
    );
  }
  if (effectiveLeverage >= maxLeverage) {
    verdict = 'BLOCK';
    reasons.push('Declared effective leverage is at or above the live Synthetix tier maximum.');
  } else if (effectiveLeverage >= maxLeverage * 0.9) {
    if (verdict !== 'BLOCK') verdict = 'CAUTION';
    reasons.push('Declared effective leverage is within 10% of the live Synthetix tier maximum.');
  }
  if (underlyingResult.verdict === 'CAUTION' || settlementResult.verdict === 'CAUTION') {
    if (verdict !== 'BLOCK') verdict = 'CAUTION';
    reasons.push('At least one independent oracle assessment requires review.');
  }
  const venueIntegrity = evaluatePerpGuardVenueIntegrity({
    venueLabel: 'Synthetix Exchange',
    indexPriceLabel: 'index price',
    divergenceLabel: 'mark/index',
    markIndexDeviationBps,
    consensusVenueDeviationPct: computeConsensusVenueDeviationPct(
      indexPrice,
      underlyingResult.consensusPrice
    ),
    marketStatus: market.isOpen && !market.isCloseOnly ? 'TRADING' : 'CLOSE_ONLY',
  });
  verdict = escalatePerpGuardVerdict(verdict, venueIntegrity.verdict);
  reasons.push(...venueIntegrity.reasons);
  if (reasons.length === 0) {
    reasons.push(
      'Independent oracle and venue-integrity checks passed, live market data is fresh, and declared leverage is below the live tier maximum.'
    );
  }

  return {
    schema: 'insight.synthetix-mainnet-perp-guard.v1',
    verdict,
    protocolId: SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID,
    action: input.action,
    evaluatedAt,
    scope: {
      chainId: SYNTHETIX_MAINNET_PERPS_CHAIN_ID,
      transactionAuthority: 'none',
      valuation: 'caller_declared_post_action_usd',
    },
    market: {
      assetSymbol: market.baseAsset,
      symbol: market.symbol,
      quoteAsset: market.quoteAsset,
      settleAsset: market.settleAsset,
      isOpen: market.isOpen,
      isCloseOnly: market.isCloseOnly,
      maxLeverage,
      parameterSource: 'synthetix-mainnet-info-api',
      parametersObservedAt: marketObservedAt,
    },
    projected: {
      sizeUsd: input.sizeUsd,
      marginValueUsd: input.marginValueUsd,
      effectiveLeverage,
      remainingMaxLeverageHeadroomPct,
    },
    oracleChecks: {
      underlying: oracleSummary(underlyingResult),
      settlement: oracleSummary(settlementResult),
    },
    venue: {
      status: 'observed',
      source: 'synthetix-mainnet-info-api',
      exchangeStatus,
      observedAt: new Date(observedAtMs).toISOString(),
      sourceFreshnessSeconds: Math.max(0, ageMs / 1_000),
      markPrice,
      indexPrice,
      lastPrice,
      bestBid,
      bestAsk,
      spreadBps,
      markIndexDeviationBps,
      estimatedFundingRate: numeric(funding.estimatedFundingRate),
      fundingIntervalMs: funding.fundingInterval ?? null,
      nextFundingTime:
        funding.nextFundingTime !== undefined
          ? new Date(funding.nextFundingTime).toISOString()
          : null,
      visibleSideDepthUsd: sideDepthUsd,
      visibleSideDepthLevels: sideLevels.length,
    },
    reasons,
    next: {
      execution: 'not_performed',
      priorSeal: 'Review the current Synthetix Exchange market and account state independently.',
    },
  };
}
