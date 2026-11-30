import { hashTypedData, keccak256, toBytes } from 'viem';
import { z } from 'zod';

import { getAttesterAccount } from '@/lib/attestations/attesterAccount';
import { buildKeyRegistryConfig, trustedAttesterEntry } from '@/lib/attestations/keyRegistryConfig';
import { REVIEWED_AERODROME_SLIPSTREAM_PROFILE_IDS } from '@/lib/dex/aerodromeSlipstream';
import {
  BASE_AGENT_SWAP_GUARD_PROFILE_IDS,
  prepareBaseAgentSwapGuard,
} from '@/lib/dex/baseAgentSwapGuard';
import { createBaseAgentSwapGuardDecision } from '@/lib/dex/baseAgentSwapGuardAttestation';
import { getReviewedAerodromeSlipstreamPreTradeEvidence } from '@/lib/dex/preTradeAerodromeSlipstream';
import { getReviewedUniswapV3PreTradeEvidence } from '@/lib/dex/preTradeUniswapV3';
import { BaseLendingProtocolIdSchema } from '@/lib/lending/baseLendingAction';
import { assessBaseLendingGuard } from '@/lib/lending/baseLendingGuard';
import { assessHyperEvmLendingGuard } from '@/lib/lending/hyperEvmLendingGuard';
import { HYPEREVM_CHAIN_ID } from '@/lib/lending/hyperEvmLendingProtocols';
import { MonadLendingProtocolIdSchema } from '@/lib/lending/monadLendingAction';
import { assessMonadLendingGuard } from '@/lib/lending/monadLendingGuard';
import { MONAD_CHAIN_ID } from '@/lib/lending/monadLendingProtocols';
import { assessMultichainEvmLendingGuard } from '@/lib/lending/multichainEvmLendingGuard';
import { lendingProtocolChainId } from '@/lib/lending/multichainEvmLendingProtocols';
import {
  assessBasePerpGuard,
  SYNTHETIX_PERPS_V3_BASE_PROTOCOL_ID,
} from '@/lib/perps/basePerpGuard';
import { fetchBasePerpLiquidityEvidence } from '@/lib/perps/basePerpLiquidityEvidence';
import { assessBnbPerpGuard, BNB_PERP_GUARD_ASTER_PROTOCOL_ID } from '@/lib/perps/bnbPerpGuard';
import { assessHyperliquidPerpGuard } from '@/lib/perps/hyperliquidPerpGuard';
import {
  assessMonadPerpGuard,
  MONAD_PERP_GUARD_PERPL_PROTOCOL_ID,
} from '@/lib/perps/monadPerpGuard';
import {
  assessSolanaPerpGuard,
  SOLANA_PERP_GUARD_DRIFT_V2_PROTOCOL_ID,
} from '@/lib/perps/solanaPerpGuard';
import { preTradeSafetyCheck } from '@/lib/safety/preTrade';

const TELEGRAM_LENDING_PROTOCOL_IDS = [
  'aave-v3-base',
  'morpho-blue-base',
  'compound-v3-base',
  'moonwell-base',
  'aave-v3-polygon',
  'aave-v3-arbitrum',
  'aave-v3-bnb',
  'venus-core-bnb',
  'compound-v3-arbitrum',
  'morpho-blue-arbitrum',
  'morpho-blue-polygon',
  'lista-moolah-bnb',
  'euler-v2-base',
  'euler-v2-arbitrum',
  'dolomite-arbitrum',
  'fluid-vault-t1-base',
  'fluid-vault-t1-arbitrum',
  'morpho-blue-hyperevm',
  'euler-v2-hyperevm',
  'aave-v3-monad',
  'morpho-blue-monad',
  'euler-v2-monad',
  'hyperlend-core-hyperevm',
] as const;
const BASE_LENDING_PROTOCOLS = new Set(BaseLendingProtocolIdSchema.options);
const MONAD_LENDING_PROTOCOLS = new Set(MonadLendingProtocolIdSchema.options);
const TELEGRAM_EXACT_SWAP_PROFILES = new Set<string>([
  ...BASE_AGENT_SWAP_GUARD_PROFILE_IDS,
  'base-pancakeswap-v3-usdc-usdt',
  'bnb-pancakeswap-v3-usdt-usdc',
  'bnb-pancakeswap-v3-usdt-wbnb',
]);

function expectedLendingChainId(protocolId: (typeof TELEGRAM_LENDING_PROTOCOL_IDS)[number]) {
  if (BASE_LENDING_PROTOCOLS.has(protocolId as never)) return 8453;
  if (MONAD_LENDING_PROTOCOLS.has(protocolId as never)) return MONAD_CHAIN_ID;
  if (protocolId === 'hyperlend-core-hyperevm') return HYPEREVM_CHAIN_ID;
  return lendingProtocolChainId(protocolId as Parameters<typeof lendingProtocolChainId>[0]);
}

const lending = z
  .object({
    chainId: z
      .union([
        z.literal(56),
        z.literal(137),
        z.literal(143),
        z.literal(42161),
        z.literal(8453),
        z.literal(999),
      ])
      .optional(),
    protocolId: z.enum(TELEGRAM_LENDING_PROTOCOL_IDS),
    action: z.enum(['supply', 'borrow']),
    collateralSymbol: z.string().regex(/^[A-Za-z][A-Za-z0-9.-]{0,15}$/),
    loanSymbol: z.string().regex(/^[A-Za-z][A-Za-z0-9.-]{0,15}$/),
    collateralValueUsd: z.number().finite().positive().max(1_000_000_000_000),
    debtValueUsd: z.number().finite().min(0).max(1_000_000_000_000),
    marketId: z
      .string()
      .regex(/^0x[a-fA-F0-9]{64}$/)
      .optional(),
    marketAddress: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/)
      .optional(),
    collateralVaultAddress: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/)
      .optional(),
    collateralMarketId: z
      .string()
      .regex(/^(?:0|[1-9][0-9]*)$/)
      .optional(),
    loanMarketId: z
      .string()
      .regex(/^(?:0|[1-9][0-9]*)$/)
      .optional(),
    accountNumber: z
      .string()
      .regex(/^(?:0|[1-9][0-9]*)$/)
      .optional(),
  })
  .strict()
  .superRefine((input, context) => {
    const expectedChainId = expectedLendingChainId(input.protocolId);
    if (input.chainId !== undefined && input.chainId !== expectedChainId) {
      context.addIssue({
        code: 'custom',
        path: ['chainId'],
        message: 'Chain does not match protocol',
      });
    }
    if (input.chainId === undefined && expectedChainId !== 8453) {
      context.addIssue({
        code: 'custom',
        path: ['chainId'],
        message: 'A chain ID is required outside Base',
      });
    }
    if (
      (input.protocolId.startsWith('morpho-blue-') || input.protocolId === 'lista-moolah-bnb') &&
      !input.marketId
    ) {
      context.addIssue({
        code: 'custom',
        path: ['marketId'],
        message: 'Select or enter a market ID',
      });
    }
    if (
      (input.protocolId.startsWith('euler-v2-') ||
        input.protocolId.startsWith('fluid-vault-t1-')) &&
      !input.marketAddress
    ) {
      context.addIssue({
        code: 'custom',
        path: ['marketAddress'],
        message: 'A market address is required',
      });
    }
    if (
      input.protocolId.startsWith('euler-v2-') &&
      input.action === 'borrow' &&
      !input.collateralVaultAddress
    ) {
      context.addIssue({
        code: 'custom',
        path: ['collateralVaultAddress'],
        message: 'A collateral vault address is required for this borrow scenario',
      });
    }
    if (input.protocolId.startsWith('fluid-vault-t1-') && input.action !== 'supply') {
      context.addIssue({
        code: 'custom',
        path: ['action'],
        message: 'Fluid supports supply-only scenarios',
      });
    }
    if (
      input.protocolId === 'dolomite-arbitrum' &&
      (!input.collateralMarketId || !input.loanMarketId || input.accountNumber === undefined)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['collateralMarketId'],
        message: 'Dolomite needs both market IDs and an account number',
      });
    }
  });
const perps = z
  .object({
    protocolId: z.enum([
      'hyperliquid-perps-mainnet',
      SYNTHETIX_PERPS_V3_BASE_PROTOCOL_ID,
      BNB_PERP_GUARD_ASTER_PROTOCOL_ID,
      MONAD_PERP_GUARD_PERPL_PROTOCOL_ID,
      SOLANA_PERP_GUARD_DRIFT_V2_PROTOCOL_ID,
    ]),
    action: z.enum(['open_long', 'open_short']),
    assetSymbol: z.string().regex(/^[A-Za-z][A-Za-z0-9.-]{0,15}$/),
    marginAssetSymbol: z.enum(['USDC', 'USDT', 'AUSD']),
    sizeUsd: z.number().finite().positive().max(1_000_000_000_000),
    marginValueUsd: z.number().finite().positive().max(1_000_000_000_000),
  })
  .strict()
  .superRefine((input, context) => {
    const supportedAssets: Record<string, readonly string[]> = {
      'hyperliquid-perps-mainnet': ['BTC', 'ETH'],
      [SYNTHETIX_PERPS_V3_BASE_PROTOCOL_ID]: ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'PEPE'],
      [BNB_PERP_GUARD_ASTER_PROTOCOL_ID]: ['BTC', 'ETH'],
      [MONAD_PERP_GUARD_PERPL_PROTOCOL_ID]: ['BTC', 'ETH', 'SOL', 'MON'],
      [SOLANA_PERP_GUARD_DRIFT_V2_PROTOCOL_ID]: ['BTC', 'ETH', 'SOL'],
    };
    if (!supportedAssets[input.protocolId]?.includes(input.assetSymbol.toUpperCase())) {
      context.addIssue({
        code: 'custom',
        path: ['assetSymbol'],
        message: 'Asset is not in the reviewed market set',
      });
    }
    const expectedMargin =
      input.protocolId === BNB_PERP_GUARD_ASTER_PROTOCOL_ID
        ? 'USDT'
        : input.protocolId === MONAD_PERP_GUARD_PERPL_PROTOCOL_ID
          ? 'AUSD'
          : 'USDC';
    if (input.marginAssetSymbol !== expectedMargin) {
      context.addIssue({
        code: 'custom',
        path: ['marginAssetSymbol'],
        message: 'Margin asset does not match venue',
      });
    }
  });
const dex = z
  .object({
    profileId: z.enum([
      ...BASE_AGENT_SWAP_GUARD_PROFILE_IDS,
      ...REVIEWED_AERODROME_SLIPSTREAM_PROFILE_IDS,
      'base-weth-usdc',
      'base-uniswap-v3-weth-usdc-500',
      'base-pancakeswap-v3-usdc-usdt',
      'bnb-pancakeswap-v3-usdt-usdc',
      'bnb-pancakeswap-v3-usdt-wbnb',
      'monad-wmon-usdc',
    ]),
    direction: z.enum(['token0-to-token1', 'token1-to-token0']),
    amountIn: z
      .string()
      .regex(/^(?:0\.(?:0*[1-9][0-9]*)|[1-9][0-9]*(?:\.[0-9]+)?)$/)
      .max(32),
    recipient: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/)
      .optional(),
    maxSlippageBps: z.literal(50).optional(),
  })
  .strict()
  .superRefine((input, context) => {
    if (input.recipient && !TELEGRAM_EXACT_SWAP_PROFILES.has(input.profileId)) {
      context.addIssue({
        code: 'custom',
        path: ['profileId'],
        message: 'This route has no reviewed exact-call guard',
      });
    }
  });

export const TelegramScenarioInputSchema = z.discriminatedUnion('scenario', [
  z.object({ scenario: z.literal('base_lending'), input: lending }).strict(),
  z.object({ scenario: z.literal('hyperliquid_perps'), input: perps }).strict(),
  z.object({ scenario: z.literal('dex_swap'), input: dex }).strict(),
]);

function dexRoute(profileId: z.infer<typeof dex>['profileId'], forward: boolean) {
  const aerodrome = profileId.startsWith('base-aerodrome-slipstream-');
  const [asset, destinationAsset, chainId] = profileId.includes('weth-usdc')
    ? [forward ? 'WETH' : 'USDC', forward ? 'USDC' : 'WETH', 8453]
    : profileId === 'bnb-pancakeswap-v3-usdt-usdc'
      ? [forward ? 'USDT' : 'USDC', forward ? 'USDC' : 'USDT', 56]
      : profileId.includes('usdc-usdt')
        ? [forward ? 'USDC' : 'USDT', forward ? 'USDT' : 'USDC', 8453]
        : profileId.includes('usdt-wbnb')
          ? [forward ? 'USDT' : 'WBNB', forward ? 'WBNB' : 'USDT', 56]
          : [forward ? 'WMON' : 'USDC', forward ? 'USDC' : 'WMON', 143];
  return {
    venue: aerodrome ? ('aerodrome-slipstream' as const) : ('uniswap-v3-compatible' as const),
    asset,
    destinationAsset,
    chainId,
  };
}

const DOMAIN = { name: 'Insight Telegram Read-only Assessment', version: '1' } as const;
const ATTESTATION_VALID_FOR_SECONDS = 30 * 86_400;
const TYPES = {
  TelegramScenarioAssessment: [
    { name: 'assessmentHash', type: 'bytes32' },
    { name: 'scenario', type: 'string' },
    { name: 'verdict', type: 'uint8' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
      .join(',')}}`;
  }
  throw new TypeError('Scenario assessment is not canonical JSON');
}

export async function createTelegramScenarioAssessment(raw: unknown) {
  const request = TelegramScenarioInputSchema.parse(raw);
  let assessment: Record<string, unknown>;
  if (request.scenario === 'base_lending') {
    const input = request.input;
    const chainId = input.chainId ?? 8453;
    const { chainId: _declaredChainId, ...guardInput } = input;
    const decision = BASE_LENDING_PROTOCOLS.has(input.protocolId as never)
      ? await assessBaseLendingGuard(guardInput as Parameters<typeof assessBaseLendingGuard>[0])
      : MONAD_LENDING_PROTOCOLS.has(input.protocolId as never)
        ? await assessMonadLendingGuard(guardInput as Parameters<typeof assessMonadLendingGuard>[0])
        : input.protocolId === 'hyperlend-core-hyperevm'
          ? await assessHyperEvmLendingGuard(
              guardInput as Parameters<typeof assessHyperEvmLendingGuard>[0]
            )
          : await assessMultichainEvmLendingGuard({ ...input, chainId } as Parameters<
              typeof assessMultichainEvmLendingGuard
            >[0]);
    assessment = {
      ...decision,
      schema: 'insight.telegram-lending-readonly-assessment.v1',
      scope: { ...decision.scope, chainId, protocolId: input.protocolId },
      limitations: [
        'No wallet or live position was read; USD values are user-declared. Token price integrity and depeg risk were not assessed.',
        'Live protocol parameters and oracle checks are chain-specific; an unavailable or inconsistent source fails closed.',
      ],
    };
  } else if (request.scenario === 'hyperliquid_perps') {
    const input = request.input;
    const decision =
      input.protocolId === 'hyperliquid-perps-mainnet'
        ? await assessHyperliquidPerpGuard(
            input as Parameters<typeof assessHyperliquidPerpGuard>[0]
          )
        : input.protocolId === SYNTHETIX_PERPS_V3_BASE_PROTOCOL_ID
          ? await assessBasePerpGuard(input as Parameters<typeof assessBasePerpGuard>[0], {
              fetchLiquidityEvidence: fetchBasePerpLiquidityEvidence,
            })
          : input.protocolId === BNB_PERP_GUARD_ASTER_PROTOCOL_ID
            ? await assessBnbPerpGuard(input as Parameters<typeof assessBnbPerpGuard>[0])
            : input.protocolId === MONAD_PERP_GUARD_PERPL_PROTOCOL_ID
              ? await assessMonadPerpGuard(input as Parameters<typeof assessMonadPerpGuard>[0])
              : await assessSolanaPerpGuard(input as Parameters<typeof assessSolanaPerpGuard>[0]);
    assessment = {
      ...decision,
      schema: 'insight.telegram-perps-readonly-assessment.v2',
      scope: { ...decision.scope, protocolId: input.protocolId },
      limitations: [
        'This reads venue and oracle evidence, but not your wallet or open positions. Size and margin are your estimates; it does not predict the venue liquidation engine.',
        'Telegram prepares no order or authorization. Exact order binding and execution must use the venue Guard and remain under your wallet control.',
      ],
    };
  } else {
    const profile = request.input.profileId;
    const forward = request.input.direction === 'token0-to-token1';
    const route = dexRoute(profile, forward);
    if (request.input.recipient) {
      const maxSlippageBps = request.input.maxSlippageBps ?? 50;
      const guardProfile =
        profile === 'base-pancakeswap-v3-usdc-usdt'
          ? 'base-pancakeswap-v3-usdc-usdt-100'
          : profile === 'bnb-pancakeswap-v3-usdt-usdc'
            ? 'bnb-pancakeswap-v3-usdt-usdc-100'
            : profile === 'bnb-pancakeswap-v3-usdt-wbnb'
              ? 'bnb-pancakeswap-v3-usdt-wbnb-100'
              : profile;
      const [sourcePrice, destinationPrice] = await Promise.all([
        preTradeSafetyCheck({
          asset: route.asset,
          chainId: route.chainId,
          action: 'swap',
          tradeAmountUsd: 1,
        }),
        preTradeSafetyCheck({
          asset: route.destinationAsset,
          chainId: route.chainId,
          action: 'swap',
          tradeAmountUsd: 1,
        }),
      ]);
      const guard = await prepareBaseAgentSwapGuard({
        profileId: guardProfile as (typeof BASE_AGENT_SWAP_GUARD_PROFILE_IDS)[number],
        direction: request.input.direction,
        amountIn: request.input.amountIn,
        recipient: request.input.recipient,
        deadlineUnixSeconds: Math.floor(Date.now() / 1000) + 120,
        sourceDecisionPriceUsd: sourcePrice.consensusPrice,
        destinationDecisionPriceUsd: destinationPrice.consensusPrice,
        policy: {
          maxSlippageBps,
          maxPriceImpactBps: 100,
          maxTwapDeviationBps: 100,
          maxReferenceDeviationBps: 100,
          maxQuoteAgeSeconds: 30,
        },
      });
      const decision = await createBaseAgentSwapGuardDecision(guard);
      assessment = {
        ...decision.guard,
        schema: 'insight.telegram-dex-exact-guard-assessment.v1',
        decision,
        scope: { ...decision.guard.scope, transactionAuthority: 'none' },
        limitations: [
          'This is an exact unsigned swap preparation. Review the token, recipient, approval and calldata in your wallet; Telegram does not sign or broadcast it.',
          'The assessment expires with its quote. Refresh it immediately before any wallet signature.',
        ],
      };
    } else {
      const evidence =
        route.venue === 'aerodrome-slipstream'
          ? await getReviewedAerodromeSlipstreamPreTradeEvidence(
              {
                chainId: route.chainId,
                profileId: profile as (typeof REVIEWED_AERODROME_SLIPSTREAM_PROFILE_IDS)[number],
                asset: route.asset,
                destinationAsset: route.destinationAsset,
                amountIn: request.input.amountIn,
              },
              { signal: AbortSignal.timeout(15_000) }
            )
          : await getReviewedUniswapV3PreTradeEvidence(
              {
                chainId: route.chainId,
                asset: route.asset,
                destinationAsset: route.destinationAsset,
                amountIn: request.input.amountIn,
                ...(profile === 'base-uniswap-v3-weth-usdc-500'
                  ? { profileId: 'base-uniswap-v3-weth-usdc-500' as const }
                  : {}),
              },
              { signal: AbortSignal.timeout(15_000) }
            );
      if (
        evidence.sourceFreshnessSeconds > 60 ||
        !Number.isFinite(evidence.twapDeviationBpsFromSpot)
      ) {
        throw new Error('SCENARIO_SOURCE_UNAVAILABLE');
      }
      assessment = {
        schema: 'insight.telegram-dex-readonly-assessment.v1',
        verdict: 'CAUTION',
        evaluatedAt: evidence.observedAt,
        scope: {
          chainId: route.chainId,
          venue: evidence.venue,
          transactionAuthority: 'none',
          valuation: 'on_chain_quote_only',
        },
        market: {
          profileId: evidence.profile,
          market: evidence.market,
          direction: evidence.direction,
        },
        quote: {
          amountIn: request.input.amountIn,
          estimatedAmountOut: evidence.quote.amountOut,
          sourceFreshnessSeconds: evidence.sourceFreshnessSeconds,
          block: evidence.block,
        },
        priceIntegrity: {
          spotToken1PerToken0: evidence.spotToken1PerToken0,
          twapToken1PerToken0: evidence.twapToken1PerToken0,
          deviationBps: evidence.twapDeviationBpsFromSpot,
        },
        reasons: [
          'Quote and TWAP are shown for user review; no transaction-specific slippage or impact policy is applied in this Telegram read-only check.',
        ],
        next: { execution: 'not_performed' },
      };
    }
  }

  const verdict = assessment.verdict;
  if (verdict !== 'ALLOW' && verdict !== 'CAUTION' && verdict !== 'BLOCK')
    throw new Error('SCENARIO_ASSESSMENT_INVALID');
  const account = await getAttesterAccount();
  if (!account) throw new Error('SCENARIO_ATTESTER_UNAVAILABLE');
  const issuedAt = Math.floor(Date.now() / 1000);
  const registry = buildKeyRegistryConfig(account.address);
  if (!trustedAttesterEntry(account.address, issuedAt, registry))
    throw new Error('SCENARIO_ATTESTER_UNTRUSTED');
  const assessmentHash = keccak256(toBytes(canonical({ scenario: request.scenario, assessment })));
  const message = {
    assessmentHash,
    scenario: request.scenario,
    verdict: verdict === 'ALLOW' ? 0 : verdict === 'CAUTION' ? 1 : 2,
    issuedAt: BigInt(issuedAt),
    validUntil: BigInt(issuedAt + ATTESTATION_VALID_FOR_SECONDS),
    schemaVersion: 1n,
  };
  const typedData = {
    domain: DOMAIN,
    types: TYPES,
    primaryType: 'TelegramScenarioAssessment' as const,
    message,
  };
  const signature = await account.signTypedData(typedData);
  return {
    schema: 'insight.telegram-scenario-assessment.v1',
    scenario: request.scenario,
    assessment,
    attestation: {
      type: 'TelegramScenarioAssessment',
      schemaVersion: 1,
      uid: hashTypedData(typedData),
      attester: account.address,
      signedAt: new Date(issuedAt * 1000).toISOString(),
      validForSeconds: ATTESTATION_VALID_FOR_SECONDS,
      signature,
      data: {
        assessmentHash,
        scenario: request.scenario,
        verdict: message.verdict,
        issuedAt,
        validUntil: issuedAt + ATTESTATION_VALID_FOR_SECONDS,
        schemaVersion: 1,
      },
      eip712: { domain: DOMAIN, types: TYPES, primaryType: 'TelegramScenarioAssessment' },
    },
  };
}
