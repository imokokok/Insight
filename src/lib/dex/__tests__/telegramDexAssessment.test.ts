import { TELEGRAM_DEX_PROFILES, TELEGRAM_DEX_PROFILE_IDS } from '@/lib/telegram/scenario-profiles';

import { prepareBaseAgentSwapGuard, type BaseAgentSwapGuardResult } from '../baseAgentSwapGuard';
import { createBaseAgentSwapGuardDecision } from '../baseAgentSwapGuardAttestation';
import { baseAgentSwapGuardDecisionHash } from '../baseAgentSwapGuardContract';
import { getReviewedUniswapV3PreTradeEvidence } from '../preTradeUniswapV3';
import {
  createTelegramDexAssessment,
  TelegramDexAssessmentInputSchema,
} from '../telegramDexAssessment';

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
jest.mock('../preTradeUniswapV3', () => ({
  getReviewedUniswapV3PreTradeEvidence: jest.fn(),
}));

const recipient = `0x${'1'.repeat(40)}`;
const deadlineUnixSeconds = Math.floor(Date.now() / 1_000) + 300;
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
    (createBaseAgentSwapGuardDecision as jest.Mock).mockImplementation(async (guard) => ({
      schema: 'insight.base-agent-swap-guard-decision.v1',
      guard,
      decisionHash: guard.decisionHash,
      attestation: null,
    }));
  });

  it('accepts quote-only input for each of the nine reviewed routes', () => {
    expect(TELEGRAM_DEX_PROFILE_IDS).toHaveLength(9);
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
      quote: { amountOut: '2500', priceImpactBps: 4 },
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
