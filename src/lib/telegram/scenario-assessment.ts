import { hashTypedData, keccak256, toBytes } from 'viem';
import { z } from 'zod';

import { getAttesterAccount } from '@/lib/attestations/attesterAccount';
import { buildKeyRegistryConfig, trustedAttesterEntry } from '@/lib/attestations/keyRegistryConfig';
import { REVIEWED_AERODROME_SLIPSTREAM_PROFILE_IDS } from '@/lib/dex/aerodromeSlipstream';
import { getReviewedAerodromeSlipstreamPreTradeEvidence } from '@/lib/dex/preTradeAerodromeSlipstream';
import { getReviewedUniswapV3PreTradeEvidence } from '@/lib/dex/preTradeUniswapV3';
import { canonicalAaveRiskSymbol } from '@/lib/lending/baseLendingAction';
import { assessHyperliquidPerpGuard } from '@/lib/perps/hyperliquidPerpGuard';
import { fetchProtocolRiskParamsForId } from '@/lib/protocols/services/protocolRiskParamsService';

const BASE_LENDING_PROTOCOLS = ['aave-v3-base', 'compound-v3-base'] as const;

const lending = z
  .object({
    protocolId: z.enum(BASE_LENDING_PROTOCOLS),
    action: z.enum(['supply', 'borrow']),
    collateralSymbol: z.string().regex(/^[A-Za-z][A-Za-z0-9.-]{0,11}$/),
    loanSymbol: z.string().regex(/^[A-Za-z][A-Za-z0-9.-]{0,11}$/),
    collateralValueUsd: z.number().finite().positive().max(1_000_000_000_000),
    debtValueUsd: z.number().finite().min(0).max(1_000_000_000_000),
  })
  .strict();
const perps = z
  .object({
    protocolId: z.literal('hyperliquid-perps-mainnet'),
    action: z.enum(['open_long', 'open_short']),
    assetSymbol: z.enum(['BTC', 'ETH']),
    marginAssetSymbol: z.literal('USDC'),
    sizeUsd: z.number().finite().positive().max(1_000_000_000_000),
    marginValueUsd: z.number().finite().positive().max(1_000_000_000_000),
  })
  .strict();
const dex = z
  .object({
    profileId: z.enum([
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
  })
  .strict();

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
    const riskParams = await fetchProtocolRiskParamsForId(input.protocolId);
    if (riskParams.source !== 'on-chain') throw new Error('SCENARIO_SOURCE_UNAVAILABLE');
    const collateral = riskParams.params.find(
      (asset) =>
        canonicalAaveRiskSymbol(asset.symbol) === canonicalAaveRiskSymbol(input.collateralSymbol)
    );
    const loan = riskParams.params.find(
      (asset) => canonicalAaveRiskSymbol(asset.symbol) === canonicalAaveRiskSymbol(input.loanSymbol)
    );
    if (!collateral || !loan || !(collateral.maxLtv > 0 && collateral.liquidationThreshold > 0))
      throw new Error('SCENARIO_MARKET_UNSUPPORTED');
    const ltv = input.debtValueUsd / input.collateralValueUsd;
    const liquidationLtv = 1 / collateral.liquidationThreshold;
    let verdict: 'ALLOW' | 'CAUTION' | 'BLOCK' = 'ALLOW';
    const reasons: string[] = [];
    if (ltv >= liquidationLtv) {
      verdict = 'BLOCK';
      reasons.push(
        'Caller-declared debt is at or above the current protocol liquidation threshold.'
      );
    } else if (ltv >= collateral.maxLtv * 0.9) {
      verdict = 'CAUTION';
      reasons.push('Caller-declared debt uses at least 90% of the protocol maximum LTV.');
    } else {
      reasons.push('Caller-declared LTV is below the reviewed protocol guard band.');
    }
    assessment = {
      schema: 'insight.telegram-base-lending-readonly-assessment.v1',
      verdict,
      evaluatedAt: new Date().toISOString(),
      scope: {
        chainId: 8453,
        protocolId: input.protocolId,
        transactionAuthority: 'none',
        valuation: 'caller_declared_post_action_usd',
        priceIntegrity: 'not_assessed',
        positionSource: 'caller_declared_what_if',
      },
      market: {
        collateralSymbol: input.collateralSymbol,
        loanSymbol: input.loanSymbol,
        maxLtv: collateral.maxLtv,
        liquidationLtv,
        parameterSource: 'live_on_chain_protocol_risk_parameters',
      },
      projected: {
        collateralValueUsd: input.collateralValueUsd,
        debtValueUsd: input.debtValueUsd,
        ltv,
        liquidationBufferPct: Math.max(0, (1 - ltv / liquidationLtv) * 100),
        conservativeMaxDebtUsd: input.collateralValueUsd * collateral.maxLtv * 0.9,
      },
      reasons,
      limitations: [
        'No wallet or live position was read; USD values are user-declared. Token price integrity and depeg risk were not assessed.',
      ],
      next: { execution: 'not_performed' },
    };
  } else if (request.scenario === 'hyperliquid_perps') {
    const input = request.input;
    const decision = await assessHyperliquidPerpGuard({
      protocolId: input.protocolId,
      action: input.action,
      assetSymbol: input.assetSymbol,
      marginAssetSymbol: input.marginAssetSymbol,
      sizeUsd: input.sizeUsd,
      marginValueUsd: input.marginValueUsd,
    });
    assessment = {
      ...decision,
      schema: 'insight.telegram-hyperliquid-perps-readonly-assessment.v1',
      limitations: [
        'This is a market and caller-declared leverage assessment. It does not read an account position or predict the venue liquidation engine.',
      ],
    };
  } else {
    const profile = request.input.profileId;
    const forward = request.input.direction === 'token0-to-token1';
    const route = dexRoute(profile, forward);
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
