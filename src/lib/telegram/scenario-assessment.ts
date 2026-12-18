import { hashTypedData, keccak256, toBytes } from 'viem';
import { z } from 'zod';

import { getAttesterAccount } from '@/lib/attestations/attesterAccount';
import { buildKeyRegistryConfig, trustedAttesterEntry } from '@/lib/attestations/keyRegistryConfig';
import { HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID } from '@/lib/dex/hyperliquidHip3Profiles';
import {
  createTelegramDexAssessment,
  TelegramDexAssessmentInputSchema,
} from '@/lib/dex/telegramDexAssessment';
import { BaseLendingProtocolIdSchema } from '@/lib/lending/baseLendingAction';
import { assessBaseLendingGuard } from '@/lib/lending/baseLendingGuard';
import { assessHyperEvmLendingGuard } from '@/lib/lending/hyperEvmLendingGuard';
import { assessMultichainEvmLendingGuard } from '@/lib/lending/multichainEvmLendingGuard';
import { assessBnbPerpGuard, BNB_PERP_GUARD_ASTER_PROTOCOL_ID } from '@/lib/perps/bnbPerpGuard';
import { assessHyperliquidHip3PerpGuard } from '@/lib/perps/hyperliquidHip3Guard';
import { assessHyperliquidPerpGuard } from '@/lib/perps/hyperliquidPerpGuard';
import { SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID } from '@/lib/perps/synthetixMainnetConstants';
import { assessSynthetixMainnetPerpGuard } from '@/lib/perps/synthetixMainnetPerpGuard';
import { importPosition } from '@/lib/protocols/importer';
import { getBlockNumber } from '@/lib/protocols/importer/rpcClient';
import { getProtocolById } from '@/lib/protocols/protocolRegistry';
import { collectAaveEthereumPilotEvidence } from '@/lib/telegram/aave-ethereum-pilot';
import {
  createTelegramAssessmentEvidenceContract,
  summarizeTelegramAssessmentEvidence,
  type TelegramAssessmentEvidenceReview,
} from '@/lib/telegram/evidence-contract';
import {
  getTelegramLendingProtocol,
  getTelegramPerpVenue,
  supportsTelegramLendingPositionRead,
  supportsTelegramPerpAccountRead,
  TELEGRAM_LENDING_PROTOCOL_IDS,
  TELEGRAM_PERP_PROTOCOL_IDS,
} from '@/lib/telegram/scenario-capabilities';
import {
  collectSolanaKaminoPilotEvidence,
  SOLANA_KAMINO_PILOT_IDENTITY,
} from '@/lib/telegram/solana-kamino-pilot';
import { collectSparkEthereumPilotEvidence } from '@/lib/telegram/spark-ethereum-pilot';
import {
  evaluateTelegramPreTradeCallerPolicy,
  TelegramPreTradeCallerPolicySchema,
} from '@/lib/telegram/telegramPreTradeSchema';

const BASE_LENDING_PROTOCOLS = new Set(BaseLendingProtocolIdSchema.options);
const POSITION_IMPORT_PROTOCOL_ID: Record<string, string> = { 'venus-core-bnb': 'venus-bnb-chain' };
function expectedLendingChainId(protocolId: (typeof TELEGRAM_LENDING_PROTOCOL_IDS)[number]) {
  const protocol = getTelegramLendingProtocol(protocolId);
  if (!protocol) throw new TypeError('Telegram lending protocol is not in the reviewed registry');
  return protocol.chainId;
}

const lending = z
  .object({
    chainId: z.number().int().optional(),
    protocolId: z.enum(TELEGRAM_LENDING_PROTOCOL_IDS),
    accountAddress: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/)
      .optional(),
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
    const protocol = getTelegramLendingProtocol(input.protocolId);
    if (!protocol) {
      context.addIssue({
        code: 'custom',
        path: ['protocolId'],
        message: 'Lending protocol is not in the reviewed Telegram registry',
      });
      return;
    }
    if (input.accountAddress && !supportsTelegramLendingPositionRead(input.protocolId)) {
      context.addIssue({
        code: 'custom',
        path: ['accountAddress'],
        message:
          'This Telegram route has no configured public position importer for the selected deployment',
      });
    }
    if (protocol.ref === 'marketId' && !input.marketId) {
      context.addIssue({
        code: 'custom',
        path: ['marketId'],
        message: 'Select or enter a market ID',
      });
    }
    if (protocol.ref === 'marketAddress' && !input.marketAddress) {
      context.addIssue({
        code: 'custom',
        path: ['marketAddress'],
        message: 'A market address is required',
      });
    }
    if (
      protocol.collateralVaultRequiredForBorrow &&
      input.action === 'borrow' &&
      !input.collateralVaultAddress
    ) {
      context.addIssue({
        code: 'custom',
        path: ['collateralVaultAddress'],
        message: 'A collateral vault address is required for this borrow scenario',
      });
    }
    if (protocol.supplyOnly && input.action !== 'supply') {
      context.addIssue({
        code: 'custom',
        path: ['action'],
        message: `${protocol.label} supports supply-only scenarios`,
      });
    }
    if (
      input.protocolId === 'kamino-lend-main-usdc' &&
      (input.collateralSymbol.toUpperCase() !== 'USDC' ||
        input.loanSymbol.toUpperCase() !== 'USDC' ||
        input.debtValueUsd !== 0)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['collateralSymbol'],
        message: 'The Kamino Telegram pilot is limited to USDC supply with zero declared debt',
      });
    }
    if (
      protocol.ref === 'dolomite' &&
      (!input.collateralMarketId || !input.loanMarketId || input.accountNumber === undefined)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['collateralMarketId'],
        message: 'Dolomite needs both market IDs and an account number',
      });
    }
    if (
      input.protocolId === 'aave-v3-ethereum' &&
      (input.collateralSymbol.toUpperCase() !== 'WETH' || input.loanSymbol.toUpperCase() !== 'USDC')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['collateralSymbol'],
        message: 'The Ethereum Aave pilot is limited to the reviewed WETH/USDC reserve pair',
      });
    }
    if (
      input.protocolId === 'spark-lend-ethereum' &&
      (input.collateralSymbol.toUpperCase() !== 'WETH' || input.loanSymbol.toUpperCase() !== 'USDC')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['collateralSymbol'],
        message: 'The Ethereum SparkLend pilot is limited to the reviewed WETH/USDC reserve pair',
      });
    }
  });
const perps = z
  .object({
    protocolId: z.enum(TELEGRAM_PERP_PROTOCOL_IDS),
    dex: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_.-]{0,31}$/)
      .optional(),
    accountAddress: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/)
      .optional(),
    action: z.enum(['open_long', 'open_short']),
    assetSymbol: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,15}$/),
    marginAssetSymbol: z.enum(['USDC', 'USDT']),
    sizeUsd: z.number().finite().positive().max(1_000_000_000_000),
    marginValueUsd: z.number().finite().positive().max(1_000_000_000_000),
  })
  .strict()
  .superRefine((input, context) => {
    const venue = getTelegramPerpVenue(input.protocolId);
    if (!venue) {
      context.addIssue({
        code: 'custom',
        path: ['protocolId'],
        message: 'Perpetual venue is not in the reviewed Telegram registry',
      });
      return;
    }
    const maxNotionalUsd = venue.maxNotionalUsd;
    if (input.accountAddress && !supportsTelegramPerpAccountRead(input.protocolId)) {
      context.addIssue({
        code: 'custom',
        path: ['accountAddress'],
        message: 'Public account reads are not configured for the selected venue',
      });
    }
    if (
      input.protocolId !== SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID &&
      !venue.assets.includes(input.assetSymbol.toUpperCase())
    ) {
      context.addIssue({
        code: 'custom',
        path: ['assetSymbol'],
        message: 'Asset is not in the reviewed market set',
      });
    }
    if (input.marginAssetSymbol !== venue.marginAssetSymbol) {
      context.addIssue({
        code: 'custom',
        path: ['marginAssetSymbol'],
        message: 'Margin asset does not match venue',
      });
    }
    if (
      (venue.dex !== undefined &&
        (input.dex !== venue.dex ||
          maxNotionalUsd === undefined ||
          input.sizeUsd > maxNotionalUsd ||
          input.marginValueUsd > maxNotionalUsd)) ||
      (venue.dex === undefined && input.dex !== undefined)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['dex'],
        message: 'HIP-3 assessment requires a reviewed DEX and bounded notional',
      });
    }
  });
const dex = TelegramDexAssessmentInputSchema;

const telegramScenarioRequest = z.discriminatedUnion('scenario', [
  z
    .object({
      scenario: z.literal('base_lending'),
      input: lending,
      callerPolicy: TelegramPreTradeCallerPolicySchema.optional(),
    })
    .strict(),
  z
    .object({
      scenario: z.literal('hyperliquid_perps'),
      input: perps,
      callerPolicy: TelegramPreTradeCallerPolicySchema.optional(),
    })
    .strict(),
  z
    .object({
      scenario: z.literal('dex_swap'),
      input: dex,
      callerPolicy: TelegramPreTradeCallerPolicySchema.optional(),
    })
    .strict(),
]);

export const TelegramScenarioInputSchema = telegramScenarioRequest.superRefine(
  (request, context) => {
    if (request.callerPolicy && request.callerPolicy.scenario !== request.scenario) {
      context.addIssue({
        code: 'custom',
        path: ['callerPolicy', 'scenario'],
        message: 'Caller policy scenario does not match the assessment request',
      });
    }
    if (request.scenario !== 'dex_swap') return;
    const executionMode = request.input.executionMode ?? 'quote_only';
    if (
      request.callerPolicy?.scenario === 'dex_swap' &&
      (request.callerPolicy.profileId !== request.input.profileId ||
        request.callerPolicy.executionMode !== executionMode)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['callerPolicy'],
        message: 'DEX caller limits must be bound to the selected profile and execution mode',
      });
    }
    if (executionMode === 'guarded' && !request.callerPolicy) {
      context.addIssue({
        code: 'custom',
        path: ['callerPolicy'],
        message: 'Guarded mode requires explicit caller policy limits',
      });
    }
  }
);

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function publicScenarioRequest(
  request: z.infer<typeof TelegramScenarioInputSchema>
): Record<string, unknown> {
  const input = { ...request.input } as Record<string, unknown>;
  const accountAddress = input.accountAddress;
  delete input.accountAddress;
  if (typeof accountAddress === 'string')
    input.accountAddressHash = keccak256(toBytes(accountAddress.toLowerCase()));
  return {
    scenario: request.scenario,
    input,
    ...(request.callerPolicy ? { callerPolicy: request.callerPolicy } : {}),
  };
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error('UPSTREAM_BODY_TOO_LARGE');
  if (!response.body) throw new Error('UPSTREAM_BODY_MISSING');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error('UPSTREAM_BODY_TOO_LARGE');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
}

async function readHyperliquidAccount(
  address: string,
  dex?: string
): Promise<Record<string, unknown>> {
  try {
    const response = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        type: 'clearinghouseState',
        user: address,
        ...(dex ? { dex } : {}),
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error('HYPERLIQUID_ACCOUNT_HTTP');
    const payload = await readBoundedJson(response, 128 * 1024);
    if (
      !isRecord(payload) ||
      !Array.isArray(payload.assetPositions) ||
      payload.assetPositions.length > 1000
    ) {
      throw new Error('HYPERLIQUID_ACCOUNT_SHAPE');
    }
    const positions = payload.assetPositions
      .flatMap((item) => {
        if (
          !isRecord(item) ||
          !isRecord(item.position) ||
          typeof item.position.coin !== 'string' ||
          item.position.coin.length > 64
        )
          return [];
        const position = item.position;
        const number = (value: unknown) =>
          typeof value === 'string' && value.length <= 64 && Number.isFinite(Number(value))
            ? Number(value)
            : null;
        const size = number(position.szi);
        if (size === null) return [];
        return [
          {
            asset: position.coin,
            size,
            positionValueUsd: number(position.positionValue),
            entryPrice: number(position.entryPx),
            unrealizedPnlUsd: number(position.unrealizedPnl),
            liquidationPrice: number(position.liquidationPx),
            marginUsedUsd: number(position.marginUsed),
          },
        ];
      })
      .slice(0, 100);
    return {
      status: 'observed',
      provider: 'hyperliquid-info-api',
      ...(dex ? { dex } : {}),
      readAt: new Date().toISOString(),
      addressHash: keccak256(toBytes(address.toLowerCase())),
      openPositionCount: positions.filter((position) => position.size !== 0).length,
      positions,
    };
  } catch {
    return {
      status: 'unavailable',
      provider: 'hyperliquid-info-api',
      ...(dex ? { dex } : {}),
      readAt: new Date().toISOString(),
      addressHash: keccak256(toBytes(address.toLowerCase())),
      reason: 'public_account_read_unavailable',
    };
  }
}

/** Read only public Aster account state; never send a signed futures REST request. */
export async function readAsterAccount(address: string): Promise<Record<string, unknown>> {
  const addressHash = keccak256(toBytes(address.toLowerCase()));
  const readAt = new Date().toISOString();
  try {
    const response = await fetch('https://tapi.asterdex.com/info', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'aster_getBalance',
        params: [address, 'latest'],
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error('ASTER_ACCOUNT_HTTP');
    const payload = await readBoundedJson(response, 128 * 1024);
    const result =
      isRecord(payload) && !payload.error && isRecord(payload.result) ? payload.result : null;
    if (
      !result ||
      (typeof result.address === 'string' &&
        result.address.toLowerCase() !== address.toLowerCase()) ||
      (result.positions !== undefined && !Array.isArray(result.positions)) ||
      (Array.isArray(result.positions) && result.positions.length > 1_000)
    ) {
      throw new Error('ASTER_ACCOUNT_SHAPE');
    }
    const positionGroups = Array.isArray(result.positions) ? result.positions : [];
    const positions = positionGroups
      .flatMap((group) => {
        if (!isRecord(group) || group.tradingProduct !== 'perps') return [];
        if (!Array.isArray(group.positions) || group.positions.length > 1_000) {
          throw new Error('ASTER_ACCOUNT_SHAPE');
        }
        return group.positions.flatMap((item) => {
          if (!isRecord(item) || typeof item.symbol !== 'string' || item.symbol.length > 64)
            return [];
          const numeric = (value: unknown) =>
            ((typeof value === 'string' && value.length <= 64) || typeof value === 'number') &&
            Number.isFinite(Number(value))
              ? Number(value)
              : null;
          const size = numeric(item.positionAmount);
          if (size === null) return [];
          return [
            {
              asset: item.symbol,
              size,
              positionValueUsd: numeric(item.notionalValue),
              unrealizedPnlUsd: numeric(item.unrealizedProfit),
              entryPrice: null,
              liquidationPrice: null,
              marginUsedUsd: null,
            },
          ];
        });
      })
      .slice(0, 100);
    return {
      status: 'observed',
      provider: 'aster-public-info-rpc',
      readAt,
      addressHash,
      openPositionCount: positions.filter((position) => position.size !== 0).length,
      positions,
    };
  } catch {
    return {
      status: 'unavailable',
      provider: 'aster-public-info-rpc',
      readAt,
      addressHash,
      reason: 'public_account_read_unavailable',
    };
  }
}

async function collectAavePilotForAssessment(enabled: boolean) {
  if (!enabled) return null;
  try {
    return await collectAaveEthereumPilotEvidence();
  } catch {
    return null;
  }
}

async function collectSparkPilotForAssessment(enabled: boolean) {
  if (!enabled) return null;
  try {
    return await collectSparkEthereumPilotEvidence();
  } catch {
    return null;
  }
}

type AavePilotResult = Awaited<ReturnType<typeof collectAaveEthereumPilotEvidence>>;

export function aavePilotReplayPassed(pilot: AavePilotResult | null): pilot is AavePilotResult {
  return (
    pilot !== null &&
    pilot.evidence.verification.status === 'passed' &&
    pilot.oracleEvidence.length === 2 &&
    pilot.oracleEvidence.every((row) => row.verification.status === 'passed') &&
    pilot.benchmarkEvidence.length === 2 &&
    pilot.benchmarkEvidence.every(
      (row) => row.status === 'VERIFIED' && row.observation.verification.status === 'passed'
    )
  );
}

export function aavePilotLimitations(
  protocolId: string,
  pilotState: 'unavailable' | 'replay_incomplete' | 'verified'
): string[] {
  if (protocolId !== 'aave-v3-ethereum') return [];
  if (pilotState === 'unavailable') {
    return [
      'The pinned Aave WETH/USDC pilot read or replay was unavailable for this assessment; only the regular guard fallback was used. No pinned pilot source evidence is included, so the ALLOW evidence gate remains unmet. The entered USD position values remain user-declared and are not read from a wallet.',
    ];
  }
  if (pilotState === 'replay_incomplete') {
    return [
      'The pinned Aave WETH/USDC source reads were collected, but one or more reserve/oracle replays or independent RedStone price checks did not pass. Those pilot values were excluded from the guard risk inputs; the regular guard fallback was used, and the ALLOW evidence gate remains unmet. The entered USD position values remain user-declared and are not read from a wallet.',
    ];
  }
  return [
    'This pilot is limited to Aave V3 Ethereum WETH collateral and USDC debt. Reserve settings, Aave oracle source identities, feed descriptions, update times, feed decimals, and USD base-unit prices are replayed at a pinned block. Each price is checked against a fresh RedStone primary-production median backed by at least three distinct authorized signatures; deviations above the 0.5% WETH or 0.25% USDC thresholds block ALLOW. Those thresholds match the Aave reserve-overview snapshot dated 2026-12-18 and are not separately read from chain state. The entered USD position values remain user-declared and are not read from a wallet.',
  ];
}

type SparkPilotResult = Awaited<ReturnType<typeof collectSparkEthereumPilotEvidence>>;

export function sparkPilotReplayPassed(pilot: SparkPilotResult | null): pilot is SparkPilotResult {
  return (
    pilot !== null &&
    pilot.evidence.verification.status === 'passed' &&
    pilot.oracleEvidence.length === 2 &&
    pilot.oracleEvidence.every((row) => row.verification.status === 'passed') &&
    pilot.benchmarkEvidence.length === 2 &&
    pilot.benchmarkEvidence.every(
      (row) =>
        row.status === 'VERIFIED' &&
        row.evidence.verification.status === 'passed' &&
        row.priceUsd !== null
    )
  );
}

export function sparkPilotLimitations(
  protocolId: string,
  pilotState: 'unavailable' | 'replay_incomplete' | 'verified'
): string[] {
  if (protocolId !== 'spark-lend-ethereum') return [];
  if (pilotState === 'unavailable') {
    return [
      'The pinned SparkLend WETH/USDC read or replay was unavailable; the standard guard fallback was used and the ALLOW evidence gate remains unmet. Spark USDC uses a fixed 1.00 source without an update timestamp, so a fresh independent Coinbase USDC-USD check is required. USD scenario values remain user-declared.',
    ];
  }
  if (pilotState === 'replay_incomplete') {
    return [
      'SparkLend chain reads were collected, but one or more reserve/oracle replays or fresh independent Coinbase benchmark checks did not pass. Those pilot values were excluded from guard risk inputs; the standard guard fallback was used and the ALLOW evidence gate remains unmet. USD scenario values remain user-declared.',
    ];
  }
  return [
    'This SparkLend adapter is limited to Ethereum WETH collateral and USDC debt. WETH Aggor answers, source quorum, and on-chain age threshold are replayed at a pinned block with a stricter one-hour Insight freshness cap. USDC uses a fixed 1.00 source with no feed timestamp, so a fresh Coinbase USDC-USD trade window is mandatory. WETH is benchmarked against Coinbase ETH-USD through the canonical WETH9 1:1 wrapper. The 0.5% WETH and 0.25% USDC deviation bounds are Insight policy, not Spark reserve parameters. Entered USD position values remain user-declared.',
  ];
}

/** Keep ALLOW behind replayable source evidence across every in-scope scenario. */
export function applyTelegramEvidenceVerdictGate(
  verdict: 'ALLOW' | 'CAUTION' | 'BLOCK',
  review: Pick<TelegramAssessmentEvidenceReview, 'allowEligible'>
): 'ALLOW' | 'CAUTION' | 'BLOCK' {
  return verdict === 'ALLOW' && !review.allowEligible ? 'CAUTION' : verdict;
}

async function evaluateLendingScenario(input: z.infer<typeof lending>, chainId: number) {
  const kaminoPilot =
    input.protocolId === 'kamino-lend-main-usdc'
      ? await collectSolanaKaminoPilotEvidence(input.collateralValueUsd)
      : null;
  const aavePilot = await collectAavePilotForAssessment(input.protocolId === 'aave-v3-ethereum');
  const sparkPilot = await collectSparkPilotForAssessment(
    input.protocolId === 'spark-lend-ethereum'
  );
  const aavePilotVerified = aavePilotReplayPassed(aavePilot) ? aavePilot : null;
  const sparkPilotVerified = sparkPilotReplayPassed(sparkPilot) ? sparkPilot : null;
  let startBlock =
    kaminoPilot?.chainReadWindow.startBlock ??
    aavePilot?.chain.blockNumber ??
    sparkPilot?.chain.blockNumber ??
    null;
  if (!aavePilot && !sparkPilot && !kaminoPilot) {
    try {
      startBlock = (await getBlockNumber(chainId)).toString();
    } catch {
      // The guard still performs its own fail-closed source checks. Keep the
      // missing snapshot boundary explicit in the signed provenance contract.
    }
  }

  const { chainId: _declaredChainId, accountAddress: _accountAddress, ...guardInput } = input;
  let decision: object;
  if (kaminoPilot) {
    decision = {
      schema: 'insight.telegram-kamino-supply-assessment.v1',
      verdict: kaminoPilot.verdict,
      reasons: kaminoPilot.reasons,
      market: {
        marketId: `solana:${SOLANA_KAMINO_PILOT_IDENTITY.genesisHash}/kamino-lend:${SOLANA_KAMINO_PILOT_IDENTITY.marketAddress}:${SOLANA_KAMINO_PILOT_IDENTITY.reserveAddress}`,
        marketAddress: SOLANA_KAMINO_PILOT_IDENTITY.marketAddress,
        reserveAddress: SOLANA_KAMINO_PILOT_IDENTITY.reserveAddress,
        collateralSymbol: 'USDC',
        loanSymbol: 'USDC',
        parameterSource: 'kamino-solana-pilot',
      },
      projected: {
        collateralValueUsd: input.collateralValueUsd,
        debtValueUsd: 0,
        ltv: 0,
      },
      scope: {
        chainId: 0,
        protocolRiskEnforcement: 'finalized_market_parameter_and_price_validation',
        transactionAuthority: 'none',
      },
      oracleChecks: {
        collateral: {
          verdict: kaminoPilot.state === 'verified' ? 'ALLOW' : 'UNAVAILABLE',
          maxDeviationPct: null,
          staleDataRisk: kaminoPilot.state === 'stale',
          participantCount: null,
          attestationUid: null,
          attester: null,
        },
        loan: {
          verdict: kaminoPilot.state === 'verified' ? 'ALLOW' : 'UNAVAILABLE',
          maxDeviationPct: null,
          staleDataRisk: kaminoPilot.state === 'stale',
          participantCount: null,
          attestationUid: null,
          attester: null,
        },
      },
      sourceEvidence: kaminoPilot.sourceEvidence,
    };
  } else if (input.protocolId === 'aave-v3-ethereum') {
    decision = await assessMultichainEvmLendingGuard(
      { ...input, chainId } as Parameters<typeof assessMultichainEvmLendingGuard>[0],
      aavePilotVerified ? { resolveAaveRisk: async () => aavePilotVerified.risk } : undefined
    );
  } else if (input.protocolId === 'spark-lend-ethereum') {
    decision = await assessMultichainEvmLendingGuard(
      { ...input, chainId } as Parameters<typeof assessMultichainEvmLendingGuard>[0],
      sparkPilotVerified ? { resolveSparkLendRisk: async () => sparkPilotVerified.risk } : undefined
    );
  } else if (BASE_LENDING_PROTOCOLS.has(input.protocolId as never)) {
    decision = await assessBaseLendingGuard(
      guardInput as Parameters<typeof assessBaseLendingGuard>[0]
    );
  } else if (input.protocolId === 'hyperlend-core-hyperevm') {
    decision = await assessHyperEvmLendingGuard(
      guardInput as Parameters<typeof assessHyperEvmLendingGuard>[0]
    );
  } else {
    decision = await assessMultichainEvmLendingGuard({ ...input, chainId } as Parameters<
      typeof assessMultichainEvmLendingGuard
    >[0]);
  }

  let endBlock =
    kaminoPilot?.chainReadWindow.endBlock ??
    aavePilot?.chain.blockNumber ??
    sparkPilot?.chain.blockNumber ??
    null;
  if (!aavePilot && !sparkPilot && !kaminoPilot) {
    try {
      endBlock = (await getBlockNumber(chainId)).toString();
    } catch {
      // Preserve a partial read window rather than imply a pinned snapshot.
    }
  }

  return {
    aavePilot,
    aavePilotVerified,
    sparkPilot,
    sparkPilotVerified,
    kaminoPilot,
    startBlock,
    endBlock,
    decisionRecord: isRecord(decision) ? decision : {},
  };
}

export async function createTelegramScenarioAssessment(raw: unknown) {
  const request = TelegramScenarioInputSchema.parse(raw);
  const safeRequest = publicScenarioRequest(request);
  let assessment: Record<string, unknown>;
  if (request.scenario === 'base_lending') {
    const input = request.input;
    const chainId = input.chainId ?? 8453;
    const {
      aavePilot,
      aavePilotVerified,
      sparkPilot,
      sparkPilotVerified,
      kaminoPilot,
      startBlock,
      endBlock,
      decisionRecord,
    } = await evaluateLendingScenario(input, chainId);
    let accountRead: Record<string, unknown> | null = null;
    if (input.accountAddress) {
      try {
        const protocol = getProtocolById(
          POSITION_IMPORT_PROTOCOL_ID[input.protocolId] ?? input.protocolId
        );
        if (!protocol) throw new Error('PROTOCOL_NOT_FOUND');
        const imported = await importPosition(protocol, input.accountAddress as `0x${string}`);
        const rows = (entries: typeof imported.collaterals) =>
          entries.slice(0, 40).map((entry) => ({
            symbol: entry.symbol,
            amount: Number.isFinite(entry.amount) ? entry.amount : null,
            valueUsd:
              typeof entry.valueUsd === 'number' && Number.isFinite(entry.valueUsd)
                ? entry.valueUsd
                : null,
          }));
        accountRead = {
          status: 'observed',
          readAt: new Date(imported.importedAt).toISOString(),
          addressHash: keccak256(toBytes(input.accountAddress.toLowerCase())),
          protocolId: imported.protocolId,
          collaterals: rows(imported.collaterals),
          borrows: rows(imported.borrows),
          skippedAssets: imported.skippedAssets.length,
        };
      } catch {
        accountRead = {
          status: 'unavailable',
          readAt: new Date().toISOString(),
          addressHash: keccak256(toBytes(input.accountAddress.toLowerCase())),
          reason: 'protocol_reader_unavailable',
        };
      }
    }
    assessment = {
      ...decisionRecord,
      chainReadWindow: { chainId, startBlock, endBlock },
      ...(aavePilot
        ? {
            chainReadBlock: {
              number: aavePilot.chain.blockNumber,
              hash: aavePilot.chain.blockHash,
            },
            sourceEvidence: [
              aavePilot.evidence,
              ...aavePilot.oracleEvidence,
              ...aavePilot.benchmarkEvidence.map((row) => row.observation),
            ],
          }
        : sparkPilot
          ? {
              chainReadBlock: {
                number: sparkPilot.chain.blockNumber,
                hash: sparkPilot.chain.blockHash,
              },
              sourceEvidence: [
                sparkPilot.evidence,
                ...sparkPilot.oracleEvidence,
                ...sparkPilot.benchmarkEvidence.map((row) => row.evidence),
              ],
            }
          : {}),
      ...(accountRead ? { accountRead } : {}),
      schema: 'insight.telegram-lending-readonly-assessment.v1',
      request: {
        ...safeRequest,
        input: { ...(safeRequest.input as Record<string, unknown>), chainId },
      },
      scope: {
        ...(isRecord(decisionRecord.scope) ? decisionRecord.scope : {}),
        chainId,
        protocolId: input.protocolId,
        transactionAuthority: 'none',
      },
      limitations: [
        ...aavePilotLimitations(
          input.protocolId,
          aavePilot === null ? 'unavailable' : aavePilotVerified ? 'verified' : 'replay_incomplete'
        ),
        ...sparkPilotLimitations(
          input.protocolId,
          sparkPilot === null
            ? 'unavailable'
            : sparkPilotVerified
              ? 'verified'
              : 'replay_incomplete'
        ),
        ...(kaminoPilot?.limitations ?? []),
        ...(kaminoPilot
          ? []
          : accountRead?.status === 'observed'
            ? [
                'A temporary public-address read was used to show imported collateral and debt; the user-entered what-if values still drive this scenario. The address and imported position are not persisted by this assessment route.',
              ]
            : [
                'No verified wallet position was used; USD values are user-declared. Token price integrity and depeg risk were not assessed.',
              ]),
        'Live protocol parameters and oracle checks are chain-specific; an unavailable or inconsistent source fails closed.',
      ],
    };
  } else if (request.scenario === 'hyperliquid_perps') {
    const input = request.input;
    const { accountAddress: _accountAddress, ...guardInput } = input;
    const decision =
      input.protocolId === 'hyperliquid-perps-mainnet'
        ? await assessHyperliquidPerpGuard(
            guardInput as Parameters<typeof assessHyperliquidPerpGuard>[0]
          )
        : input.protocolId === HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID
          ? await assessHyperliquidHip3PerpGuard(
              guardInput as Parameters<typeof assessHyperliquidHip3PerpGuard>[0]
            )
          : input.protocolId === SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID
            ? await assessSynthetixMainnetPerpGuard(
                guardInput as Parameters<typeof assessSynthetixMainnetPerpGuard>[0]
              )
            : await assessBnbPerpGuard(guardInput as Parameters<typeof assessBnbPerpGuard>[0]);
    assessment = {
      ...decision,
      ...(input.accountAddress
        ? {
            accountRead:
              input.protocolId === 'hyperliquid-perps-mainnet' ||
              input.protocolId === HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID
                ? await readHyperliquidAccount(
                    input.accountAddress,
                    input.protocolId === HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID ? input.dex : undefined
                  )
                : input.protocolId === BNB_PERP_GUARD_ASTER_PROTOCOL_ID
                  ? await readAsterAccount(input.accountAddress)
                  : null,
          }
        : {}),
      schema: 'insight.telegram-perps-readonly-assessment.v2',
      request: safeRequest,
      scope: { ...decision.scope, protocolId: input.protocolId, transactionAuthority: 'none' },
      limitations: [
        input.accountAddress
          ? `A temporary public account read was requested for ${input.protocolId}${input.dex ? ` (${input.dex})` : ''}; the address is not persisted. The proposed size and margin remain caller-declared, and this does not predict the venue liquidation engine.`
          : 'This reads venue and oracle evidence, but not your wallet or open positions. Size and margin are your estimates; it does not predict the venue liquidation engine.',
        'This report does not construct, authorize, or submit an order. Any separate venue interaction happens outside this assessment.',
        ...(input.protocolId === HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID
          ? [
              'The deployer halt state is not independently verified by the available HIP-3 Info response; verify operational status with the DEX before acting.',
            ]
          : []),
        ...(input.protocolId === SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID
          ? [
              'Synthetix venue status, open-market configuration, live prices, funding, and the top 20 order-book levels come from its public Mainnet API. Margin and position size are caller estimates; displayed depth is not a fill or slippage simulation, and the bot does not read account collateral or liquidation state.',
            ]
          : []),
      ],
    };
  } else {
    assessment = await createTelegramDexAssessment({
      input: request.input,
      request: safeRequest,
      callerPolicy: request.callerPolicy,
    });
  }

  const insightVerdict = assessment.verdict;
  if (insightVerdict !== 'ALLOW' && insightVerdict !== 'CAUTION' && insightVerdict !== 'BLOCK')
    throw new Error('SCENARIO_ASSESSMENT_INVALID');
  const assessmentRecord = isRecord(assessment) ? assessment : {};
  const assessmentRequest = isRecord(assessmentRecord.request) ? assessmentRecord.request : null;
  const normalizedInput =
    assessmentRequest && isRecord(assessmentRequest.input)
      ? assessmentRequest.input
      : request.input;
  assessment.evidenceContract = createTelegramAssessmentEvidenceContract({
    scenario: request.scenario,
    input: normalizedInput,
    ...(request.callerPolicy ? { callerPolicy: request.callerPolicy } : {}),
    assessment,
  });
  const evidenceReview = summarizeTelegramAssessmentEvidence(assessment.evidenceContract);
  if (!evidenceReview) throw new Error('SCENARIO_EVIDENCE_INVALID');
  const evidenceGatedVerdict = applyTelegramEvidenceVerdictGate(insightVerdict, evidenceReview);
  if (request.callerPolicy) {
    const callerPolicyResult = evaluateTelegramPreTradeCallerPolicy(
      request.callerPolicy,
      request.scenario,
      { ...assessment, verdict: evidenceGatedVerdict }
    );
    assessment = {
      ...assessment,
      evidenceReview,
      insightVerdict: evidenceGatedVerdict,
      callerPolicyResult,
      verdict: callerPolicyResult.combinedVerdict,
    };
  } else {
    assessment = { ...assessment, evidenceReview, verdict: evidenceGatedVerdict };
  }
  delete assessment.sourceEvidence;
  const verdict = assessment.verdict;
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
    schemaVersion: 2n,
  };
  const typedData = {
    domain: DOMAIN,
    types: TYPES,
    primaryType: 'TelegramScenarioAssessment' as const,
    message,
  };
  const signature = await account.signTypedData(typedData);
  return {
    schema: 'insight.telegram-scenario-assessment.v2',
    scenario: request.scenario,
    assessment,
    attestation: {
      type: 'TelegramScenarioAssessment',
      schemaVersion: 2,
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
        schemaVersion: 2,
      },
      eip712: { domain: DOMAIN, types: TYPES, primaryType: 'TelegramScenarioAssessment' },
    },
  };
}
