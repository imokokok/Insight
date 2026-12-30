import { decodeFunctionResult, encodeFunctionData, keccak256, parseAbi, toBytes } from 'viem';
import { z } from 'zod';

import { getConsensusPrice } from '@/lib/api/services/consensusPriceService';
import {
  reviewedAerodromeSlipstreamProfile,
  type ReviewedAerodromeSlipstreamProfileId,
} from '@/lib/dex/aerodromeSlipstream';
import {
  baseAgentSwapGuardDecisionHash,
  prepareBaseAgentSwapGuard,
  type BaseAgentSwapGuardProfileId,
  type BaseAgentSwapGuardResult,
} from '@/lib/dex/baseAgentSwapGuard';
import { createBaseAgentSwapGuardDecision } from '@/lib/dex/baseAgentSwapGuardAttestation';
import {
  reviewedPancakeSwapV3Profile,
  type ReviewedPancakeSwapV3ProfileId,
} from '@/lib/dex/pancakeSwapV3';
import {
  getReviewedAerodromeSlipstreamPreTradeEvidence,
  type ReviewedAerodromeSlipstreamPreTradeEvidence,
} from '@/lib/dex/preTradeAerodromeSlipstream';
import {
  getReviewedUniswapV3PreTradeEvidence,
  type ReviewedExplicitUniswapV3ProfileId,
  type ReviewedUniswapV3PreTradeEvidence,
} from '@/lib/dex/preTradeUniswapV3';
import { reviewedV3RateDeviationBps } from '@/lib/dex/preTradeV3Shared';
import { SOLANA_USDC, SOLANA_WRAPPED_SOL } from '@/lib/dex/solanaJupiterRoute';
import { quoteSolanaJupiterSwap } from '@/lib/dex/solanaJupiterSwap';
import { assessSolanaJupiterSwapGuard } from '@/lib/dex/solanaJupiterSwapGuard';
import {
  reviewedUniswapV3PublicProfile,
  UniswapV3MarketRpcClient,
} from '@/lib/dex/uniswapV3Market';
import {
  TELEGRAM_DEX_PROFILES,
  TELEGRAM_DEX_PROFILE_IDS,
  type TelegramDexProfile,
  type TelegramDexProfileId,
} from '@/lib/telegram/scenario-profiles';
import {
  TelegramPreTradeCallerPolicySchema,
  type TelegramPreTradeCallerPolicy,
} from '@/lib/telegram/telegramPreTradeSchema';

const DECIMAL_AMOUNT = /^(?:0\.(?:0*[1-9][0-9]*)|[1-9][0-9]*(?:\.[0-9]+)?)$/;
const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/;

/**
 * Newly admitted routes carry an independent oracle-consensus benchmark in
 * addition to the pool's own TWAP. Symbols follow the pool's token0/token1
 * order; wrapped BTC uses the BTC reference while identity stays pinned to
 * the exact cbBTC/BTCB contract.
 *
 * A symbol without oracle-consensus quorum (no USDG feed is active in the
 * production registry) may use a reviewed on-chain oracle leg instead: the
 * Chainlink USDG/USD aggregator on Robinhood Chain, read at a pinned block
 * with exact description/decimals pins, heartbeat-aware freshness and hard
 * stablecoin price bounds. The HYPE perp benchmark set the precedent for a
 * single independent reference; this leg follows the same fail-closed rules.
 */
interface ReviewedOnChainOracleLeg {
  /** The symbol leg served by the reviewed on-chain feed. */
  symbol: string;
  rpcChainId: number;
  aggregator: `0x${string}`;
  decimals: number;
  description: string;
  maxAgeSeconds: number;
  minPriceUsd: number;
  maxPriceUsd: number;
}

interface ReviewedBenchmarkProfileConfig {
  chain: string;
  symbols: readonly [string, string];
  reference: string;
  onChainOracle?: ReviewedOnChainOracleLeg;
}

const REVIEWED_BENCHMARK_PROFILES: Partial<
  Record<TelegramDexProfileId, ReviewedBenchmarkProfileConfig>
> = {
  // Reuse the registry-backed USD consensus used by the other reviewed routes.
  // Wrapped assets use their underlying as an indicative reference. This does
  // not independently establish the wrapped token's redemption value.
  'base-aerodrome-slipstream-weth-usdc-cl100': {
    chain: 'base',
    symbols: ['ETH', 'USDC'],
    reference: 'oracle-consensus:ETH/USD,USDC/USD;WETH-underlying-reference',
  },
  'base-aerodrome-slipstream-usdc-usdt-cl1': {
    chain: 'base',
    symbols: ['USDC', 'USDT'],
    reference: 'oracle-consensus:USDC/USD,USDT/USD',
  },
  'base-weth-usdc': {
    chain: 'base',
    symbols: ['ETH', 'USDC'],
    reference: 'oracle-consensus:ETH/USD,USDC/USD;WETH-underlying-reference',
  },
  'base-uniswap-v3-weth-usdc-500': {
    chain: 'base',
    symbols: ['ETH', 'USDC'],
    reference: 'oracle-consensus:ETH/USD,USDC/USD;WETH-underlying-reference',
  },
  'base-pancakeswap-v3-usdc-usdt': {
    chain: 'base',
    symbols: ['USDC', 'USDT'],
    reference: 'oracle-consensus:USDC/USD,USDT/USD',
  },
  'bnb-pancakeswap-v3-usdt-usdc': {
    chain: 'bnb-chain',
    symbols: ['USDT', 'USDC'],
    reference: 'oracle-consensus:USDT/USD,USDC/USD',
  },
  'bnb-pancakeswap-v3-usdt-wbnb': {
    chain: 'bnb-chain',
    symbols: ['USDT', 'BNB'],
    reference: 'oracle-consensus:USDT/USD,BNB/USD;WBNB-underlying-reference',
  },
  'hyperevm-hyperswap-v3-whype-usdc-500': {
    chain: 'hyperevm',
    symbols: ['HYPE', 'USDC'],
    reference: 'oracle-consensus:HYPE/USD,USDC/USD;WHYPE-underlying-reference',
  },
  'ethereum-uniswap-v3-usdc-weth-3000': {
    chain: 'ethereum',
    symbols: ['USDC', 'ETH'],
    reference: 'oracle-consensus:USDC/USD,ETH/USD',
  },
  'ethereum-uniswap-v3-usdc-usdt-100': {
    chain: 'ethereum',
    symbols: ['USDC', 'USDT'],
    reference: 'oracle-consensus:USDC/USD,USDT/USD',
  },
  'arbitrum-uniswap-v3-weth-usdc-500': {
    chain: 'arbitrum',
    symbols: ['ETH', 'USDC'],
    reference: 'oracle-consensus:ETH/USD,USDC/USD',
  },
  'base-uniswap-v3-usdc-cbbtc-500': {
    chain: 'base',
    symbols: ['USDC', 'BTC'],
    reference: 'oracle-consensus:USDC/USD,BTC/USD',
  },
  'bnb-pancakeswap-v3-usdt-btcb-500': {
    chain: 'bnb-chain',
    symbols: ['USDT', 'BTC'],
    reference: 'oracle-consensus:USDT/USD,BTC/USD',
  },
  'robinhood-uniswap-v3-weth-usdg-100': {
    chain: 'ethereum',
    symbols: ['ETH', 'USDG'],
    reference: 'oracle-consensus:ETH/USD;chainlink-4663:USDG/USD',
    onChainOracle: {
      symbol: 'USDG',
      rpcChainId: 4663,
      aggregator: '0x61B7e5650328764B076A108EFF5fa7282a1B9aD2',
      decimals: 8,
      description: 'USDG / USD',
      maxAgeSeconds: 86_400,
      minPriceUsd: 0.95,
      maxPriceUsd: 1.05,
    },
  },
};

const EXPLICIT_PRETRADE_PROFILE_IDS = new Set<TelegramDexProfileId>([
  'base-uniswap-v3-weth-usdc-500',
  'hyperevm-hyperswap-v3-whype-usdc-500',
  'ethereum-uniswap-v3-usdc-weth-3000',
  'ethereum-uniswap-v3-usdc-usdt-100',
  'arbitrum-uniswap-v3-weth-usdc-500',
  'base-uniswap-v3-usdc-cbbtc-500',
  'bnb-pancakeswap-v3-usdt-btcb-500',
  'robinhood-uniswap-v3-weth-usdg-100',
]);

export const TelegramDexAssessmentInputSchema = z
  .object({
    profileId: z.enum([...TELEGRAM_DEX_PROFILE_IDS]),
    direction: z.enum(['token0-to-token1', 'token1-to-token0']),
    amountIn: z.string().regex(DECIMAL_AMOUNT).max(32),
    maxSlippageBps: z.number().int().min(0).max(1_000).optional(),
    deadlineUnixSeconds: z.number().int().positive(),
    executionMode: z.enum(['quote_only', 'guarded']).optional(),
    recipient: z.string().regex(EVM_ADDRESS).optional(),
    sourceDecisionPriceUsd: z.number().finite().positive().max(1_000_000_000).optional(),
    destinationDecisionPriceUsd: z.number().finite().positive().max(1_000_000_000).optional(),
  })
  .strict()
  .superRefine((input, context) => {
    const now = Math.floor(Date.now() / 1_000);
    const profile = TELEGRAM_DEX_PROFILES[input.profileId];
    const slippageRequired = input.executionMode === 'guarded' || profile.venue === 'jupiter';
    if (slippageRequired && input.maxSlippageBps === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['maxSlippageBps'],
        message: 'This route and mode require an explicit slippage limit',
      });
    } else if (!slippageRequired && input.maxSlippageBps !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['maxSlippageBps'],
        message: 'Quote-only single-pool assessment does not apply slippage limits',
      });
    }
    if (
      profile.venue === 'jupiter' &&
      input.maxSlippageBps !== undefined &&
      input.maxSlippageBps < 1
    ) {
      context.addIssue({
        code: 'custom',
        path: ['maxSlippageBps'],
        message: 'Solana Jupiter quotes require at least 1 basis point of slippage',
      });
    }
    if (input.deadlineUnixSeconds <= now || input.deadlineUnixSeconds > now + 30 * 60) {
      context.addIssue({
        code: 'custom',
        path: ['deadlineUnixSeconds'],
        message: 'Deadline must be within the next 30 minutes',
      });
    }
    if (input.executionMode === 'guarded') {
      if (!profile.guardProfileId) {
        context.addIssue({
          code: 'custom',
          path: ['executionMode'],
          message: 'This reviewed route has no exact-call Guard profile',
        });
      }
      if (!input.recipient) {
        context.addIssue({
          code: 'custom',
          path: ['recipient'],
          message: 'A recipient address is required for guarded calls',
        });
      }
      if (input.sourceDecisionPriceUsd === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['sourceDecisionPriceUsd'],
          message: 'A caller-declared source asset price is required for guarded calls',
        });
      }
      if (input.destinationDecisionPriceUsd === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['destinationDecisionPriceUsd'],
          message: 'A caller-declared destination asset price is required for guarded calls',
        });
      }
    } else if (
      input.recipient !== undefined ||
      input.sourceDecisionPriceUsd !== undefined ||
      input.destinationDecisionPriceUsd !== undefined
    ) {
      context.addIssue({
        code: 'custom',
        path: ['executionMode'],
        message: 'Recipient and decision prices are only accepted in guarded mode',
      });
    }
  });

export type TelegramDexAssessmentInput = z.infer<typeof TelegramDexAssessmentInputSchema>;
type TelegramDexCallerPolicy = Extract<TelegramPreTradeCallerPolicy, { scenario: 'dex_swap' }>;
type TelegramDexGuardPolicy = {
  maxPriceImpactBps: number;
  maxTwapDeviationBps: number;
  maxReferenceDeviationBps: number;
  maxQuoteAgeSeconds: number;
  maxRouteSteps: number;
};

const DEFAULT_POLICY: TelegramDexGuardPolicy = {
  maxPriceImpactBps: 100,
  maxTwapDeviationBps: 200,
  maxReferenceDeviationBps: 150,
  maxQuoteAgeSeconds: 60,
  maxRouteSteps: 3,
} as const;

function requireGuardProfileId(
  profileId: TelegramDexProfileId,
  input: TelegramDexAssessmentInput
): {
  profileId: BaseAgentSwapGuardProfileId;
  recipient: string;
  sourceDecisionPriceUsd: number;
  destinationDecisionPriceUsd: number;
} {
  const guardProfileId = TELEGRAM_DEX_PROFILES[profileId].guardProfileId;
  if (
    !guardProfileId ||
    !input.recipient ||
    input.sourceDecisionPriceUsd === undefined ||
    input.destinationDecisionPriceUsd === undefined
  )
    throw new Error('SCENARIO_INPUT_MISMATCH');
  return {
    profileId: guardProfileId,
    recipient: input.recipient,
    sourceDecisionPriceUsd: input.sourceDecisionPriceUsd,
    destinationDecisionPriceUsd: input.destinationDecisionPriceUsd,
  };
}

function maxFinite(values: readonly (number | null | undefined)[]): number | null {
  const finite = values.filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value)
  );
  return finite.length ? Math.max(...finite) : null;
}

function absoluteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.abs(value) : null;
}

function nonNegativeOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : null;
}

function bindGuardToSourceBlockTime(
  guard: BaseAgentSwapGuardResult,
  input: TelegramDexAssessmentInput,
  nowUnixSeconds: number
): BaseAgentSwapGuardResult {
  if (!guard.market) return guard;

  const timestamp = guard.market.block.timestamp;
  const timestampMs = typeof timestamp === 'string' ? Date.parse(timestamp) : Number.NaN;
  const timestampSeconds = Number.isFinite(timestampMs) ? Math.floor(timestampMs / 1_000) : null;
  const sourceAgeSeconds = Number.isFinite(timestampMs)
    ? Math.max(0, (nowUnixSeconds * 1_000 - timestampMs) / 1_000)
    : null;
  const invalidSourceTime =
    timestampSeconds === null ||
    sourceAgeSeconds === null ||
    !Number.isFinite(guard.market.sourceFreshnessSeconds) ||
    guard.market.sourceFreshnessSeconds < 0 ||
    guard.market.sourceFreshnessSeconds > guard.policy.maxQuoteAgeSeconds ||
    (Number.isFinite(timestampMs) && (timestampMs - nowUnixSeconds * 1_000) / 1_000 > 5) ||
    (sourceAgeSeconds !== null && sourceAgeSeconds > guard.policy.maxQuoteAgeSeconds);
  const validUntil =
    timestampSeconds === null
      ? null
      : Math.min(input.deadlineUnixSeconds, timestampSeconds + guard.policy.maxQuoteAgeSeconds);
  const expired = validUntil === null || validUntil <= nowUnixSeconds;
  const block = invalidSourceTime || expired;
  const verdict = block ? 'BLOCK' : guard.verdict;
  const reasonCodes = block
    ? [...new Set([...guard.reasonCodes, 'QUOTE_EXPIRED_OR_TIMESTAMP_INVALID'])]
    : guard.reasonCodes;
  const normalized: BaseAgentSwapGuardResult = {
    ...guard,
    verdict,
    reasonCodes,
    validUntil: block ? null : validUntil,
    market: {
      ...guard.market,
      observedAt: Number.isFinite(timestampMs) ? new Date(timestampMs).toISOString() : timestamp,
      quoteAgeSeconds: sourceAgeSeconds,
      sourceFreshnessSeconds: sourceAgeSeconds ?? guard.market.sourceFreshnessSeconds,
    },
    transactionsToSign: block ? null : guard.transactionsToSign,
    next: block
      ? {
          humanConfirmationRequired: true,
          action: 'do_not_sign',
          priorSeal: 'No authorization may be created from a BLOCK result.',
        }
      : guard.next,
  };
  const { decisionHash: _decisionHash, ...unsigned } = normalized;
  return { ...normalized, decisionHash: baseAgentSwapGuardDecisionHash(unsigned) };
}

function guardOutputDecimals(
  venue: TelegramDexProfile['venue'],
  profileId: BaseAgentSwapGuardProfileId,
  direction: TelegramDexAssessmentInput['direction']
): number {
  const profile =
    venue === 'aerodrome-slipstream'
      ? reviewedAerodromeSlipstreamProfile(profileId as ReviewedAerodromeSlipstreamProfileId)
      : reviewedPancakeSwapV3Profile(profileId as ReviewedPancakeSwapV3ProfileId);
  return direction === 'token0-to-token1' ? profile.token1.decimals : profile.token0.decimals;
}

function isDexPolicy(
  value: TelegramPreTradeCallerPolicy | undefined
): value is TelegramDexCallerPolicy {
  return value?.scenario === 'dex_swap';
}

function buildPolicyMetrics(args: {
  slippageBps: number | null;
  priceImpactBps: number | null;
  twapDeviationBps: number | null;
  referenceDeviationBps: number | null;
  quoteAgeSeconds: number | null;
  routeSteps: number | null;
  enforced: {
    slippageBps: boolean;
    priceImpactBps: boolean;
    twapDeviationBps: boolean;
    referenceDeviationBps: boolean;
    quoteAgeSeconds: boolean;
    routeSteps: boolean;
  };
}) {
  return { ...args };
}

interface ReviewedBenchmark {
  chain: string;
  symbols: readonly [string, string];
  reference: string;
  pricesUsd: readonly [number, number];
  observedAt: string;
  providerCount: number;
  /** Identity of any reviewed on-chain oracle leg, for evidence binding. */
  onChainOracleLeg?: {
    provider: string;
    marketId: string;
    assetId: string;
    contractAddress: `0x${string}`;
    observedAt: string;
  };
}

const ORACLE_FEED_ABI = parseAbi([
  'function decimals() view returns (uint8)',
  'function description() view returns (string)',
  'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
]);

/**
 * Read one reviewed on-chain oracle leg. Identity (description/decimals),
 * freshness and hard price bounds all fail closed; a stale or out-of-bounds
 * answer never becomes benchmark evidence.
 */
async function loadOnChainOracleLeg(
  config: ReviewedOnChainOracleLeg,
  signal: AbortSignal
): Promise<{ priceUsd: number; observedAt: string }> {
  const profile = reviewedUniswapV3PublicProfile('robinhood-uniswap-v3-weth-usdg-100');
  const rpc = new UniswapV3MarketRpcClient(config.rpcChainId, profile.rpcEndpoints);
  const blockNumber = await rpc.getBlockNumber(signal);
  const [decimalsData, descriptionData, roundData] = await Promise.all([
    rpc.call(
      config.aggregator,
      encodeFunctionData({ abi: ORACLE_FEED_ABI, functionName: 'decimals' }),
      blockNumber,
      signal
    ),
    rpc.call(
      config.aggregator,
      encodeFunctionData({ abi: ORACLE_FEED_ABI, functionName: 'description' }),
      blockNumber,
      signal
    ),
    rpc.call(
      config.aggregator,
      encodeFunctionData({ abi: ORACLE_FEED_ABI, functionName: 'latestRoundData' }),
      blockNumber,
      signal
    ),
  ]);
  const decimals = decodeFunctionResult({
    abi: ORACLE_FEED_ABI,
    functionName: 'decimals',
    data: decimalsData,
  });
  const description = decodeFunctionResult({
    abi: ORACLE_FEED_ABI,
    functionName: 'description',
    data: descriptionData,
  });
  const round = decodeFunctionResult({
    abi: ORACLE_FEED_ABI,
    functionName: 'latestRoundData',
    data: roundData,
  });
  const answer = round[1];
  const updatedAt = round[3];
  if (
    typeof decimals !== 'number' ||
    decimals !== config.decimals ||
    typeof description !== 'string' ||
    description !== config.description ||
    typeof answer !== 'bigint' ||
    answer <= 0n ||
    typeof updatedAt !== 'bigint'
  ) {
    throw scenarioUnavailableError(['ORACLE_LEG_IDENTITY_INVALID']);
  }
  const priceUsd = Number(answer) / 10 ** decimals;
  const observedAtMs = Number(updatedAt) * 1_000;
  const ageSeconds = (Date.now() - observedAtMs) / 1_000;
  if (
    !Number.isFinite(priceUsd) ||
    priceUsd < config.minPriceUsd ||
    priceUsd > config.maxPriceUsd ||
    !Number.isFinite(observedAtMs) ||
    ageSeconds < -60 ||
    ageSeconds > config.maxAgeSeconds
  ) {
    throw scenarioUnavailableError(['ORACLE_LEG_PRICE_OR_AGE_INVALID']);
  }
  return { priceUsd, observedAt: new Date(observedAtMs).toISOString() };
}

/**
 * Probe entry point: read the reviewed Robinhood Chain USDG/USD benchmark leg
 * exactly as the reviewed benchmark loader does. Identity, freshness, and
 * price bounds all fail closed. Returns only identity/timing data.
 */
export async function readRobinhoodUsdgBenchmarkLegForProbe(
  options: {
    signal?: AbortSignal;
  } = {}
): Promise<{ priceUsd: number; observedAt: string }> {
  const config = REVIEWED_BENCHMARK_PROFILES['robinhood-uniswap-v3-weth-usdg-100']?.onChainOracle;
  if (!config) throw new Error('SCENARIO_SOURCE_UNAVAILABLE');
  return loadOnChainOracleLeg(config, options.signal ?? AbortSignal.timeout(15_000));
}

async function loadReviewedBenchmark(
  profileId: TelegramDexProfileId,
  signal: AbortSignal
): Promise<ReviewedBenchmark | null> {
  const config = REVIEWED_BENCHMARK_PROFILES[profileId];
  if (!config) return null;
  const onChainLeg = config.onChainOracle;
  const consensusSymbols = onChainLeg
    ? config.symbols.filter((symbol) => symbol !== onChainLeg.symbol)
    : config.symbols;
  const onChainOrder = onChainLeg ? config.symbols.indexOf(onChainLeg.symbol) : -1;
  const consensusResults = await Promise.all(
    consensusSymbols.map((symbol) =>
      getConsensusPrice(symbol, config.chain, undefined, undefined, { signal })
    )
  );
  for (const response of consensusResults) {
    const freshProviders = response.providers.filter(
      (provider) =>
        provider.status === 'success' &&
        !provider.isStale &&
        provider.countsTowardOracleQuorum &&
        Number.isFinite(provider.price) &&
        provider.price > 0
    );
    if (
      !Number.isFinite(response.consensusPrice) ||
      response.consensusPrice <= 0 ||
      response.participantCount < 2 ||
      freshProviders.length < 2
    ) {
      throw scenarioUnavailableError(['BENCHMARK_CONSENSUS_INSUFFICIENT']);
    }
  }
  const timestamps = consensusResults
    .flatMap((response) => response.providers)
    .map((provider) => provider.timestamp)
    .filter((timestamp) => Number.isFinite(timestamp) && timestamp > 0);
  let onChainResult: { priceUsd: number; observedAt: string } | null = null;
  if (onChainLeg) {
    onChainResult = await loadOnChainOracleLeg(onChainLeg, signal);
    timestamps.push(Date.parse(onChainResult.observedAt));
  }
  if (timestamps.length < 2) throw scenarioUnavailableError(['BENCHMARK_TIMESTAMPS_INSUFFICIENT']);
  // Reassemble the prices in the profile's token0/token1 symbol order.
  const pricesUsd: number[] = [];
  let consensusIndex = 0;
  for (let index = 0; index < config.symbols.length; index += 1) {
    if (onChainOrder === index) pricesUsd.push(onChainResult!.priceUsd);
    else pricesUsd.push(consensusResults[consensusIndex++]!.consensusPrice);
  }
  return {
    chain: config.chain,
    symbols: config.symbols,
    reference: config.reference,
    pricesUsd: [pricesUsd[0]!, pricesUsd[1]!],
    observedAt: new Date(Math.max(...timestamps)).toISOString(),
    providerCount: Math.min(...consensusResults.map((response) => response.participantCount)),
    ...(onChainLeg && onChainResult
      ? {
          onChainOracleLeg: {
            provider: `chainlink-data-feeds:${onChainLeg.rpcChainId}:usdg-usd`,
            marketId: `eip155:${onChainLeg.rpcChainId}/chainlink-feed:${onChainLeg.aggregator}`,
            assetId: `eip155:${onChainLeg.rpcChainId}/chainlink-feed:${onChainLeg.aggregator}`,
            contractAddress: onChainLeg.aggregator,
            observedAt: onChainResult.observedAt,
          },
        }
      : {}),
  };
}

function buildReviewedQuoteSourceEvidence(args: {
  evidence: ReviewedUniswapV3PreTradeEvidence | ReviewedAerodromeSlipstreamPreTradeEvidence;
  benchmark: ReviewedBenchmark;
  deviationBps: number;
}) {
  const { evidence, benchmark, deviationBps } = args;
  const chainId = TELEGRAM_DEX_PROFILES[evidence.profile].chainId;
  // Slipstream evidence carries the pool identity, while its reviewed profile
  // supplies the token addresses checked against that pool by the snapshot.
  const tokenAddresses =
    evidence.venue === 'aerodrome-slipstream'
      ? (() => {
          const profile = reviewedAerodromeSlipstreamProfile(evidence.profile);
          return [profile.token0.address, profile.token1.address];
        })()
      : [evidence.contracts.token0, evidence.contracts.token1];
  const rawPayload = JSON.stringify({
    schema: 'insight.dex-reviewed-quote-evidence.v1',
    profile: evidence.profile,
    venue: evidence.venue,
    market: evidence.market,
    direction: evidence.direction,
    block: evidence.block,
    contracts: evidence.contracts,
    quote: evidence.quote,
    benchmark: {
      chain: benchmark.chain,
      symbols: benchmark.symbols,
      pricesUsd: benchmark.pricesUsd,
      observedAt: benchmark.observedAt,
      deviationBps,
      ...(benchmark.onChainOracleLeg
        ? {
            onChainOracleLeg: {
              provider: benchmark.onChainOracleLeg.provider,
              marketId: benchmark.onChainOracleLeg.marketId,
              contractAddress: benchmark.onChainOracleLeg.contractAddress,
              observedAt: benchmark.onChainOracleLeg.observedAt,
            },
          }
        : {}),
    },
  });
  return [
    {
      kind: 'onchain_quote' as const,
      provider: evidence.venue,
      retrievedAt: evidence.observedAt,
      observedAt: evidence.block.timestamp,
      source: {
        sourceType: 'evm_rpc' as const,
        sourceId: evidence.venue,
        endpoint: null,
        contractAddress: evidence.contracts.pool,
        method: 'QuoterV2.quoteExactInputSingle',
        schemaVersion: 'v1',
        marketId: `eip155:${chainId}/v3-pool:${evidence.contracts.pool}`,
        assetIds: [...tokenAddresses.map((address) => `eip155:${chainId}/erc20:${address}`)],
      },
      rawPayload,
      payloadLocator: null,
      payloadDigest: keccak256(toBytes(rawPayload)),
      maxAgeSeconds: 60,
      verification: {
        method: 'independent_benchmark' as const,
        status: 'passed' as const,
        reference: `${benchmark.reference};participants>=${benchmark.providerCount}`,
        independent: true,
      },
    },
  ];
}

function rawAmountToDecimal(rawAmount: string, decimals: number): string {
  if (!/^\d+$/.test(rawAmount) || !Number.isSafeInteger(decimals) || decimals < 0 || decimals > 18)
    throw new Error('SCENARIO_AMOUNT_INVALID');
  if (decimals === 0) return rawAmount;
  const padded = rawAmount.padStart(decimals + 1, '0');
  const whole = padded.slice(0, -decimals);
  const fraction = padded.slice(-decimals).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

function requireSlippageBps(input: TelegramDexAssessmentInput): number {
  if (input.maxSlippageBps === undefined) throw new Error('SCENARIO_INPUT_MISMATCH');
  return input.maxSlippageBps;
}

/**
 * Keeps the public `SCENARIO_SOURCE_UNAVAILABLE` message while carrying the
 * bounded reason codes for server-side diagnostics (ops probe). Callers that
 * only surface `error.message` see the same code as before.
 */
function scenarioUnavailableError(reasons: readonly string[]): Error {
  const error = new Error('SCENARIO_SOURCE_UNAVAILABLE') as Error & {
    scenarioReasonCodes?: string[];
  };
  error.scenarioReasonCodes = [
    ...new Set(
      reasons
        .map((reason) => /^[A-Z0-9_]+/.exec(reason)?.[0])
        .filter((code): code is string => Boolean(code))
    ),
  ].slice(0, 8);
  return error;
}

function routeFor(
  profileId: Exclude<TelegramDexProfileId, 'solana-jupiter-sol-usdc'>,
  forward: boolean
) {
  const profile = TELEGRAM_DEX_PROFILES[profileId];
  return {
    venue: profile.venue,
    asset: forward ? profile.token0 : profile.token1,
    destinationAsset: forward ? profile.token1 : profile.token0,
    chainId: profile.chainId,
  };
}

async function assessJupiter(args: {
  input: TelegramDexAssessmentInput;
  request: Record<string, unknown>;
  policy: TelegramDexGuardPolicy;
}) {
  const slippageBps = requireSlippageBps(args.input);
  const forward = args.input.direction === 'token0-to-token1';
  const quote = await quoteSolanaJupiterSwap(
    {
      inputMint: forward ? SOLANA_WRAPPED_SOL : SOLANA_USDC,
      outputMint: forward ? SOLANA_USDC : SOLANA_WRAPPED_SOL,
      amount: args.input.amountIn,
      slippageBps,
      maxSlippageBps: slippageBps,
      quoteTtlSeconds: 60,
    },
    { signal: AbortSignal.timeout(15_000) }
  );
  const ageSeconds = (Date.now() - Date.parse(quote.quote.quotedAt)) / 1_000;
  if (!Number.isFinite(ageSeconds) || ageSeconds < -5 || ageSeconds > 60)
    throw scenarioUnavailableError(['QUOTE_STALE_OR_UNVERIFIABLE']);
  const sourceFreshnessSeconds = Math.max(0, ageSeconds);
  const tradeAmountUsd = forward ? quote.quote.amountOut : quote.quote.amountIn;
  if (!Number.isFinite(tradeAmountUsd) || tradeAmountUsd <= 0 || tradeAmountUsd > 1_000_000_000)
    throw new Error('SCENARIO_AMOUNT_INVALID');
  const guard = await assessSolanaJupiterSwapGuard(
    {
      inputMint: quote.quote.inputMint,
      outputMint: quote.quote.outputMint,
      amountInRaw: quote.quote.amountInRaw,
      amountOutRaw: quote.quote.amountOutRaw,
      minimumOutRaw: quote.quote.minimumOutRaw,
      priceImpactPct: quote.quote.priceImpactPct,
      slippageBps,
      quoteContextSlot: quote.quote.contextSlot,
      quotedAt: quote.quote.quotedAt,
      tradeAmountUsd,
      routePlan: quote.quote.route,
      policy: {
        maxSlippageBps: slippageBps,
        maxPriceImpactPct: args.policy.maxPriceImpactBps / 100,
        cautionPriceImpactPct: args.policy.maxPriceImpactBps / 100,
        maxQuoteAgeSeconds: args.policy.maxQuoteAgeSeconds,
        maxRouteSteps: args.policy.maxRouteSteps,
      },
    },
    { timeoutMs: 15_000, allowUnreviewedRoutePools: true }
  );
  if (guard.status === 'unavailable') throw scenarioUnavailableError(guard.reasons);
  const verdict =
    guard.verdict === 'PASS' ? 'ALLOW' : guard.verdict === 'BLOCK' ? 'BLOCK' : 'CAUTION';
  const assessment = {
    schema: 'insight.telegram-dex-readonly-assessment.v1',
    request: args.request,
    verdict,
    evaluatedAt: guard.evaluatedAt,
    scope: {
      network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      venue: 'jupiter',
      transactionAuthority: 'none',
      valuation: 'aggregator_quote_guarded',
    },
    market: {
      profileId: args.input.profileId,
      market: forward ? 'SOL/USDC' : 'USDC/SOL',
      direction: args.input.direction,
    },
    quote: {
      amountIn: quote.quote.amountIn,
      estimatedAmountOut: quote.quote.amountOut,
      minimumAmountOut: rawAmountToDecimal(quote.quote.minimumOutRaw, quote.quote.outputDecimals),
      amountOutRaw: quote.quote.amountOutRaw,
      minimumOutRaw: quote.quote.minimumOutRaw,
      priceImpactPct: quote.quote.priceImpactPct,
      priceImpactBps: Math.max(0, quote.quote.priceImpactPct * 100),
      sourceFreshnessSeconds,
      observedAt: quote.quote.quotedAt,
      contextSlot: quote.quote.contextSlot,
      finalizedSlot: quote.finalizedSlot,
      route: quote.quote.route.slice(0, 12).map((step) => ({
        label: step.label,
        inputMint: step.inputMint,
        outputMint: step.outputMint,
        percent: step.percent,
      })),
    },
    guard: {
      schema: guard.schema,
      status: guard.status,
      verdict: guard.verdict,
      reasons: guard.reasons,
      metrics: guard.metrics,
      route: guard.route,
      oracleChecks: guard.oracleChecks,
      evidence: guard.evidence,
    },
    policyMetrics: buildPolicyMetrics({
      slippageBps: guard.metrics.minimumOutSlippageBps,
      priceImpactBps: Math.max(0, quote.quote.priceImpactPct * 100),
      twapDeviationBps: null,
      referenceDeviationBps: null,
      quoteAgeSeconds: guard.metrics.quoteAgeSeconds,
      routeSteps: guard.metrics.routeSteps,
      enforced: {
        slippageBps: true,
        priceImpactBps: true,
        twapDeviationBps: false,
        referenceDeviationBps: false,
        quoteAgeSeconds: true,
        routeSteps: true,
      },
    }),
    transactionIntent: {
      maxSlippageBps: slippageBps,
      deadlineUnixSeconds: args.input.deadlineUnixSeconds,
      recipientBinding: 'not_collected',
      execution: 'not_performed',
    },
    reasons: guard.reasons,
    limitations: [
      'Jupiter route structure, quote slippage, price impact, quote age, and both oracle legs were checked. Route pools are reported but not individually reviewed on-chain; this quote-only assessment is capped at CAUTION and no wallet transaction was built, authorized, signed, or submitted.',
      'User TWAP and quote-to-reference limits are not evaluated for this aggregator route.',
    ],
    next: guard.next,
  };
  return assessment;
}

async function assessGuardedEvm(args: {
  input: TelegramDexAssessmentInput;
  request: Record<string, unknown>;
  policy: TelegramDexGuardPolicy;
}) {
  const slippageBps = requireSlippageBps(args.input);
  const profileConfig = TELEGRAM_DEX_PROFILES[args.input.profileId];
  const forward = args.input.direction === 'token0-to-token1';
  const route = routeFor(
    args.input.profileId as Exclude<TelegramDexProfileId, 'solana-jupiter-sol-usdc'>,
    forward
  );
  const guardInput = requireGuardProfileId(args.input.profileId, args.input);
  const guardProfileId = guardInput.profileId;
  const guard = await prepareBaseAgentSwapGuard({
    profileId: guardProfileId,
    direction: args.input.direction,
    amountIn: args.input.amountIn,
    recipient: guardInput.recipient,
    deadlineUnixSeconds: args.input.deadlineUnixSeconds,
    sourceDecisionPriceUsd: guardInput.sourceDecisionPriceUsd,
    destinationDecisionPriceUsd: guardInput.destinationDecisionPriceUsd,
    policy: {
      maxSlippageBps: slippageBps,
      maxPriceImpactBps: args.policy.maxPriceImpactBps,
      maxTwapDeviationBps: args.policy.maxTwapDeviationBps,
      maxReferenceDeviationBps: args.policy.maxReferenceDeviationBps,
      maxQuoteAgeSeconds: args.policy.maxQuoteAgeSeconds,
    },
  });
  const sourceBoundGuard = bindGuardToSourceBlockTime(
    guard,
    args.input,
    Math.floor(Date.now() / 1_000)
  );
  if (
    sourceBoundGuard.scope.profileId !== guardProfileId ||
    sourceBoundGuard.scope.chainId !== route.chainId
  )
    throw new Error('SCENARIO_INPUT_MISMATCH');
  const guardDecision = await createBaseAgentSwapGuardDecision(sourceBoundGuard);
  const assessmentGuard = guardDecision.guard;
  const guardAttested = guardDecision.attestation !== null;
  const verdict =
    assessmentGuard.verdict === 'ALLOW' && !guardAttested ? 'CAUTION' : assessmentGuard.verdict;
  const quote = assessmentGuard.market?.exactInput ?? null;
  const outputDecimals = guardOutputDecimals(
    profileConfig.venue,
    guardProfileId,
    args.input.direction
  );
  const referenceDeviationBps = maxFinite([
    assessmentGuard.oracleChecks?.source?.decisionPriceDeviationBps ?? null,
    assessmentGuard.oracleChecks?.destination?.decisionPriceDeviationBps ?? null,
  ]);
  const twapDeviationBps = absoluteOrNull(quote?.twapDeviationBpsFromSpot);
  return {
    schema: 'insight.telegram-dex-readonly-assessment.v1',
    request: args.request,
    verdict,
    evaluatedAt: assessmentGuard.evaluatedAt,
    scope: {
      chainId: route.chainId,
      venue: profileConfig.venue,
      transactionAuthority: 'none',
      valuation: 'reviewed_exact_input_guard',
    },
    market: {
      profileId: args.input.profileId,
      market: guard.market?.market ?? `${route.asset}/${route.destinationAsset}`,
      direction: args.input.direction,
      sourceAsset: route.asset,
      destinationAsset: route.destinationAsset,
    },
    quote: {
      amountIn: args.input.amountIn,
      amountOutRaw: quote?.quotedAmountOutRaw ?? null,
      minimumAmountOutRaw: quote?.amountOutMinimumRaw ?? null,
      estimatedAmountOut: quote
        ? rawAmountToDecimal(quote.quotedAmountOutRaw, outputDecimals)
        : null,
      minimumAmountOut: quote
        ? rawAmountToDecimal(quote.amountOutMinimumRaw, outputDecimals)
        : null,
      priceImpactBps: quote?.priceImpactBps ?? null,
      sourceFreshnessSeconds: assessmentGuard.market?.sourceFreshnessSeconds ?? null,
      quoteAgeSeconds: assessmentGuard.market?.sourceFreshnessSeconds ?? null,
      observedAt: assessmentGuard.market?.block.timestamp ?? null,
      block: assessmentGuard.market?.block ?? null,
      effectiveDestinationPerSource: quote?.effectiveDestinationPerSource ?? null,
    },
    priceIntegrity: {
      twapDeviationBps,
      routeQuotePriceUsd: quote?.routeQuotePriceUsd ?? null,
      destinationConsensusPriceUsd: quote?.destinationConsensusPriceUsd ?? null,
      referenceDeviationBps,
      oracleChecks: guard.oracleChecks,
    },
    policyMetrics: buildPolicyMetrics({
      slippageBps,
      priceImpactBps: quote?.priceImpactBps ?? null,
      twapDeviationBps,
      referenceDeviationBps,
      quoteAgeSeconds: nonNegativeOrNull(assessmentGuard.market?.sourceFreshnessSeconds),
      routeSteps: 1,
      enforced: {
        slippageBps: true,
        priceImpactBps: true,
        twapDeviationBps: true,
        referenceDeviationBps: true,
        quoteAgeSeconds: true,
        routeSteps: true,
      },
    }),
    guardSummary: {
      schema: assessmentGuard.schema,
      verdict: assessmentGuard.verdict,
      reasonCodes: assessmentGuard.reasonCodes,
      evaluatedAt: assessmentGuard.evaluatedAt,
      validUntil: assessmentGuard.validUntil,
      scope: assessmentGuard.scope,
      policy: assessmentGuard.policy,
      market: assessmentGuard.market,
      oracleChecks: assessmentGuard.oracleChecks,
      decisionHash: assessmentGuard.decisionHash,
      callsPrepared: guardAttested && assessmentGuard.transactionsToSign !== null,
      attestationAvailable: guardAttested,
    },
    ...(guardAttested ? { baseAgentSwapGuardDecision: guardDecision } : {}),
    transactionIntent: {
      maxSlippageBps: slippageBps,
      deadlineUnixSeconds: args.input.deadlineUnixSeconds,
      recipientBinding: 'bound',
      execution: guardAttested ? 'unsigned_calls_prepared' : 'calls_withheld',
    },
    reasons: [
      ...assessmentGuard.reasonCodes,
      ...(!guardAttested && assessmentGuard.verdict === 'ALLOW'
        ? ['GUARD_ATTESTATION_UNAVAILABLE_CALLS_WITHHELD']
        : []),
    ],
    limitations: [
      'The reviewed direct-router Guard checked the exact route, input, recipient, caller-declared asset prices, two oracle legs, quote age, slippage, price impact, TWAP, and reference deviation.',
      guardAttested
        ? 'The returned approval and swap calls are unsigned and bound to a signed Guard decision. The bot does not connect to a wallet, authorize, sign, broadcast, or settle them.'
        : 'No exact call bytes are returned because a trusted Guard attestation was unavailable. No transaction was authorized, signed, or submitted.',
    ],
    next: assessmentGuard.next,
  };
}

async function assessQuoteOnlyEvm(args: {
  input: TelegramDexAssessmentInput;
  request: Record<string, unknown>;
}) {
  const forward = args.input.direction === 'token0-to-token1';
  const route = routeFor(
    args.input.profileId as Exclude<TelegramDexProfileId, 'solana-jupiter-sol-usdc'>,
    forward
  );
  const evidence =
    route.venue === 'aerodrome-slipstream'
      ? await getReviewedAerodromeSlipstreamPreTradeEvidence(
          {
            chainId: route.chainId,
            profileId: args.input.profileId as
              | 'base-aerodrome-slipstream-weth-usdc-cl100'
              | 'base-aerodrome-slipstream-usdc-usdt-cl1',
            asset: route.asset,
            destinationAsset: route.destinationAsset,
            amountIn: args.input.amountIn,
          },
          { signal: AbortSignal.timeout(15_000) }
        )
      : await getReviewedUniswapV3PreTradeEvidence(
          {
            chainId: route.chainId,
            asset: route.asset,
            destinationAsset: route.destinationAsset,
            amountIn: args.input.amountIn,
            ...(EXPLICIT_PRETRADE_PROFILE_IDS.has(args.input.profileId)
              ? { profileId: args.input.profileId as ReviewedExplicitUniswapV3ProfileId }
              : {}),
          },
          { signal: AbortSignal.timeout(15_000) }
        );
  if (evidence.profile !== args.input.profileId || evidence.direction !== args.input.direction)
    throw new Error('SCENARIO_INPUT_MISMATCH');
  if (
    !Number.isFinite(evidence.sourceFreshnessSeconds) ||
    evidence.sourceFreshnessSeconds < 0 ||
    evidence.sourceFreshnessSeconds > 60 ||
    !Number.isFinite(evidence.twapDeviationBpsFromSpot)
  )
    throw scenarioUnavailableError(['QUOTE_FRESHNESS_OR_TWAP_INVALID']);
  const blockTimestampMs = Date.parse(evidence.block.timestamp);
  const sourceAgeSeconds = Number.isFinite(blockTimestampMs)
    ? (Date.now() - blockTimestampMs) / 1_000
    : Number.NaN;
  if (
    !Number.isFinite(sourceAgeSeconds) ||
    sourceAgeSeconds < -5 ||
    sourceAgeSeconds > 60 ||
    Math.abs(Math.max(0, sourceAgeSeconds) - evidence.sourceFreshnessSeconds) > 2
  )
    throw scenarioUnavailableError(['BLOCK_TIMESTAMP_FRESHNESS_INVALID']);
  const boundedSourceAgeSeconds = Math.max(0, sourceAgeSeconds);

  // Newly admitted routes must agree with an independent oracle-consensus
  // benchmark at the pinned quote. Missing, stale, thin or conflicting
  // benchmark evidence fails closed — quote-only never becomes an ALLOW.
  const benchmark = await loadReviewedBenchmark(args.input.profileId, AbortSignal.timeout(15_000));
  let benchmarkDeviationBps: number | null = null;
  let sourceEvidence: ReturnType<typeof buildReviewedQuoteSourceEvidence> | undefined;
  if (benchmark) {
    const v3Evidence = evidence as ReviewedUniswapV3PreTradeEvidence;
    const quoteRate = forward
      ? v3Evidence.quote.effectiveToken1PerToken0
      : v3Evidence.quote.effectiveToken0PerToken1;
    const expectedRate = forward
      ? benchmark.pricesUsd[0] / benchmark.pricesUsd[1]
      : benchmark.pricesUsd[1] / benchmark.pricesUsd[0];
    benchmarkDeviationBps = reviewedV3RateDeviationBps(
      quoteRate,
      expectedRate,
      DEFAULT_POLICY.maxReferenceDeviationBps
    );
    sourceEvidence = buildReviewedQuoteSourceEvidence({
      evidence,
      benchmark,
      deviationBps: benchmarkDeviationBps,
    });
  }

  return {
    schema: 'insight.telegram-dex-readonly-assessment.v1',
    request: args.request,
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
      sourceAsset: route.asset,
      destinationAsset: route.destinationAsset,
    },
    quote: {
      amountIn: args.input.amountIn,
      estimatedAmountOut: evidence.quote.amountOut,
      priceImpactBps: evidence.quote.priceImpactBps,
      sourceFreshnessSeconds: boundedSourceAgeSeconds,
      quoteAgeSeconds: boundedSourceAgeSeconds,
      observedAt: evidence.block.timestamp,
      block: evidence.block,
      routeSteps: 1,
    },
    priceIntegrity: {
      spotToken1PerToken0: evidence.spotToken1PerToken0,
      twapToken1PerToken0: evidence.twapToken1PerToken0,
      deviationBps: evidence.twapDeviationBpsFromSpot,
      ...(benchmark
        ? {
            independentBenchmark: {
              status: 'VERIFIED',
              provider: 'oracle-consensus',
              chain: benchmark.chain,
              symbols: benchmark.symbols,
              pricesUsd: benchmark.pricesUsd,
              observedAt: benchmark.observedAt,
              participantCount: benchmark.providerCount,
              expectedToken1PerToken0: benchmark.pricesUsd[0] / benchmark.pricesUsd[1],
              deviationBps: benchmarkDeviationBps,
              maxDeviationBps: DEFAULT_POLICY.maxReferenceDeviationBps,
            },
          }
        : {}),
    },
    policyMetrics: buildPolicyMetrics({
      slippageBps: null,
      priceImpactBps: evidence.quote.priceImpactBps,
      twapDeviationBps: Math.abs(evidence.twapDeviationBpsFromSpot),
      referenceDeviationBps: benchmarkDeviationBps,
      quoteAgeSeconds: boundedSourceAgeSeconds,
      routeSteps: 1,
      enforced: {
        slippageBps: false,
        priceImpactBps: true,
        twapDeviationBps: true,
        referenceDeviationBps: benchmark !== null,
        quoteAgeSeconds: true,
        routeSteps: true,
      },
    }),
    ...(sourceEvidence ? { sourceEvidence } : {}),
    transactionIntent: {
      deadlineUnixSeconds: args.input.deadlineUnixSeconds,
      recipientBinding: 'not_collected',
      execution: 'not_performed',
    },
    reasons: [
      'This is a current quote for a reviewed single-pool route. User slippage and quote-to-reference limits are not bound to a transaction in quote-only mode.',
      ...(benchmark
        ? [
            'The exact pool quote was cross-checked against an independent oracle-consensus benchmark.',
          ]
        : []),
    ],
    limitations: [
      'Quote-only mode reads the selected pool and its TWAP; it does not construct, authorize, sign, submit, or settle a transaction.',
      ...(benchmark
        ? [
            'A passing benchmark check remains a read-only CAUTION observation, never an execution ALLOW.',
          ]
        : []),
    ],
    next: { execution: 'not_performed' },
  };
}

/** Read-only quote and guard evaluation; this service never authorizes or broadcasts a swap. */
export async function createTelegramDexAssessment(args: {
  input: TelegramDexAssessmentInput;
  request: Record<string, unknown>;
  callerPolicy?: TelegramPreTradeCallerPolicy;
}) {
  const input = TelegramDexAssessmentInputSchema.parse(args.input);
  const expectedMode = input.executionMode ?? 'quote_only';
  const parsedCallerPolicy =
    args.callerPolicy === undefined
      ? undefined
      : TelegramPreTradeCallerPolicySchema.safeParse(args.callerPolicy);
  if (parsedCallerPolicy && !parsedCallerPolicy.success) throw new Error('CALLER_POLICY_INVALID');
  const callerPolicy = parsedCallerPolicy?.data;
  if (callerPolicy !== undefined && !isDexPolicy(callerPolicy))
    throw new Error('CALLER_POLICY_SCENARIO_MISMATCH');
  const suppliedPolicy = isDexPolicy(callerPolicy) ? callerPolicy : null;
  if (
    suppliedPolicy &&
    (suppliedPolicy.profileId !== input.profileId || suppliedPolicy.executionMode !== expectedMode)
  )
    throw new Error('SCENARIO_INPUT_MISMATCH');
  const policy: TelegramDexGuardPolicy = {
    maxPriceImpactBps: suppliedPolicy?.maxPriceImpactBps ?? DEFAULT_POLICY.maxPriceImpactBps,
    maxTwapDeviationBps: suppliedPolicy?.maxTwapDeviationBps ?? DEFAULT_POLICY.maxTwapDeviationBps,
    maxReferenceDeviationBps:
      suppliedPolicy?.maxReferenceDeviationBps ?? DEFAULT_POLICY.maxReferenceDeviationBps,
    maxQuoteAgeSeconds: suppliedPolicy?.maxQuoteAgeSeconds ?? DEFAULT_POLICY.maxQuoteAgeSeconds,
    maxRouteSteps: suppliedPolicy?.maxRouteSteps ?? DEFAULT_POLICY.maxRouteSteps,
  };
  if (input.profileId === 'solana-jupiter-sol-usdc')
    return assessJupiter({ input, request: args.request, policy });
  if (input.executionMode === 'guarded') {
    if (!suppliedPolicy) throw new Error('CALLER_POLICY_REQUIRED_FOR_GUARDED_MODE');
    return assessGuardedEvm({ input, request: args.request, policy });
  }
  return assessQuoteOnlyEvm({ input, request: args.request });
}
