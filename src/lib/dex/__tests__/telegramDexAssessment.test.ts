import { encodeFunctionData, encodeFunctionResult, parseAbi } from 'viem';

import { getConsensusPrice } from '@/lib/api/services/consensusPriceService';
import { reviewedAerodromeSlipstreamProfile } from '@/lib/dex/aerodromeSlipstream';
import { createTelegramAssessmentEvidenceContract } from '@/lib/telegram/evidence-contract';
import { TELEGRAM_DEX_PROFILES, TELEGRAM_DEX_PROFILE_IDS } from '@/lib/telegram/scenario-profiles';

import { prepareBaseAgentSwapGuard, type BaseAgentSwapGuardResult } from '../baseAgentSwapGuard';
import { createBaseAgentSwapGuardDecision } from '../baseAgentSwapGuardAttestation';
import { baseAgentSwapGuardDecisionHash } from '../baseAgentSwapGuardContract';
import { getReviewedAerodromeSlipstreamPreTradeEvidence } from '../preTradeAerodromeSlipstream';
import { getReviewedUniswapV3PreTradeEvidence } from '../preTradeUniswapV3';
import {
  createTelegramDexAssessment,
  TelegramDexAssessmentInputSchema,
} from '../telegramDexAssessment';
import { UniswapV3MarketRpcClient } from '../uniswapV3Market';

jest.mock('../baseAgentSwapGuard', () => ({
  ...jest.requireActual('../baseAgentSwapGuard'),
  prepareBaseAgentSwapGuard: jest.fn(),
}));
jest.mock('../baseAgentSwapGuardAttestation', () => ({
  createBaseAgentSwapGuardDecision: jest.fn(async (guard) => ({
    schema: 'insight.base-agent-swap-guard-decision.v1',
    guard,
    decisionHash: guard.decisionHash,
    attestation: null,
  })),
}));
jest.mock('../preTradeAerodromeSlipstream', () => ({
  getReviewedAerodromeSlipstreamPreTradeEvidence: jest.fn(),
}));
jest.mock('../preTradeUniswapV3', () => ({
  getReviewedUniswapV3PreTradeEvidence: jest.fn(),
}));
jest.mock('@/lib/api/services/consensusPriceService', () => ({
  getConsensusPrice: jest.fn(),
}));

const recipient = `0x${'1'.repeat(40)}`;
const deadlineUnixSeconds = Math.floor(Date.now() / 1_000) + 300;

const BENCHMARK_PRICES: Record<string, number> = {
  USDC: 1,
  USDT: 1,
  ETH: 2_500,
  BTC: 100_000,
  BNB: 600,
  HYPE: 25,
};

function consensusResponse(symbol: string, price: number, participantCount = 2) {
  const now = Date.now();
  const providers = Array.from({ length: participantCount }, (_, index) => ({
    provider: index === 0 ? 'chainlink' : 'pyth',
    symbol,
    price,
    timestamp: now,
    retrievedAt: now,
    status: 'success',
    isStale: false,
    countsTowardOracleQuorum: true,
    deviationPct: 0,
    confidence: 0.9,
  }));
  return {
    symbol,
    chain: 'ethereum',
    consensusPrice: price,
    method: 'weighted_median',
    recommendedMethod: 'weighted_median',
    confidence: 0.8,
    confidenceLevel: 'high',
    agreement: 1,
    participantCount,
    excludedCount: 0,
    excludedProviders: [],
    priceRange: { min: price, max: price },
    methodResults: {
      median: price,
      trimmed_mean: price,
      weighted_median: price,
      iqr_filtered: price,
    },
    providers,
    recommendedProvider: 'chainlink',
  };
}

type NewRouteTest = {
  profileId: string;
  direction: 'token0-to-token1' | 'token1-to-token0';
  market: string;
  quoteRate: number;
  pool: string;
  token0: string;
  token1: string;
  feeTier: number;
};

const NEW_ROUTES: readonly NewRouteTest[] = [
  {
    profileId: 'ethereum-uniswap-v3-usdc-weth-3000',
    direction: 'token0-to-token1',
    market: 'USDC/WETH',
    quoteRate: 0.0004,
    pool: '0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8',
    token0: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    token1: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    feeTier: 3_000,
  },
  {
    profileId: 'ethereum-uniswap-v3-usdc-usdt-100',
    direction: 'token0-to-token1',
    market: 'USDC/USDT',
    quoteRate: 1,
    pool: '0x3416cF6C708Da44DB2624D63ea0AAef7113527C6',
    token0: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    token1: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    feeTier: 100,
  },
  {
    profileId: 'arbitrum-uniswap-v3-weth-usdc-500',
    direction: 'token0-to-token1',
    market: 'WETH/USDC',
    quoteRate: 2_500,
    pool: '0xC6962004f452bE9203591991D15f6b388e09E8D0',
    token0: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    token1: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    feeTier: 500,
  },
  {
    profileId: 'base-uniswap-v3-usdc-cbbtc-500',
    direction: 'token0-to-token1',
    market: 'USDC/CBBTC',
    quoteRate: 0.00001,
    pool: '0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef',
    token0: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    token1: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf',
    feeTier: 500,
  },
  {
    profileId: 'bnb-pancakeswap-v3-usdt-btcb-500',
    direction: 'token0-to-token1',
    market: 'USDT/BTCB',
    quoteRate: 0.00001,
    pool: '0x46Cf1cF8c69595804ba91dFdd8d6b960c9B0a7C4',
    token0: '0x55d398326f99059fF775485246999027B3197955',
    token1: '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c',
    feeTier: 500,
  },
];

function newRouteEvidence(route: NewRouteTest, overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  const blockTimestamp = new Date(now - 8_000).toISOString();
  return {
    profile: route.profileId,
    direction: route.direction,
    venue: route.profileId.includes('pancakeswap') ? 'pancakeswap-v3' : 'uniswap-v3',
    market: route.market,
    observedAt: new Date(now).toISOString(),
    block: { number: '123', hash: `0x${'1'.repeat(64)}`, timestamp: blockTimestamp },
    sourceFreshnessSeconds: 8,
    twapDeviationBpsFromSpot: 3,
    quote: {
      amountOut: 1,
      amountOutRaw: '1',
      priceImpactBps: 4,
      ...(route.direction === 'token0-to-token1'
        ? { effectiveToken1PerToken0: route.quoteRate }
        : { effectiveToken0PerToken1: route.quoteRate }),
    },
    contracts: {
      factory: `0x${'2'.repeat(40)}`,
      pool: route.pool,
      quoterV2: `0x${'3'.repeat(40)}`,
      token0: route.token0,
      token1: route.token1,
      feeTier: route.feeTier,
      codeIdentity: {
        factory: `0x${'a'.repeat(64)}`,
        quoterV2: `0x${'b'.repeat(64)}`,
        pool: `0x${'c'.repeat(64)}`,
      },
    },
    spotToken1PerToken0: route.quoteRate,
    twapToken1PerToken0: route.quoteRate,
    ...overrides,
  };
}

const guardedInput = {
  profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
  direction: 'token0-to-token1',
  amountIn: '0.1',
  maxSlippageBps: 50,
  deadlineUnixSeconds,
  executionMode: 'guarded',
  recipient,
  sourceDecisionPriceUsd: 3_000,
  destinationDecisionPriceUsd: 1,
} as const;

function allowedGuard(
  blockTimestamp: string,
  sourceFreshnessSeconds: number
): BaseAgentSwapGuardResult {
  const guard = {
    schema: 'insight.base-agent-swap-guard.v1',
    verdict: 'ALLOW',
    reasonCodes: [],
    evaluatedAt: new Date().toISOString(),
    validUntil: Math.floor(Date.now() / 1_000) + 60,
    scope: {
      chainId: 8453,
      profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
      transactionAuthority: 'none',
      supportedCallShape: 'reviewed_single_hop_direct_router',
      accountAbstraction: 'not_assessed',
    },
    policy: {
      maxSlippageBps: 50,
      maxPriceImpactBps: 100,
      maxTwapDeviationBps: 200,
      maxReferenceDeviationBps: 150,
      maxQuoteAgeSeconds: 60,
    },
    market: {
      venue: 'aerodrome-slipstream',
      market: 'WETH/USDC',
      sourceAsset: 'WETH',
      destinationAsset: 'USDC',
      observedAt: new Date().toISOString(),
      quoteAgeSeconds: 0,
      sourceFreshnessSeconds,
      block: {
        number: '123',
        hash: `0x${'1'.repeat(64)}`,
        timestamp: blockTimestamp,
      },
      pool: `0x${'2'.repeat(40)}`,
      quoter: `0x${'3'.repeat(40)}`,
      router: { address: `0x${'4'.repeat(40)}`, codeHash: `0x${'5'.repeat(64)}` },
      exactInput: {
        amountInRaw: '100000000000000000',
        quotedAmountOutRaw: '2500000000',
        amountOutMinimumRaw: '2475000000',
        effectiveDestinationPerSource: 2_500,
        routeQuotePriceUsd: 2_500,
        destinationConsensusPriceUsd: 1,
        priceImpactBps: 10,
        twapDeviationBpsFromSpot: 5,
      },
    },
    binding: null,
    oracleChecks: null,
    preTradeAttestations: null,
    transactionsToSign: null,
    next: {
      humanConfirmationRequired: true,
      action: 'bind_and_request_user_confirmation',
      priorSeal: 'Bind decisionHash and the identical approval/swap calls before authorization.',
    },
    decisionHash: `0x${'0'.repeat(64)}`,
    caveats: [],
  } as unknown as BaseAgentSwapGuardResult;
  const { decisionHash: _ignored, ...unsigned } = guard;
  return { ...guard, decisionHash: baseAgentSwapGuardDecisionHash(unsigned) };
}

describe('Telegram DEX assessment input and route coverage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getConsensusPrice as jest.Mock).mockImplementation(async (symbol: string) =>
      consensusResponse(symbol, BENCHMARK_PRICES[symbol] ?? 1)
    );
    (createBaseAgentSwapGuardDecision as jest.Mock).mockImplementation(async (guard) => ({
      schema: 'insight.base-agent-swap-guard-decision.v1',
      guard,
      decisionHash: guard.decisionHash,
      attestation: null,
    }));
  });

  it('accepts quote-only input for each of the fifteen reviewed routes', () => {
    expect(TELEGRAM_DEX_PROFILE_IDS).toHaveLength(15);
    for (const profileId of TELEGRAM_DEX_PROFILE_IDS) {
      const profile = TELEGRAM_DEX_PROFILES[profileId];
      const result = TelegramDexAssessmentInputSchema.safeParse({
        profileId,
        direction: 'token0-to-token1',
        amountIn: '0.1',
        ...(profile.venue === 'jupiter' ? { maxSlippageBps: 50 } : {}),
        deadlineUnixSeconds,
      });
      expect(result.success).toBe(true);
    }
  });

  it('accepts guarded exact-call requests only for the five catalogued Guard profiles', () => {
    const guardedProfiles = TELEGRAM_DEX_PROFILE_IDS.filter(
      (profileId) => TELEGRAM_DEX_PROFILES[profileId].guardProfileId
    );
    expect(guardedProfiles).toHaveLength(5);
    for (const profileId of guardedProfiles) {
      expect(
        TelegramDexAssessmentInputSchema.safeParse({ ...guardedInput, profileId }).success
      ).toBe(true);
    }
    expect(TelegramDexAssessmentInputSchema.safeParse(guardedInput).success).toBe(true);
    expect(
      TelegramDexAssessmentInputSchema.safeParse({
        ...guardedInput,
        profileId: 'hyperevm-hyperswap-v3-whype-usdc-500',
      }).success
    ).toBe(false);
  });

  it('requires a recipient and both caller-declared prices for guarded mode', () => {
    const { recipient: _recipient, ...withoutRecipient } = guardedInput;
    expect(TelegramDexAssessmentInputSchema.safeParse(withoutRecipient).success).toBe(false);
    const { destinationDecisionPriceUsd: _price, ...withoutDestinationPrice } = guardedInput;
    expect(TelegramDexAssessmentInputSchema.safeParse(withoutDestinationPrice).success).toBe(false);
  });

  it('rejects guard-only fields in quote-only mode and unknown properties', () => {
    expect(
      TelegramDexAssessmentInputSchema.safeParse({
        ...guardedInput,
        executionMode: 'quote_only',
      }).success
    ).toBe(false);
    expect(
      TelegramDexAssessmentInputSchema.safeParse({
        profileId: 'base-weth-usdc',
        direction: 'token0-to-token1',
        amountIn: '1',
        maxSlippageBps: 50,
        deadlineUnixSeconds,
        routerAddress: `0x${'2'.repeat(40)}`,
      }).success
    ).toBe(false);
  });

  it('rejects caller policy tied to a different route or mode before fetching evidence', async () => {
    const callerPolicy = {
      scenario: 'dex_swap',
      owner: 'user',
      profileId: 'base-pancakeswap-v3-usdc-usdt',
      executionMode: 'guarded',
      maxPriceImpactBps: 50,
      maxTwapDeviationBps: 75,
      maxReferenceDeviationBps: 100,
      maxQuoteAgeSeconds: 60,
    } as const;
    await expect(
      createTelegramDexAssessment({
        input: guardedInput,
        request: {},
        callerPolicy,
      })
    ).rejects.toThrow('SCENARIO_INPUT_MISMATCH');
    expect(prepareBaseAgentSwapGuard).not.toHaveBeenCalled();
    expect(getReviewedUniswapV3PreTradeEvidence).not.toHaveBeenCalled();
  });

  it('reports the pool block timestamp and its age for quote-only evidence', async () => {
    const now = Math.floor(Date.now() / 1_000);
    const blockTimestamp = new Date((now - 8) * 1_000).toISOString();
    (getReviewedUniswapV3PreTradeEvidence as jest.Mock).mockResolvedValue({
      profile: 'base-weth-usdc',
      direction: 'token0-to-token1',
      venue: 'uniswap-v3',
      market: 'WETH/USDC',
      observedAt: new Date().toISOString(),
      block: { number: '123', hash: `0x${'1'.repeat(64)}`, timestamp: blockTimestamp },
      sourceFreshnessSeconds: 8,
      twapDeviationBpsFromSpot: 3,
      quote: { amountOut: '2500', priceImpactBps: 4, effectiveToken1PerToken0: 2_500 },
      contracts: {
        pool: `0x${'1'.repeat(40)}`,
        token0: `0x${'2'.repeat(40)}`,
        token1: `0x${'3'.repeat(40)}`,
      },
      spotToken1PerToken0: 2_500,
      twapToken1PerToken0: 2_499,
    });
    const result = await createTelegramDexAssessment({
      input: {
        profileId: 'base-weth-usdc',
        direction: 'token0-to-token1',
        amountIn: '1',
        deadlineUnixSeconds,
      },
      request: {},
    });
    expect(result.verdict).toBe('CAUTION');
    expect(result.evaluatedAt).not.toBe(blockTimestamp);
    expect(result.quote.observedAt).toBe(blockTimestamp);
    expect(result.quote.sourceFreshnessSeconds).toBeGreaterThanOrEqual(8);
    expect(result.transactionIntent.recipientBinding).toBe('not_collected');
  });

  it('caps guarded call validity at the source block quote-age deadline and rehashes', async () => {
    const now = Math.floor(Date.now() / 1_000);
    const blockTimestamp = new Date((now - 20) * 1_000).toISOString();
    const guard = allowedGuard(blockTimestamp, 20);
    (prepareBaseAgentSwapGuard as jest.Mock).mockResolvedValue(guard);
    const result = await createTelegramDexAssessment({
      input: guardedInput,
      request: {},
      callerPolicy: {
        scenario: 'dex_swap',
        owner: 'user',
        profileId: guardedInput.profileId,
        executionMode: 'guarded',
        maxPriceImpactBps: 100,
        maxTwapDeviationBps: 200,
        maxReferenceDeviationBps: 150,
        maxQuoteAgeSeconds: 60,
      },
    });
    const expectedValidUntil = Math.floor(Date.parse(blockTimestamp) / 1_000) + 60;
    expect(result.guardSummary.validUntil).toBe(expectedValidUntil);
    expect(result.quote.observedAt).toBe(blockTimestamp);
    expect(result.quote.quoteAgeSeconds).toBeGreaterThanOrEqual(20);
    expect(result.guardSummary.market.observedAt).toBe(blockTimestamp);
    expect(createBaseAgentSwapGuardDecision).toHaveBeenCalled();
    const normalizedGuard = (createBaseAgentSwapGuardDecision as jest.Mock).mock
      .calls[0][0] as BaseAgentSwapGuardResult;
    const { decisionHash, ...unsigned } = normalizedGuard;
    expect(decisionHash).toBe(baseAgentSwapGuardDecisionHash(unsigned));
  });

  it('blocks guarded calls when the source block quote has expired', async () => {
    const now = Math.floor(Date.now() / 1_000);
    const blockTimestamp = new Date((now - 70) * 1_000).toISOString();
    (prepareBaseAgentSwapGuard as jest.Mock).mockResolvedValue(allowedGuard(blockTimestamp, 70));
    const result = await createTelegramDexAssessment({
      input: guardedInput,
      request: {},
      callerPolicy: {
        scenario: 'dex_swap',
        owner: 'user',
        profileId: guardedInput.profileId,
        executionMode: 'guarded',
        maxPriceImpactBps: 100,
        maxTwapDeviationBps: 200,
        maxReferenceDeviationBps: 150,
        maxQuoteAgeSeconds: 60,
      },
    });
    expect(result.guardSummary.verdict).toBe('BLOCK');
    expect(result.guardSummary.validUntil).toBeNull();
    expect(result.guardSummary.callsPrepared).toBe(false);
    expect(result.reasons).toContain('QUOTE_EXPIRED_OR_TIMESTAMP_INVALID');
    expect(result.transactionIntent.execution).toBe('calls_withheld');
  });
});

type NewRouteAssessment = {
  verdict: string;
  scope: { chainId: number };
  quote: { block: unknown };
  priceIntegrity: { independentBenchmark: unknown };
  policyMetrics: { enforced: { referenceDeviationBps: boolean } };
  sourceEvidence?: unknown[];
};

describe('registry-backed references for existing DEX routes', () => {
  const routes = [
    ['base-aerodrome-slipstream-weth-usdc-cl100', 'base', 'ETH', 'USDC'],
    ['base-aerodrome-slipstream-usdc-usdt-cl1', 'base', 'USDC', 'USDT'],
    ['base-weth-usdc', 'base', 'ETH', 'USDC'],
    ['base-uniswap-v3-weth-usdc-500', 'base', 'ETH', 'USDC'],
    ['base-pancakeswap-v3-usdc-usdt', 'base', 'USDC', 'USDT'],
    ['bnb-pancakeswap-v3-usdt-usdc', 'bnb-chain', 'USDT', 'USDC'],
    ['bnb-pancakeswap-v3-usdt-wbnb', 'bnb-chain', 'USDT', 'BNB'],
    ['hyperevm-hyperswap-v3-whype-usdc-500', 'hyperevm', 'HYPE', 'USDC'],
  ] as const;

  beforeEach(() => {
    jest.clearAllMocks();
    (getConsensusPrice as jest.Mock).mockImplementation(async (symbol: string) =>
      consensusResponse(symbol, BENCHMARK_PRICES[symbol]!)
    );
  });

  it('checks both directions using the route chain and underlying USD references', async () => {
    for (const [profileId, chain, base, quote] of routes) {
      const rate = BENCHMARK_PRICES[base]! / BENCHMARK_PRICES[quote]!;
      for (const direction of ['token0-to-token1', 'token1-to-token0'] as const) {
        const route: NewRouteTest = {
          profileId,
          direction,
          market: `${base}/${quote}`,
          quoteRate: direction === 'token0-to-token1' ? rate : 1 / rate,
          pool: `0x${'1'.repeat(40)}`,
          token0: `0x${'2'.repeat(40)}`,
          token1: `0x${'3'.repeat(40)}`,
          feeTier: 500,
        };
        const evidence = newRouteEvidence(route, { venue: TELEGRAM_DEX_PROFILES[profileId].venue });
        (getReviewedUniswapV3PreTradeEvidence as jest.Mock).mockResolvedValue(evidence);
        (getReviewedAerodromeSlipstreamPreTradeEvidence as jest.Mock).mockResolvedValue(evidence);
        const result = await createTelegramDexAssessment({
          input: { profileId, direction, amountIn: '1', deadlineUnixSeconds },
          request: {},
        });
        expect(result.verdict).toBe('CAUTION');
        expect(result.priceIntegrity.independentBenchmark).toMatchObject({
          chain,
          symbols: [base, quote],
          deviationBps: 0,
        });
        expect(getConsensusPrice).toHaveBeenCalledWith(
          base,
          chain,
          undefined,
          undefined,
          expect.anything()
        );
        expect(getConsensusPrice).toHaveBeenCalledWith(
          quote,
          chain,
          undefined,
          undefined,
          expect.anything()
        );
        if (
          profileId === 'base-aerodrome-slipstream-weth-usdc-cl100' ||
          profileId === 'base-aerodrome-slipstream-usdc-usdt-cl1'
        ) {
          const profile = reviewedAerodromeSlipstreamProfile(profileId);
          expect(result.sourceEvidence?.[0]).toMatchObject({
            source: {
              assetIds: [
                `eip155:8453/erc20:${profile.token0.address}`,
                `eip155:8453/erc20:${profile.token1.address}`,
              ],
            },
          });
        }
      }
    }
  });

  it('does not claim a reference when a registered consensus lacks quorum', async () => {
    const profileId = 'base-aerodrome-slipstream-weth-usdc-cl100';
    const route: NewRouteTest = {
      profileId,
      direction: 'token0-to-token1',
      market: 'WETH/USDC',
      quoteRate: 2500,
      pool: `0x${'1'.repeat(40)}`,
      token0: `0x${'2'.repeat(40)}`,
      token1: `0x${'3'.repeat(40)}`,
      feeTier: 100,
    };
    (getReviewedAerodromeSlipstreamPreTradeEvidence as jest.Mock).mockResolvedValue(
      newRouteEvidence(route, { venue: 'aerodrome-slipstream' })
    );
    (getConsensusPrice as jest.Mock).mockImplementation(async (symbol: string) =>
      consensusResponse(symbol, BENCHMARK_PRICES[symbol]!, 1)
    );
    await expect(
      createTelegramDexAssessment({
        input: { profileId, direction: 'token0-to-token1', amountIn: '1', deadlineUnixSeconds },
        request: {},
      })
    ).rejects.toThrow('SCENARIO_SOURCE_UNAVAILABLE');
  });
});

describe('newly opened Telegram quote-only AMM routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getConsensusPrice as jest.Mock).mockImplementation(async (symbol: string) =>
      consensusResponse(symbol, BENCHMARK_PRICES[symbol] ?? 1)
    );
  });

  it('returns CAUTION with a pinned quote, independent benchmark and v3 evidence for every route', async () => {
    for (const route of NEW_ROUTES) {
      (getReviewedUniswapV3PreTradeEvidence as jest.Mock).mockResolvedValue(
        newRouteEvidence(route)
      );
      const input = {
        profileId: route.profileId,
        direction: route.direction,
        amountIn: '1',
        deadlineUnixSeconds,
      };
      const result = (await createTelegramDexAssessment({
        input,
        request: { scenario: 'dex_swap', input },
      })) as unknown as NewRouteAssessment;
      expect(result.verdict).toBe('CAUTION');
      expect(result.scope.chainId).toBe(
        TELEGRAM_DEX_PROFILES[route.profileId as keyof typeof TELEGRAM_DEX_PROFILES].chainId
      );
      expect(result.quote.block).toMatchObject({
        number: '123',
        hash: `0x${'1'.repeat(64)}`,
      });
      expect(result.priceIntegrity.independentBenchmark).toMatchObject({
        status: 'VERIFIED',
        provider: 'oracle-consensus',
        deviationBps: 0,
      });
      expect(result.policyMetrics.enforced.referenceDeviationBps).toBe(true);
      expect(result.sourceEvidence?.[0]).toMatchObject({
        kind: 'onchain_quote',
        provider: route.profileId.includes('pancakeswap') ? 'pancakeswap-v3' : 'uniswap-v3',
        source: { contractAddress: route.pool, method: 'QuoterV2.quoteExactInputSingle' },
        verification: { method: 'independent_benchmark', status: 'passed', independent: true },
      });
      const contract = createTelegramAssessmentEvidenceContract({
        scenario: 'dex_swap',
        input,
        assessment: result as unknown as Record<string, unknown>,
      });
      expect(contract.schema).toBe('insight.telegram-assessment-evidence.v3');
      expect(contract.observations).toHaveLength(1);
      expect(contract.observations[0].rawEvidence.digest).toMatch(/^0x[\da-f]{64}$/i);
      expect(getReviewedUniswapV3PreTradeEvidence).toHaveBeenCalledWith(
        expect.objectContaining({ profileId: route.profileId }),
        expect.anything()
      );
    }
  });

  it('fails closed on a profile or direction mismatch', async () => {
    const route = NEW_ROUTES[0]!;
    (getReviewedUniswapV3PreTradeEvidence as jest.Mock).mockResolvedValue(
      newRouteEvidence(route, { profile: 'ethereum-uniswap-v3-usdc-usdt-100' })
    );
    await expect(
      createTelegramDexAssessment({
        input: {
          profileId: route.profileId,
          direction: route.direction,
          amountIn: '1',
          deadlineUnixSeconds,
        },
        request: {},
      })
    ).rejects.toThrow('SCENARIO_INPUT_MISMATCH');
  });

  it('fails closed when the independent benchmark is unavailable', async () => {
    const route = NEW_ROUTES[0]!;
    (getReviewedUniswapV3PreTradeEvidence as jest.Mock).mockResolvedValue(newRouteEvidence(route));
    (getConsensusPrice as jest.Mock).mockImplementation(async (symbol: string) =>
      consensusResponse(symbol, BENCHMARK_PRICES[symbol] ?? 1, 1)
    );
    await expect(
      createTelegramDexAssessment({
        input: {
          profileId: route.profileId,
          direction: route.direction,
          amountIn: '1',
          deadlineUnixSeconds,
        },
        request: {},
      })
    ).rejects.toThrow('SCENARIO_SOURCE_UNAVAILABLE');
  });

  it('fails closed when the quote conflicts with the independent benchmark', async () => {
    const route = NEW_ROUTES[0]!;
    (getReviewedUniswapV3PreTradeEvidence as jest.Mock).mockResolvedValue(
      newRouteEvidence(route, {
        quote: { amountOut: 1, priceImpactBps: 4, effectiveToken1PerToken0: 4_000 },
      })
    );
    await expect(
      createTelegramDexAssessment({
        input: {
          profileId: route.profileId,
          direction: route.direction,
          amountIn: '1',
          deadlineUnixSeconds,
        },
        request: {},
      })
    ).rejects.toThrow('REVIEWED_V3_INDEPENDENT_BENCHMARK_CONFLICT');
  });

  it('fails closed when the pinned quote is stale', async () => {
    const route = NEW_ROUTES[0]!;
    const now = Date.now();
    (getReviewedUniswapV3PreTradeEvidence as jest.Mock).mockResolvedValue(
      newRouteEvidence(route, {
        block: {
          number: '123',
          hash: `0x${'1'.repeat(64)}`,
          timestamp: new Date(now - 120_000).toISOString(),
        },
        sourceFreshnessSeconds: 120,
      })
    );
    await expect(
      createTelegramDexAssessment({
        input: {
          profileId: route.profileId,
          direction: route.direction,
          amountIn: '1',
          deadlineUnixSeconds,
        },
        request: {},
      })
    ).rejects.toThrow('SCENARIO_SOURCE_UNAVAILABLE');
  });
});

describe('Robinhood WETH/USDG route with the reviewed on-chain benchmark leg', () => {
  const ROBINHOOD_FEED_ABI = parseAbi([
    'function decimals() view returns (uint8)',
    'function description() view returns (string)',
    'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
  ]);
  const FEED_AGGREGATOR = '0x61B7e5650328764B076A108EFF5fa7282a1B9aD2';

  const robinhoodRoute: NewRouteTest = {
    profileId: 'robinhood-uniswap-v3-weth-usdg-100',
    direction: 'token0-to-token1',
    market: 'WETH/USDG',
    quoteRate: 2_500 / 1.0001,
    pool: '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca',
    token0: '0x0bd7d308f8e1639fab988df18a8011f41eacad73',
    token1: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
    feeTier: 100,
  };

  function spyRobinhoodFeed(feedUpdatedAtSeconds: number, answer = 100_009_905n) {
    const selectors = {
      decimals: encodeFunctionData({ abi: ROBINHOOD_FEED_ABI, functionName: 'decimals' }),
      description: encodeFunctionData({ abi: ROBINHOOD_FEED_ABI, functionName: 'description' }),
      latestRoundData: encodeFunctionData({
        abi: ROBINHOOD_FEED_ABI,
        functionName: 'latestRoundData',
      }),
    };
    jest.spyOn(UniswapV3MarketRpcClient.prototype, 'getChainId').mockResolvedValue(4663);
    jest
      .spyOn(UniswapV3MarketRpcClient.prototype, 'getBlockNumber')
      .mockResolvedValue(142_400_000n);
    jest
      .spyOn(UniswapV3MarketRpcClient.prototype, 'call')
      .mockImplementation(async (to: string, data: string) => {
        expect(to.toLowerCase()).toBe(FEED_AGGREGATOR.toLowerCase());
        if (data.startsWith(selectors.decimals)) {
          return encodeFunctionResult({
            abi: ROBINHOOD_FEED_ABI,
            functionName: 'decimals',
            result: 8,
          }) as `0x${string}`;
        }
        if (data.startsWith(selectors.description)) {
          return encodeFunctionResult({
            abi: ROBINHOOD_FEED_ABI,
            functionName: 'description',
            result: 'USDG / USD',
          }) as `0x${string}`;
        }
        if (data.startsWith(selectors.latestRoundData)) {
          return encodeFunctionResult({
            abi: ROBINHOOD_FEED_ABI,
            functionName: 'latestRoundData',
            result: [
              9_223_372_036_854_775_000n,
              answer,
              0n,
              BigInt(feedUpdatedAtSeconds),
              9_223_372_036_854_775_000n,
            ],
          }) as `0x${string}`;
        }
        throw new Error(`unexpected probe call data ${data.slice(0, 10)}`);
      });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
    (getConsensusPrice as jest.Mock).mockImplementation(async (symbol: string) =>
      consensusResponse(symbol, BENCHMARK_PRICES[symbol] ?? 1)
    );
    (getReviewedUniswapV3PreTradeEvidence as jest.Mock).mockResolvedValue(
      newRouteEvidence(robinhoodRoute)
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns CAUTION with the mixed benchmark and binds the feed identity into the evidence', async () => {
    spyRobinhoodFeed(Math.floor(Date.now() / 1_000) - 3_600);
    const input = {
      profileId: robinhoodRoute.profileId,
      direction: robinhoodRoute.direction,
      amountIn: '1',
      deadlineUnixSeconds,
    };
    const result = (await createTelegramDexAssessment({
      input,
      request: { scenario: 'dex_swap', input },
    })) as unknown as NewRouteAssessment;

    expect(result.verdict).toBe('CAUTION');
    expect(getConsensusPrice).toHaveBeenCalledTimes(1);
    expect(getConsensusPrice).toHaveBeenCalledWith(
      'ETH',
      'ethereum',
      undefined,
      undefined,
      expect.anything()
    );
    expect(result.priceIntegrity.independentBenchmark).toMatchObject({
      status: 'VERIFIED',
      provider: 'oracle-consensus',
      chain: 'ethereum',
      symbols: ['ETH', 'USDG'],
      participantCount: 2,
    });
    expect(result.sourceEvidence?.[0]).toMatchObject({
      kind: 'onchain_quote',
      provider: 'uniswap-v3',
      source: { contractAddress: robinhoodRoute.pool },
      verification: { method: 'independent_benchmark', status: 'passed', independent: true },
    });
    expect(result.sourceEvidence?.[0].verification.reference).toContain('chainlink-4663:USDG/USD');
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'dex_swap',
      input,
      assessment: result as unknown as Record<string, unknown>,
    });
    expect(contract.schema).toBe('insight.telegram-assessment-evidence.v3');
    expect(contract.observations).toHaveLength(1);
  });

  it('never queries consensus for the USDG leg', async () => {
    spyRobinhoodFeed(Math.floor(Date.now() / 1_000) - 3_600);
    const input = {
      profileId: robinhoodRoute.profileId,
      direction: robinhoodRoute.direction,
      amountIn: '1',
      deadlineUnixSeconds,
    };
    const result = (await createTelegramDexAssessment({
      input,
      request: { scenario: 'dex_swap', input },
    })) as unknown as NewRouteAssessment;
    expect(result.verdict).toBe('CAUTION');
    for (const call of (getConsensusPrice as jest.Mock).mock.calls) {
      expect(call[0]).not.toBe('USDG');
    }
  });

  it('fails closed when the on-chain feed answer is stale beyond its heartbeat', async () => {
    spyRobinhoodFeed(Math.floor(Date.now() / 1_000) - 90_000);
    await expect(
      createTelegramDexAssessment({
        input: {
          profileId: robinhoodRoute.profileId,
          direction: robinhoodRoute.direction,
          amountIn: '1',
          deadlineUnixSeconds,
        },
        request: {},
      })
    ).rejects.toThrow('SCENARIO_SOURCE_UNAVAILABLE');
  });

  it('fails closed when the on-chain feed description pin does not match', async () => {
    const selectors = {
      description: encodeFunctionData({
        abi: ROBINHOOD_FEED_ABI,
        functionName: 'description',
      }),
    };
    jest.spyOn(UniswapV3MarketRpcClient.prototype, 'getChainId').mockResolvedValue(4663);
    jest
      .spyOn(UniswapV3MarketRpcClient.prototype, 'getBlockNumber')
      .mockResolvedValue(142_400_000n);
    jest
      .spyOn(UniswapV3MarketRpcClient.prototype, 'call')
      .mockImplementation(async (_to: string, data: string) => {
        if (data.startsWith(selectors.description)) {
          return encodeFunctionResult({
            abi: ROBINHOOD_FEED_ABI,
            functionName: 'description',
            result: 'Some Other Feed',
          }) as `0x${string}`;
        }
        if (
          data.startsWith(encodeFunctionData({ abi: ROBINHOOD_FEED_ABI, functionName: 'decimals' }))
        ) {
          return encodeFunctionResult({
            abi: ROBINHOOD_FEED_ABI,
            functionName: 'decimals',
            result: 8,
          }) as `0x${string}`;
        }
        return encodeFunctionResult({
          abi: ROBINHOOD_FEED_ABI,
          functionName: 'latestRoundData',
          result: [1n, 100_009_905n, 0n, BigInt(Math.floor(Date.now() / 1_000) - 3_600), 1n],
        }) as `0x${string}`;
      });
    await expect(
      createTelegramDexAssessment({
        input: {
          profileId: robinhoodRoute.profileId,
          direction: robinhoodRoute.direction,
          amountIn: '1',
          deadlineUnixSeconds,
        },
        request: {},
      })
    ).rejects.toThrow('SCENARIO_SOURCE_UNAVAILABLE');
  });
});
