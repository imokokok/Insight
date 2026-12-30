import { hashTypedData, keccak256, toBytes, type Hex } from 'viem';
import { z } from 'zod';

import { getAttesterAccount } from '@/lib/attestations/attesterAccount';
import { buildKeyRegistryConfig, trustedAttesterEntry } from '@/lib/attestations/keyRegistryConfig';
import { HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID } from '@/lib/dex/hyperliquidHip3Profiles';
import {
  createTelegramDexAssessment,
  TelegramDexAssessmentInputSchema,
} from '@/lib/dex/telegramDexAssessment';
import {
  HYPERCORE_AMOUNT_SCALE,
  HYPERCORE_CHAIN_ID,
  HYPERCORE_L1_READ,
  readHypercoreReserveAtPinnedBlock,
} from '@/lib/hypercore/hypercoreEvmEvidence';
import { readHypercoreNamedReserve } from '@/lib/hypercore/hypercoreMarketData';
import {
  HYPERCORE_EARN_MARKET,
  HYPERCORE_L1_CLUSTER,
  parseHypercoreEarnAssetRef,
} from '@/lib/hypercore/hypercoreReviewedMarkets';
import { BaseLendingProtocolIdSchema } from '@/lib/lending/baseLendingAction';
import { assessBaseLendingGuard } from '@/lib/lending/baseLendingGuard';
import { assessHyperEvmLendingGuard } from '@/lib/lending/hyperEvmLendingGuard';
import { readJupiterBorrowMarket } from '@/lib/lending/jupiterBorrowMarketData';
import { readJupiterLendEarnMarket } from '@/lib/lending/jupiterLendMarketData';
import {
  JUPITER_LEND_BORROW_ENDPOINT,
  JUPITER_LEND_CLUSTER,
  JUPITER_LEND_EARN_ENDPOINT,
  jupiterLendBorrowMarket,
  jupiterLendEarnMarket,
} from '@/lib/lending/jupiterLendReviewedMarkets';
import {
  MORPHO_BLUE_DEPLOYMENTS,
  MORPHO_BLUE_MARKET_METHOD,
  readMorphoBlueMarket,
} from '@/lib/lending/morphoBlueMarketData';
import { assessMultichainEvmLendingGuard } from '@/lib/lending/multichainEvmLendingGuard';
import { assessBnbPerpGuard, BNB_PERP_GUARD_ASTER_PROTOCOL_ID } from '@/lib/perps/bnbPerpGuard';
import { readExpandedPerpMarket } from '@/lib/perps/expandedPerpMarketData';
import { assessHyperliquidHip3PerpGuard } from '@/lib/perps/hyperliquidHip3Guard';
import { assessHyperliquidPerpGuard } from '@/lib/perps/hyperliquidPerpGuard';
import { readLighterPerpMarket } from '@/lib/perps/lighterMarketData';
import type {
  PerpEvidenceDecision,
  PerpEvidenceStatus,
  PerpSourceEvidenceInput,
} from '@/lib/perps/perpEvidence';
import { isXyzMacroAsset } from '@/lib/perps/xyzMacroMarkets';
import { importPosition } from '@/lib/protocols/importer';
import { getBlockNumber } from '@/lib/protocols/importer/rpcClient';
import { getProtocolById } from '@/lib/protocols/protocolRegistry';
import { collectAaveEthereumPilotEvidence } from '@/lib/telegram/aave-ethereum-pilot';
import { enrichAssessmentWithDimensions } from '@/lib/telegram/assessment-dimensions';
import {
  applyTelegramEvidenceVerdictGate,
  createTelegramAssessmentEvidenceContract,
  evaluateTelegramEvidenceVerdictGate,
  summarizeTelegramAssessmentEvidence,
} from '@/lib/telegram/evidence-contract';
import { buildGenericBaseLendingSourceEvidence } from '@/lib/telegram/genericLendingEvidence';
import { type MarketScenario } from '@/lib/telegram/market-config';
import {
  getTelegramLendingProtocol,
  getTelegramPerpVenue,
  LIGHTER_PERP_MARKET_IDS,
  supportsTelegramLendingPositionRead,
  supportsTelegramPerpAccountRead,
  telegramSourceReportedCautionAllowed,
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

const lendingShape = z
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
    assetMint: z.string().min(1).max(120).optional(),
    vaultId: z
      .string()
      .regex(/^(?:0|[1-9][0-9]*)$/)
      .optional(),
    tokenIndex: z
      .string()
      .regex(/^(?:0|[1-9][0-9]*)$/)
      .optional(),
  })
  .strict();

type LendingInput = z.infer<typeof lendingShape>;
type TelegramLendingProtocolConfig = NonNullable<ReturnType<typeof getTelegramLendingProtocol>>;

function addLendingIssue(
  context: z.RefinementCtx,
  path: keyof LendingInput,
  message: string
): void {
  context.addIssue({ code: 'custom', path: [path], message });
}

function validateLendingChain(input: LendingInput, context: z.RefinementCtx): void {
  const expectedChainId = expectedLendingChainId(input.protocolId);
  if (input.chainId !== undefined && input.chainId !== expectedChainId) {
    addLendingIssue(context, 'chainId', 'Chain does not match protocol');
  }
  if (input.chainId === undefined && expectedChainId !== 8453) {
    addLendingIssue(context, 'chainId', 'A chain ID is required outside Base');
  }
}

function validateLendingRefs(
  input: LendingInput,
  protocol: TelegramLendingProtocolConfig,
  context: z.RefinementCtx
): void {
  if (input.accountAddress && !supportsTelegramLendingPositionRead(input.protocolId)) {
    addLendingIssue(
      context,
      'accountAddress',
      'This Telegram route has no configured public position importer for the selected deployment'
    );
  }
  if (protocol.ref === 'marketId' && !input.marketId) {
    addLendingIssue(context, 'marketId', 'Select or enter a market ID');
  }
  if (protocol.ref === 'marketAddress' && !input.marketAddress) {
    addLendingIssue(context, 'marketAddress', 'A market address is required');
  }
  if (input.assetMint && protocol.ref !== 'assetMint') {
    addLendingIssue(context, 'assetMint', 'Asset mint is not used by this protocol');
  }
  if (input.tokenIndex && input.protocolId !== 'hypercore-earn') {
    addLendingIssue(context, 'tokenIndex', 'Token index is only used by HyperCore Earn');
  }
  if (input.vaultId && protocol.ref !== 'vaultId') {
    addLendingIssue(context, 'vaultId', 'Vault ID is not used by this protocol');
  }
  if (protocol.ref === 'assetMint' && !input.assetMint) {
    addLendingIssue(context, 'assetMint', 'A reviewed Solana asset mint is required');
  }
  if (protocol.ref === 'vaultId' && !input.vaultId) {
    addLendingIssue(context, 'vaultId', 'A reviewed Jupiter Borrow vault ID is required');
  }
  if (
    protocol.collateralVaultRequiredForBorrow &&
    input.action === 'borrow' &&
    !input.collateralVaultAddress
  ) {
    addLendingIssue(
      context,
      'collateralVaultAddress',
      'A collateral vault address is required for this borrow scenario'
    );
  }
  if (protocol.supplyOnly && input.action !== 'supply') {
    addLendingIssue(context, 'action', `${protocol.label} supports supply-only scenarios`);
  }
}

function validateJupiterLendRefs(input: LendingInput, context: z.RefinementCtx): void {
  if (input.protocolId === 'jupiter-lend-earn-solana' && input.assetMint) {
    const market = jupiterLendEarnMarket(input.assetMint);
    if (!market || market.symbol !== input.collateralSymbol.toUpperCase()) {
      addLendingIssue(
        context,
        'assetMint',
        'Earn asset mint is not a reviewed market for this collateral'
      );
    }
    if (input.loanSymbol.toUpperCase() !== market?.symbol) {
      addLendingIssue(context, 'loanSymbol', 'Earn loan symbol must match the reviewed asset');
    }
  }
  if (input.protocolId === 'jupiter-lend-borrow-solana' && input.vaultId) {
    const vault = jupiterLendBorrowMarket(input.vaultId);
    if (
      !vault ||
      vault.collateralSymbol !== input.collateralSymbol.toUpperCase() ||
      vault.debtSymbol !== input.loanSymbol.toUpperCase()
    ) {
      addLendingIssue(
        context,
        'vaultId',
        'Borrow vault ID is not a reviewed market for this asset pair'
      );
    }
  }
}

function validateHypercoreEarnRefs(input: LendingInput, context: z.RefinementCtx): void {
  if (input.protocolId !== 'hypercore-earn') return;
  const asset = input.assetMint ? parseHypercoreEarnAssetRef(input.assetMint) : null;
  if (
    asset === null ||
    asset !== input.collateralSymbol.toUpperCase() ||
    asset !== input.loanSymbol.toUpperCase() ||
    !input.tokenIndex
  ) {
    addLendingIssue(
      context,
      'assetMint',
      'HyperCore Earn needs a reviewed native asset and its current token index'
    );
  }
}

function validatePilotLimits(
  input: LendingInput,
  protocol: TelegramLendingProtocolConfig,
  context: z.RefinementCtx
): void {
  if (
    input.protocolId === 'kamino-lend-main-usdc' &&
    (input.collateralSymbol.toUpperCase() !== 'USDC' ||
      input.loanSymbol.toUpperCase() !== 'USDC' ||
      input.debtValueUsd !== 0)
  ) {
    addLendingIssue(
      context,
      'collateralSymbol',
      'The Kamino Telegram pilot is limited to USDC supply with zero declared debt'
    );
  }
  if (
    protocol.ref === 'dolomite' &&
    (!input.collateralMarketId || !input.loanMarketId || input.accountNumber === undefined)
  ) {
    addLendingIssue(
      context,
      'collateralMarketId',
      'Dolomite needs both market IDs and an account number'
    );
  }
  if (
    input.protocolId === 'aave-v3-ethereum' &&
    (input.collateralSymbol.toUpperCase() !== 'WETH' || input.loanSymbol.toUpperCase() !== 'USDC')
  ) {
    addLendingIssue(
      context,
      'collateralSymbol',
      'The Ethereum Aave pilot is limited to the reviewed WETH/USDC reserve pair'
    );
  }
  if (
    input.protocolId === 'spark-lend-ethereum' &&
    (input.collateralSymbol.toUpperCase() !== 'WETH' || input.loanSymbol.toUpperCase() !== 'USDC')
  ) {
    addLendingIssue(
      context,
      'collateralSymbol',
      'The Ethereum SparkLend pilot is limited to the reviewed WETH/USDC reserve pair'
    );
  }
}

function validateLendingInput(input: LendingInput, context: z.RefinementCtx): void {
  validateLendingChain(input, context);
  const protocol = getTelegramLendingProtocol(input.protocolId);
  if (!protocol) {
    addLendingIssue(
      context,
      'protocolId',
      'Lending protocol is not in the reviewed Telegram registry'
    );
    return;
  }
  validateLendingRefs(input, protocol, context);
  validateJupiterLendRefs(input, context);
  validateHypercoreEarnRefs(input, context);
  validatePilotLimits(input, protocol, context);
}

const lending = lendingShape.strict().superRefine(validateLendingInput);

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
    if (!venue.assets.includes(input.assetSymbol.toUpperCase())) {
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

type PerpCandidateSelection =
  | { kind: 'lighter'; marketId: number; expectedAsset: 'BTC' | 'ETH' }
  | { kind: 'hyperliquid'; asset: string }
  | { kind: 'aster'; asset: string }
  | { kind: 'xyz'; asset: string };

type CandidatePerpRead = {
  status: PerpEvidenceStatus;
  decision: PerpEvidenceDecision;
  allowEligible: boolean;
  reasons: string[];
  sourceEvidence: readonly PerpSourceEvidenceInput[];
  freshnessSeconds: number | null;
  observedAt: string | null;
  retrievedAt: string;
  marketId: string;
  benchmark: { provider: string } | null;
  markPrice?: number;
  indexPrice?: number;
  openInterest?: number;
  bids?: readonly unknown[];
  asks?: readonly unknown[];
  book?: { levels: [readonly unknown[], readonly unknown[]] };
};

const EXPANDED_PERP_ASSETS = new Set(['SOL', 'XRP', 'DOGE', 'PEPE', 'HYPE']);

function selectPerpCandidate(raw: unknown): PerpCandidateSelection | null {
  if (!isRecord(raw) || typeof raw.assetSymbol !== 'string' || typeof raw.protocolId !== 'string')
    return null;
  const asset = raw.assetSymbol.toUpperCase();
  if (raw.protocolId === 'lighter-perps-mainnet') {
    if (asset !== 'BTC' && asset !== 'ETH') return null;
    return { kind: 'lighter', marketId: LIGHTER_PERP_MARKET_IDS[asset], expectedAsset: asset };
  }
  if (raw.protocolId === HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID) {
    if (raw.dex !== 'xyz' || !isXyzMacroAsset(asset)) return null;
    return { kind: 'xyz', asset };
  }
  if (!EXPANDED_PERP_ASSETS.has(asset)) return null;
  if (raw.protocolId === 'hyperliquid-perps-mainnet') return { kind: 'hyperliquid', asset };
  if (raw.protocolId === 'aster-perps-bnb-mainnet') return { kind: 'aster', asset };
  return null;
}

async function readCandidatePerpMarket(
  selection: PerpCandidateSelection
): Promise<CandidatePerpRead> {
  const fetcher = globalThis.fetch;
  const read =
    selection.kind === 'lighter'
      ? await readLighterPerpMarket(selection.marketId, fetcher, {
          expectedAsset: selection.expectedAsset,
        })
      : await readExpandedPerpMarket(selection.kind, selection.asset, fetcher);
  return read as unknown as CandidatePerpRead;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function candidateBook(read: CandidatePerpRead) {
  const bidRows = read.book?.levels?.[0] ?? read.bids ?? [];
  const askRows = read.book?.levels?.[1] ?? read.asks ?? [];
  const first = (row: unknown) => {
    if (!isRecord(row)) return null;
    const price = finiteNumber(row.price) ?? finiteNumber(row.px);
    const size = finiteNumber(row.remaining_base_amount) ?? finiteNumber(row.sz);
    return price !== null && price > 0 && size !== null && size > 0 ? { price, size } : null;
  };
  const bid = first(bidRows[0]);
  const ask = first(askRows[0]);
  return {
    bestBid: bid?.price ?? null,
    bestAsk: ask?.price ?? null,
    spreadBps: bid && ask && bid.price > 0 ? ((ask.price - bid.price) / bid.price) * 10_000 : null,
    topDepthNotionalUsd: (bid ?? ask) ? (bid ?? ask)!.price * (bid ?? ask)!.size : null,
  };
}

function candidateProvider(selection: PerpCandidateSelection): string {
  if (selection.kind === 'lighter') return 'lighter-orderbook-api';
  if (selection.kind === 'hyperliquid' || selection.kind === 'xyz') return 'hyperliquid-info-api';
  return 'aster-fapi';
}

function candidateOracleVerdict(status: PerpEvidenceStatus): string {
  if (status === 'VERIFIED') return 'SAFE';
  if (status === 'CONFLICT' || status === 'UNMAPPED') return 'DANGER';
  return 'UNAVAILABLE';
}

function candidateLimitations(
  selection: PerpCandidateSelection,
  status: PerpEvidenceStatus
): string[] {
  const hypeNote =
    selection.kind !== 'lighter' && selection.asset === 'HYPE'
      ? 'HYPE opens only with a fresh independent CoinGecko HYPE-USD reference; a missing, stale or venue-circular reference cannot support ALLOW. '
      : '';
  const xyzNote =
    selection.kind === 'xyz'
      ? 'xyz HIP-3 macro markets open only with a fresh independent public benchmark (CNBC index bar or front-month futures quote) and, for commodities, an exchange holiday calendar covering the local date; missing, stale, closed-session or conflicting references fail closed. '
      : '';
  const failureNote =
    status === 'VERIFIED'
      ? ''
      : `The perps adapter reported ${status}; critical inputs failed closed and ALLOW is withheld. `;
  return [
    `${hypeNote}${xyzNote}${failureNote}These candidate observations are evidence-v3 SOURCE_REPORTED until identity-bound replay is registered; the Telegram evidence gate downgrades ALLOW to CAUTION and escalates unavailable/stale/conflicting sources.`,
    'Variational, THORChain and HyperCore remain outside this perp allowlist.',
    'Size and margin are caller-declared, and this assessment does not construct, authorize or submit an order.',
  ];
}

function buildCandidatePerpAssessment(
  input: z.infer<typeof perps>,
  selection: PerpCandidateSelection,
  read: CandidatePerpRead
): Record<string, unknown> {
  const book = candidateBook(read);
  const provider = candidateProvider(selection);
  const asset = input.assetSymbol.toUpperCase();
  const verdict = read.allowEligible && read.decision === 'ALLOW' ? 'ALLOW' : read.decision;
  const oracle = candidateOracleVerdict(read.status);
  return {
    schema: 'insight.telegram-perps-readonly-assessment.v2',
    verdict,
    protocolId: input.protocolId,
    action: input.action,
    evaluatedAt: new Date().toISOString(),
    market: {
      assetSymbol: asset,
      marginAssetSymbol: input.marginAssetSymbol,
      marketId: read.marketId,
      parameterSource: provider,
      ...(selection.kind === 'lighter'
        ? { numericMarketId: selection.marketId, expectedAsset: selection.expectedAsset }
        : {}),
    },
    venue: {
      status: 'observed',
      provider,
      observedAt: read.observedAt,
      sourceFreshnessSeconds: read.freshnessSeconds,
      markPrice: finiteNumber(read.markPrice),
      indexPrice: finiteNumber(read.indexPrice),
      openInterest: finiteNumber(read.openInterest),
      bestBid: book.bestBid,
      bestAsk: book.bestAsk,
      spreadBps: book.spreadBps,
    },
    oracleChecks: {
      collateral: {
        verdict: oracle,
        status: read.status,
        provider: read.benchmark?.provider ?? null,
        marketId: read.marketId,
      },
      loan: { verdict: 'UNAVAILABLE', status: 'UNAVAILABLE', provider: null, marketId: null },
    },
    liquidity: {
      status: 'observed',
      source: provider,
      observedAt: read.observedAt,
      sourceFreshnessSeconds: read.freshnessSeconds,
      bestBid: book.bestBid,
      bestAsk: book.bestAsk,
      spreadBps: book.spreadBps,
      displayedTopDepthNotionalUsd: book.topDepthNotionalUsd,
    },
    sourceEvidence: [...read.sourceEvidence],
    scope: {
      venue: selection.kind,
      network: 'mainnet',
      protocolId: input.protocolId,
      ...(selection.kind === 'xyz' ? { dex: 'xyz' } : {}),
      marketId: read.marketId,
      marketIds:
        selection.kind === 'lighter' ? { [asset]: selection.marketId } : { [asset]: read.marketId },
      transactionAuthority: 'none',
      valuation: 'caller_declared_post_action_usd',
      evidenceStatus: read.status,
    },
    reasons: [...read.reasons],
    next: {
      execution: 'not_performed',
      priorSeal: 'Bind to an exact user-authorized order before execution.',
    },
    limitations: candidateLimitations(selection, read.status),
  };
}

function failClosedPerpAssessment(
  input: z.infer<typeof perps>,
  selection: PerpCandidateSelection,
  error: unknown
): Record<string, unknown> {
  const reason = error instanceof Error ? error.message : 'PERP_CANDIDATE_UNAVAILABLE';
  return {
    schema: 'insight.telegram-perps-readonly-assessment.v2',
    verdict: 'BLOCK',
    protocolId: input.protocolId,
    action: input.action,
    evaluatedAt: new Date().toISOString(),
    market: {
      assetSymbol: input.assetSymbol.toUpperCase(),
      marginAssetSymbol: input.marginAssetSymbol,
      marketId: null,
      parameterSource: candidateProvider(selection),
    },
    venue: { status: 'unavailable', provider: candidateProvider(selection), observedAt: null },
    oracleChecks: {
      collateral: { verdict: 'UNAVAILABLE', status: 'UNAVAILABLE' },
      loan: { verdict: 'UNAVAILABLE', status: 'UNAVAILABLE' },
    },
    scope: {
      venue: selection.kind,
      network: 'mainnet',
      protocolId: input.protocolId,
      marketId: null,
      transactionAuthority: 'none',
      evidenceStatus: 'UNAVAILABLE',
    },
    reasons: [`Candidate perp read failed closed: ${reason}`],
    limitations: [
      `Candidate perp read failed closed (${reason}); no source evidence was accepted and ALLOW is withheld.`,
      ...candidateLimitations(selection, 'UNAVAILABLE'),
    ],
  };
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

type KaminoPilotResult = Awaited<ReturnType<typeof collectSolanaKaminoPilotEvidence>>;

function buildLendingAssessmentLimitations({
  protocolId,
  aavePilot,
  aavePilotVerified,
  sparkPilot,
  sparkPilotVerified,
  kaminoPilot,
  accountRead,
}: {
  protocolId: z.infer<typeof lending>['protocolId'];
  aavePilot: AavePilotResult | null;
  aavePilotVerified: AavePilotResult | null;
  sparkPilot: SparkPilotResult | null;
  sparkPilotVerified: SparkPilotResult | null;
  kaminoPilot: KaminoPilotResult | null;
  accountRead: Record<string, unknown> | null;
}): string[] {
  return [
    ...aavePilotLimitations(
      protocolId,
      aavePilot === null ? 'unavailable' : aavePilotVerified ? 'verified' : 'replay_incomplete'
    ),
    ...sparkPilotLimitations(
      protocolId,
      sparkPilot === null ? 'unavailable' : sparkPilotVerified ? 'verified' : 'replay_incomplete'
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
  ];
}

export { applyTelegramEvidenceVerdictGate };

const MORPHO_BLUE_ETHEREUM_PROVIDER = 'morpho-blue-ethereum-rpc';

type MorphoBlueMarketRead = Awaited<ReturnType<typeof readMorphoBlueMarket>>;

function morphoBlueMarketRef(marketId: string): string {
  return `eip155:1/morpho-blue:${MORPHO_BLUE_DEPLOYMENTS[1].address.toLowerCase()}:${marketId.toLowerCase()}`;
}

function morphoBlueReadProblem(read: MorphoBlueMarketRead, marketId: string): string | null {
  if (read.chainId !== 1) return 'MORPHO_BLUE_CHAIN_MISMATCH';
  if (read.deployment.toLowerCase() !== MORPHO_BLUE_DEPLOYMENTS[1].address.toLowerCase())
    return 'MORPHO_BLUE_DEPLOYMENT_MISMATCH';
  if (read.marketId.toLowerCase() !== marketId.toLowerCase()) return 'MORPHO_BLUE_MARKET_MISMATCH';
  const observedMs = Date.parse(read.observedAt);
  const ageMs = Date.now() - observedMs;
  if (!Number.isFinite(observedMs) || ageMs < -30_000 || ageMs > 120_000)
    return 'MORPHO_BLUE_BLOCK_STALE';
  return null;
}

function buildMorphoBlueEthereumDecision(
  input: z.infer<typeof lending>,
  read: MorphoBlueMarketRead
): Record<string, unknown> {
  const marketRef = morphoBlueMarketRef(read.marketId);
  const rawPayload = JSON.stringify({
    chainId: read.chainId,
    deployment: read.deployment,
    marketId: read.marketId,
    blockNumber: read.blockNumber,
    blockHash: read.blockHash,
    observedAt: read.observedAt,
    loanToken: read.loanToken,
    collateralToken: read.collateralToken,
    oracle: read.oracle,
    irm: read.irm,
    lltvWad: read.lltvWad,
    state: read.state,
  });
  return {
    schema: 'insight.telegram-lending-readonly-assessment.v1',
    verdict: 'CAUTION',
    reasons: [
      'Morpho Blue market parameters and state were read at a pinned Ethereum block; oracle decoding and NAV verification are unavailable, so ALLOW is withheld.',
    ],
    market: {
      marketId: marketRef,
      parameterSource: MORPHO_BLUE_ETHEREUM_PROVIDER,
      collateralSymbol: input.collateralSymbol.toUpperCase(),
      loanSymbol: input.loanSymbol.toUpperCase(),
    },
    oracleChecks: {},
    scope: {
      chainId: 1,
      protocolRiskEnforcement: 'source_reported_market_state',
      transactionAuthority: 'none',
    },
    chainReadBlock: { number: read.blockNumber, hash: read.blockHash },
    sourceEvidence: [
      {
        kind: 'protocol_parameters',
        provider: MORPHO_BLUE_ETHEREUM_PROVIDER,
        retrievedAt: read.retrievedAt,
        observedAt: read.observedAt,
        source: {
          sourceType: 'evm_rpc',
          sourceId: MORPHO_BLUE_ETHEREUM_PROVIDER,
          endpoint: null,
          contractAddress: read.deployment,
          method: MORPHO_BLUE_MARKET_METHOD,
          schemaVersion: 'morpho-blue-market-v1',
          marketId: marketRef,
          assetIds: [
            `eip155:1/erc20:${read.loanToken.toLowerCase()}`,
            `eip155:1/erc20:${read.collateralToken.toLowerCase()}`,
          ],
        },
        rawPayload,
        payloadLocator: null,
        payloadDigest: keccak256(toBytes(rawPayload)),
        maxAgeSeconds: 120,
        verification: {
          method: 'none',
          status: 'not_attempted',
          reference: null,
          independent: false,
        },
      },
    ],
    limitations: [
      'Morpho Blue Ethereum candidate reads market parameters and state at one pinned block; oracle decoding and NAV verification are not implemented, so the oracle rows remain UNAVAILABLE and the verdict is capped at CAUTION. USD scenario values remain caller-declared.',
    ],
  };
}

function failClosedMorphoBlueEthereumDecision(
  input: z.infer<typeof lending>,
  error: unknown
): Record<string, unknown> {
  const reason = error instanceof Error ? error.message : 'MORPHO_BLUE_READ_FAILED';
  return {
    schema: 'insight.telegram-lending-readonly-assessment.v1',
    verdict: 'BLOCK',
    reasons: [`Morpho Blue market read failed closed: ${reason}`],
    market: {
      marketId: null,
      parameterSource: MORPHO_BLUE_ETHEREUM_PROVIDER,
      collateralSymbol: input.collateralSymbol.toUpperCase(),
      loanSymbol: input.loanSymbol.toUpperCase(),
    },
    oracleChecks: {},
    scope: {
      chainId: 1,
      protocolRiskEnforcement: 'source_reported_market_state',
      transactionAuthority: 'none',
    },
    limitations: [
      `Morpho Blue market read failed closed (${reason}); no source evidence was accepted and ALLOW is withheld.`,
    ],
  };
}

const JUPITER_LEND_PROVIDER = 'jupiter-lend-api';
const JUPITER_LEND_MAX_AGE_SECONDS = 900;

type JupiterEarnRead = Awaited<ReturnType<typeof readJupiterLendEarnMarket>>;
type JupiterBorrowRead = Awaited<ReturnType<typeof readJupiterBorrowMarket>>;

function jupiterLendApiKey(): string | null {
  return process.env.JUPITER_API_KEY?.trim() || null;
}

function jupiterObservedAt(timestamp: string | number | null, unit: 'seconds' | 'milliseconds') {
  if (timestamp === null) return null;
  const numeric = typeof timestamp === 'number' ? timestamp : Number(timestamp);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const observedMs = unit === 'seconds' ? numeric * 1_000 : numeric;
  if (!Number.isFinite(observedMs)) return null;
  const ageSeconds = (Date.now() - observedMs) / 1_000;
  if (ageSeconds < -30 || ageSeconds > JUPITER_LEND_MAX_AGE_SECONDS) return null;
  return new Date(observedMs).toISOString();
}

function jupiterSourceDescriptor(source: {
  endpoint: string;
  method: string;
  schemaVersion: string;
  marketId: string;
  assetIds: string[];
}) {
  return {
    sourceType: 'http_api' as const,
    sourceId: JUPITER_LEND_PROVIDER,
    endpoint: source.endpoint,
    contractAddress: null,
    method: source.method,
    schemaVersion: source.schemaVersion,
    marketId: source.marketId,
    assetIds: source.assetIds,
  };
}

function buildJupiterEarnDecision(input: z.infer<typeof lending>, read: JupiterEarnRead) {
  const market = jupiterLendEarnMarket(read.assetMint);
  if (!market || !input.assetMint) throw new Error('JUPITER_LEND_EARN_MARKET_MISMATCH');
  const observedAt = jupiterObservedAt(read.reserveLastUpdateTimestamp, 'seconds');
  if (!observedAt) throw new Error('JUPITER_LEND_EARN_TIMESTAMP_STALE');
  const marketId = `${JUPITER_LEND_CLUSTER}/jupiter-lend-earn:${input.assetMint}`;
  const rawPayload = JSON.stringify(read);
  return {
    schema: 'insight.telegram-lending-readonly-assessment.v1',
    verdict: 'CAUTION',
    reasons: [
      'Jupiter Lend Earn state was read from the provider API at a pinned reserve timestamp; the response is provider-reported and has no independent replay on the Telegram path, so ALLOW is withheld.',
    ],
    market: {
      marketId,
      parameterSource: JUPITER_LEND_PROVIDER,
      cluster: JUPITER_LEND_CLUSTER,
      market: 'earn',
      assetMint: input.assetMint,
      collateralSymbol: input.collateralSymbol.toUpperCase(),
      loanSymbol: input.loanSymbol.toUpperCase(),
    },
    oracleChecks: {},
    scope: {
      chainId: 0,
      protocolRiskEnforcement: 'source_reported_market_state',
      transactionAuthority: 'none',
    },
    sourceEvidence: [
      {
        kind: 'protocol_parameters',
        provider: JUPITER_LEND_PROVIDER,
        retrievedAt: read.retrievedAt,
        observedAt,
        source: jupiterSourceDescriptor({
          endpoint: JUPITER_LEND_EARN_ENDPOINT,
          method: `GET ${JUPITER_LEND_EARN_ENDPOINT} reserve ${market.marketId} on Solana ${JUPITER_LEND_CLUSTER}`,
          schemaVersion: 'jupiter-lend-earn-v1',
          marketId,
          assetIds: [
            `solana:${JUPITER_LEND_CLUSTER}/token:${read.assetMint}`,
            `solana:${JUPITER_LEND_CLUSTER}/token:${read.shareMint}`,
          ],
        }),
        rawPayload,
        payloadLocator: null,
        payloadDigest: keccak256(toBytes(rawPayload)),
        maxAgeSeconds: JUPITER_LEND_MAX_AGE_SECONDS,
        verification: {
          method: 'api_payload_replay',
          status: 'not_attempted',
          reference: null,
          independent: false,
        },
      },
    ],
    limitations: [
      'Jupiter Lend Earn is admitted as a source-reported candidate: the endpoint, reserve ID, asset/share mints and provider timestamp are bound into evidence v3, but the Telegram verifier does not re-call the API and there is no independent NAV or share-price proof. ALLOW is withheld.',
      'USD scenario values remain caller-declared; the provider-reported supply rate and total assets are not treated as verified valuation.',
    ],
  };
}

function buildJupiterBorrowDecision(input: z.infer<typeof lending>, read: JupiterBorrowRead) {
  const vault = jupiterLendBorrowMarket(input.vaultId ?? '');
  if (!vault || !input.vaultId || read.vaultId !== vault.vaultId)
    throw new Error('JUPITER_LEND_BORROW_MARKET_MISMATCH');
  const observedAt = jupiterObservedAt(read.oracleTimestampRaw, 'milliseconds');
  if (!observedAt) throw new Error('JUPITER_LEND_BORROW_TIMESTAMP_STALE');
  const marketId = `${JUPITER_LEND_CLUSTER}/jupiter-lend-borrow:${read.market}:${input.vaultId}`;
  const rawPayload = JSON.stringify(read);
  return {
    schema: 'insight.telegram-lending-readonly-assessment.v1',
    verdict: 'CAUTION',
    reasons: [
      'Jupiter Lend Borrow vault state was read from the provider API at a pinned oracle timestamp; the response is provider-reported and has no independent replay or liquidation-engine proof on the Telegram path, so ALLOW is withheld.',
    ],
    market: {
      marketId,
      parameterSource: JUPITER_LEND_PROVIDER,
      cluster: JUPITER_LEND_CLUSTER,
      market: read.market,
      vaultId: input.vaultId,
      vaultAddress: read.vaultAddress,
      collateralSymbol: input.collateralSymbol.toUpperCase(),
      loanSymbol: input.loanSymbol.toUpperCase(),
    },
    oracleChecks: {},
    scope: {
      chainId: 0,
      protocolRiskEnforcement: 'source_reported_market_state',
      transactionAuthority: 'none',
    },
    sourceEvidence: [
      {
        kind: 'protocol_parameters',
        provider: JUPITER_LEND_PROVIDER,
        retrievedAt: read.retrievedAt,
        observedAt,
        source: jupiterSourceDescriptor({
          endpoint: `${JUPITER_LEND_BORROW_ENDPOINT}?market=${read.market}`,
          method: `GET ${JUPITER_LEND_BORROW_ENDPOINT}?market=${read.market} vault ${input.vaultId} on Solana ${JUPITER_LEND_CLUSTER}`,
          schemaVersion: 'jupiter-lend-borrow-v1',
          marketId,
          assetIds: [
            `solana:${JUPITER_LEND_CLUSTER}/token:${read.collateral.address}`,
            `solana:${JUPITER_LEND_CLUSTER}/token:${read.debt.address}`,
          ],
        }),
        rawPayload,
        payloadLocator: null,
        payloadDigest: keccak256(toBytes(rawPayload)),
        maxAgeSeconds: JUPITER_LEND_MAX_AGE_SECONDS,
        verification: {
          method: 'api_payload_replay',
          status: 'not_attempted',
          reference: null,
          independent: false,
        },
      },
    ],
    limitations: [
      'Jupiter Lend Borrow is admitted as a source-reported candidate: the endpoint, market, vault ID, collateral/debt mints and provider oracle timestamp are bound into evidence v3, but the Telegram verifier does not re-call the API and there is no independent price or liquidation validation. ALLOW is withheld.',
      'USD scenario values remain caller-declared; collateral factor and liquidation threshold retain provider units.',
    ],
  };
}

function failClosedJupiterDecision(
  input: z.infer<typeof lending>,
  reason: string
): Record<string, unknown> {
  const isEarn = input.protocolId === 'jupiter-lend-earn-solana';
  return {
    schema: 'insight.telegram-lending-readonly-assessment.v1',
    verdict: 'BLOCK',
    reasons: [`Jupiter Lend read failed closed: ${reason}`],
    market: {
      marketId: null,
      parameterSource: JUPITER_LEND_PROVIDER,
      cluster: JUPITER_LEND_CLUSTER,
      market: isEarn ? 'earn' : 'main',
      ...(input.assetMint ? { assetMint: input.assetMint } : {}),
      ...(input.vaultId ? { vaultId: input.vaultId } : {}),
      collateralSymbol: input.collateralSymbol.toUpperCase(),
      loanSymbol: input.loanSymbol.toUpperCase(),
    },
    oracleChecks: {},
    scope: {
      chainId: 0,
      protocolRiskEnforcement: 'source_reported_market_state',
      transactionAuthority: 'none',
    },
    limitations: [
      `Jupiter Lend read failed closed (${reason}); no source evidence was accepted and ALLOW is withheld.`,
    ],
  };
}

type HypercoreEarnHttpRead = Awaited<ReturnType<typeof readHypercoreNamedReserve>>;
type HypercoreEarnEvmRead = Awaited<ReturnType<typeof readHypercoreReserveAtPinnedBlock>>;

function isHypercoreEarnProtocol(input: z.infer<typeof lending>): boolean {
  return input.protocolId === 'hypercore-earn';
}

function withinTolerance(observed: number, reported: string, tolerancePct: number): boolean {
  const expected = Number(reported);
  return (
    Number.isFinite(observed) &&
    Number.isFinite(expected) &&
    expected > 0 &&
    Math.abs(observed - expected) / expected <= tolerancePct / 100
  );
}

async function readHypercoreEarnForAssessment(input: z.infer<typeof lending>): Promise<{
  http: HypercoreEarnHttpRead | null;
  evm: HypercoreEarnEvmRead | null;
  error: string | null;
}> {
  const asset = input.assetMint ? parseHypercoreEarnAssetRef(input.assetMint) : null;
  if (!asset || !input.tokenIndex)
    return { http: null, evm: null, error: 'HYPERCORE_ASSET_UNMAPPED' };
  try {
    const http = await readHypercoreNamedReserve(asset);
    if (http.tokenIndex.toString() !== input.tokenIndex) {
      throw new Error('HYPERCORE_TOKEN_INDEX_MISMATCH');
    }
    const evm = await readHypercoreReserveAtPinnedBlock(http.tokenIndex);
    const ageSeconds = (Date.now() - Date.parse(evm.blockTimestamp)) / 1_000;
    if (!Number.isFinite(ageSeconds) || ageSeconds < -30 || ageSeconds > 120) {
      throw new Error('HYPERCORE_BLOCK_STALE');
    }
    const reportedLtvBps = Math.round(Number(http.ltv) * 10_000);
    if (!Number.isFinite(reportedLtvBps) || evm.ltvBps !== reportedLtvBps.toString()) {
      throw new Error('HYPERCORE_LTV_MISMATCH');
    }
    if (!withinTolerance(Number(evm.oraclePxRaw) / 1_000_000, http.oraclePx, 2)) {
      throw new Error('HYPERCORE_ORACLE_MISMATCH');
    }
    if (
      !withinTolerance(Number(evm.totalSuppliedRaw) / HYPERCORE_AMOUNT_SCALE, http.totalSupplied, 2)
    ) {
      throw new Error('HYPERCORE_SUPPLY_MISMATCH');
    }
    return { http, evm, error: null };
  } catch (error) {
    return {
      http: null,
      evm: null,
      error: error instanceof Error ? error.message : 'HYPERCORE_READ_FAILED',
    };
  }
}

function buildHypercoreEarnDecision(
  input: z.infer<typeof lending>,
  http: HypercoreEarnHttpRead,
  evm: HypercoreEarnEvmRead
): Record<string, unknown> {
  const asset = input.assetMint ? parseHypercoreEarnAssetRef(input.assetMint) : null;
  if (!asset || !input.tokenIndex) throw new Error('HYPERCORE_ASSET_UNMAPPED');
  const marketId = `hypercore:${HYPERCORE_L1_CLUSTER}/earn:${asset}:${input.tokenIndex}`;
  const assetId = `hypercore:${HYPERCORE_L1_CLUSTER}/token:${input.tokenIndex}:${asset}`;
  const rawPayload = JSON.stringify({
    chainId: evm.chainId,
    tokenIndex: evm.tokenIndex,
    precompile: evm.precompile,
    blockNumber: evm.blockNumber,
    blockHash: evm.blockHash,
    blockTimestamp: evm.blockTimestamp,
    reserve: {
      borrowYearlyRateBps: evm.borrowYearlyRateBps,
      supplyYearlyRateBps: evm.supplyYearlyRateBps,
      balanceRaw: evm.balanceRaw,
      utilizationBps: evm.utilizationBps,
      oraclePxRaw: evm.oraclePxRaw,
      ltvBps: evm.ltvBps,
      totalSuppliedRaw: evm.totalSuppliedRaw,
      totalBorrowedRaw: evm.totalBorrowedRaw,
    },
    infoApi: {
      tokenName: http.tokenName,
      oraclePx: http.oraclePx,
      ltv: http.ltv,
      totalSupplied: http.totalSupplied,
    },
  });
  return {
    schema: 'insight.telegram-lending-readonly-assessment.v1',
    verdict: 'CAUTION',
    reasons: [
      'HyperCore native reserve state was cross-checked between the production L1 read precompile at a pinned HyperEVM block and the public Info API; no independent benchmark or redemption proof is available, so ALLOW is withheld.',
    ],
    market: {
      marketId,
      parameterSource: 'hypercore-l1-read-precompile',
      cluster: HYPERCORE_L1_CLUSTER,
      market: HYPERCORE_EARN_MARKET,
      tokenIndex: input.tokenIndex,
      asset,
      collateralSymbol: asset,
      loanSymbol: asset,
    },
    oracleChecks: {},
    scope: {
      chainId: HYPERCORE_CHAIN_ID,
      protocolRiskEnforcement: 'chain_state_replay_cross_check',
      transactionAuthority: 'none',
    },
    chainReadBlock: { number: evm.blockNumber, hash: evm.blockHash },
    sourceEvidence: [
      {
        kind: 'protocol_parameters',
        provider: 'hypercore-l1-read-precompile',
        retrievedAt: evm.retrievedAt,
        observedAt: evm.blockTimestamp,
        source: {
          sourceType: 'evm_rpc',
          sourceId: 'hypercore-l1-read-precompile',
          endpoint: null,
          contractAddress: evm.precompile,
          method: evm.method,
          schemaVersion: evm.schemaVersion,
          marketId,
          assetIds: [assetId],
        },
        rawPayload,
        payloadLocator: null,
        payloadDigest: keccak256(toBytes(rawPayload)),
        maxAgeSeconds: 120,
        verification: {
          method: 'chain_state_replay',
          status: 'passed',
          reference: HYPERCORE_L1_READ.borrowLendReserveState,
          independent: false,
        },
      },
    ],
    limitations: [
      'HyperCore Earn state is bound to a pinned HyperEVM block and cross-checked with the public Info API. The production L1 read precompile was confirmed live, but there is no independent benchmark, share-price proof or redemption guarantee; USD scenario values remain caller-declared.',
      'The Info API reserve response has no provider timestamp, so the block timestamp is used as the observed time and the cross-check is disclosed rather than treated as an independent source.',
    ],
  };
}

function failClosedHypercoreDecision(
  input: z.infer<typeof lending>,
  reason: string
): Record<string, unknown> {
  return {
    schema: 'insight.telegram-lending-readonly-assessment.v1',
    verdict: 'BLOCK',
    reasons: [`HyperCore Earn read failed closed: ${reason}`],
    market: {
      marketId: null,
      parameterSource: 'hypercore-l1-read-precompile',
      cluster: HYPERCORE_L1_CLUSTER,
      market: HYPERCORE_EARN_MARKET,
      ...(input.assetMint ? { assetMint: input.assetMint } : {}),
      ...(input.tokenIndex ? { tokenIndex: input.tokenIndex } : {}),
      collateralSymbol: input.collateralSymbol.toUpperCase(),
      loanSymbol: input.loanSymbol.toUpperCase(),
    },
    oracleChecks: {},
    scope: {
      chainId: HYPERCORE_CHAIN_ID,
      protocolRiskEnforcement: 'chain_state_replay_cross_check',
      transactionAuthority: 'none',
    },
    limitations: [
      `HyperCore Earn read failed closed (${reason}); no source evidence was accepted and ALLOW is withheld.`,
    ],
  };
}

function isJupiterLendProtocol(input: z.infer<typeof lending>): boolean {
  return (
    input.protocolId === 'jupiter-lend-earn-solana' ||
    input.protocolId === 'jupiter-lend-borrow-solana'
  );
}

async function readJupiterForAssessment(input: z.infer<typeof lending>): Promise<{
  read: JupiterEarnRead | JupiterBorrowRead | null;
  error: string | null;
}> {
  const apiKey = jupiterLendApiKey();
  if (!apiKey) return { read: null, error: 'JUPITER_API_KEY_MISSING' };
  try {
    if (input.protocolId === 'jupiter-lend-earn-solana' && input.assetMint) {
      return { read: await readJupiterLendEarnMarket(input.assetMint, apiKey), error: null };
    }
    if (input.protocolId === 'jupiter-lend-borrow-solana' && input.vaultId) {
      const vault = jupiterLendBorrowMarket(input.vaultId);
      if (!vault) throw new Error('JUPITER_LEND_BORROW_MARKET_UNMAPPED');
      return {
        read: await readJupiterBorrowMarket(
          {
            market: vault.market,
            vaultId: vault.vaultId,
            collateralMint: vault.collateralMint,
            debtMint: vault.debtMint,
          },
          apiKey
        ),
        error: null,
      };
    }
    throw new Error('JUPITER_LEND_MARKET_UNMAPPED');
  } catch (error) {
    return {
      read: null,
      error: error instanceof Error ? error.message : 'JUPITER_LEND_READ_FAILED',
    };
  }
}

function buildJupiterLendDecision(
  input: z.infer<typeof lending>,
  read: JupiterEarnRead | JupiterBorrowRead | null,
  readError: string | null
): Record<string, unknown> {
  if (!read) return failClosedJupiterDecision(input, readError ?? 'JUPITER_LEND_READ_UNAVAILABLE');
  try {
    return input.protocolId === 'jupiter-lend-earn-solana'
      ? buildJupiterEarnDecision(input, read as JupiterEarnRead)
      : buildJupiterBorrowDecision(input, read as JupiterBorrowRead);
  } catch (error) {
    return failClosedJupiterDecision(
      input,
      error instanceof Error ? error.message : 'JUPITER_LEND_READ_INVALID'
    );
  }
}

async function readMorphoForAssessment(input: z.infer<typeof lending>) {
  let read: MorphoBlueMarketRead | null = null;
  let error: unknown = null;
  if (input.protocolId === 'morpho-blue-ethereum' && input.marketId) {
    try {
      const candidate = await readMorphoBlueMarket(1, input.marketId as Hex);
      const problem = morphoBlueReadProblem(candidate, input.marketId);
      if (problem) error = new Error(problem);
      else read = candidate;
    } catch (readError) {
      error = readError;
    }
  }
  return { read, error };
}

async function collectLendingPilots(input: z.infer<typeof lending>) {
  const kaminoPilot =
    input.protocolId === 'kamino-lend-main-usdc'
      ? await collectSolanaKaminoPilotEvidence(input.collateralValueUsd)
      : null;
  const aavePilot = await collectAavePilotForAssessment(input.protocolId === 'aave-v3-ethereum');
  const sparkPilot = await collectSparkPilotForAssessment(
    input.protocolId === 'spark-lend-ethereum'
  );
  return {
    kaminoPilot,
    aavePilot,
    sparkPilot,
    aavePilotVerified: aavePilotReplayPassed(aavePilot) ? aavePilot : null,
    sparkPilotVerified: sparkPilotReplayPassed(sparkPilot) ? sparkPilot : null,
  };
}

async function resolveChainBlock(chainId: number, hasLocalRead: boolean): Promise<string | null> {
  if (hasLocalRead) return null;
  try {
    return (await getBlockNumber(chainId)).toString();
  } catch {
    return null;
  }
}

async function evaluateLendingScenario(input: z.infer<typeof lending>, chainId: number) {
  const jupiter = isJupiterLendProtocol(input)
    ? await readJupiterForAssessment(input)
    : { read: null, error: null };
  const jupiterRead = jupiter.read;
  const hypercore = isHypercoreEarnProtocol(input)
    ? await readHypercoreEarnForAssessment(input)
    : { http: null, evm: null, error: null };
  const morpho = await readMorphoForAssessment(input);
  const morphoBlueRead = morpho.read;
  const morphoBlueError = morpho.error;
  const pilots = await collectLendingPilots(input);
  const { kaminoPilot, aavePilot, sparkPilot, aavePilotVerified, sparkPilotVerified } = pilots;
  const hasLocalRead = Boolean(
    aavePilot || sparkPilot || kaminoPilot || morphoBlueRead || jupiterRead || hypercore.evm
  );
  let startBlock =
    kaminoPilot?.chainReadWindow.startBlock ??
    aavePilot?.chain.blockNumber ??
    sparkPilot?.chain.blockNumber ??
    morphoBlueRead?.blockNumber ??
    hypercore.evm?.blockNumber ??
    null;
  startBlock = (await resolveChainBlock(chainId, hasLocalRead)) ?? startBlock;

  const { chainId: _declaredChainId, accountAddress: _accountAddress, ...guardInput } = input;
  let decision: object;
  if (isHypercoreEarnProtocol(input)) {
    decision =
      hypercore.http && hypercore.evm
        ? buildHypercoreEarnDecision(input, hypercore.http, hypercore.evm)
        : failClosedHypercoreDecision(input, hypercore.error ?? 'HYPERCORE_READ_UNAVAILABLE');
  } else if (isJupiterLendProtocol(input)) {
    decision = buildJupiterLendDecision(input, jupiterRead, jupiter.error);
  } else if (input.protocolId === 'morpho-blue-ethereum') {
    decision = morphoBlueRead
      ? buildMorphoBlueEthereumDecision(input, morphoBlueRead)
      : failClosedMorphoBlueEthereumDecision(input, morphoBlueError);
  } else if (kaminoPilot) {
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
    morphoBlueRead?.blockNumber ??
    hypercore.evm?.blockNumber ??
    null;
  endBlock = (await resolveChainBlock(chainId, hasLocalRead)) ?? endBlock;

  const decisionRecord: Record<string, unknown> = isRecord(decision) ? decision : {};
  if (!Array.isArray(decisionRecord.sourceEvidence)) {
    const genericEvidence = buildGenericBaseLendingSourceEvidence({
      input,
      assessment: decisionRecord,
    });
    if (genericEvidence) decisionRecord.sourceEvidence = genericEvidence;
  }

  return {
    aavePilot,
    aavePilotVerified,
    sparkPilot,
    sparkPilotVerified,
    kaminoPilot,
    startBlock,
    endBlock,
    decisionRecord,
  };
}

export async function createTelegramScenarioAssessment(raw: unknown) {
  const request = TelegramScenarioInputSchema.parse(raw);
  const safeRequest = publicScenarioRequest(request);
  const assessmentStartedAtMs = Date.now();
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
      // The Aave V3 UiPoolDataProvider reverts (panic 0x32) on the zero address.
      // The zero address can never hold a position, so report an empty observed
      // read rather than mislabeling it as a reader outage.
      if (/^0x0{40}$/.test(input.accountAddress)) {
        accountRead = {
          status: 'observed',
          readAt: new Date().toISOString(),
          addressHash: keccak256(toBytes(input.accountAddress.toLowerCase())),
          protocolId: input.protocolId,
          collaterals: [],
          borrows: [],
          skippedAssets: 0,
          zeroAddress: true,
        };
      } else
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
        ...(Array.isArray(decisionRecord.limitations) ? decisionRecord.limitations : []),
        ...buildLendingAssessmentLimitations({
          protocolId: input.protocolId,
          aavePilot,
          aavePilotVerified,
          sparkPilot,
          sparkPilotVerified,
          kaminoPilot,
          accountRead,
        }),
      ],
    };
  } else if (request.scenario === 'hyperliquid_perps') {
    const input = request.input;
    const { accountAddress: _accountAddress, ...guardInput } = input;
    const candidate = selectPerpCandidate(input);
    let decision: object;
    if (candidate) {
      try {
        decision = buildCandidatePerpAssessment(
          input,
          candidate,
          await readCandidatePerpMarket(candidate)
        );
      } catch (error) {
        decision = failClosedPerpAssessment(input, candidate, error);
      }
    } else {
      decision =
        input.protocolId === 'hyperliquid-perps-mainnet'
          ? await assessHyperliquidPerpGuard(
              guardInput as Parameters<typeof assessHyperliquidPerpGuard>[0]
            )
          : input.protocolId === HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID
            ? await assessHyperliquidHip3PerpGuard(
                guardInput as Parameters<typeof assessHyperliquidHip3PerpGuard>[0]
              )
            : await assessBnbPerpGuard(guardInput as Parameters<typeof assessBnbPerpGuard>[0]);
    }
    const decisionRecord = isRecord(decision) ? decision : {};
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
      scope: {
        ...(isRecord(decisionRecord.scope) ? decisionRecord.scope : {}),
        protocolId: input.protocolId,
        transactionAuthority: 'none',
      },
      limitations: [
        ...(Array.isArray(decisionRecord.limitations) ? decisionRecord.limitations : []),
        input.accountAddress
          ? `A temporary public account read was requested for ${input.protocolId}${input.dex ? ` (${input.dex})` : ''}; the address is not persisted. The proposed size and margin remain caller-declared, and this does not predict the venue liquidation engine.`
          : 'This reads venue and oracle evidence, but not your wallet or open positions. Size and margin are your estimates; it does not predict the venue liquidation engine.',
        'This report does not construct, authorize, or submit an order. Any separate venue interaction happens outside this assessment.',
        ...(input.protocolId === HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID
          ? [
              'The deployer halt state is not independently verified by the available HIP-3 Info response; verify operational status with the DEX before acting.',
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
  const evidenceGate = evaluateTelegramEvidenceVerdictGate(
    insightVerdict,
    evidenceReview,
    request.scenario,
    {
      sourceReportedCautionAllowed: telegramSourceReportedCautionAllowed(
        request.scenario,
        request.scenario === 'dex_swap'
          ? (request.input as { profileId?: string }).profileId
          : (request.input as { protocolId?: string }).protocolId
      ),
    }
  );
  const evidenceGatedVerdict = evidenceGate.verdict;
  assessment = {
    ...assessment,
    limitations: [
      ...(Array.isArray(assessment.limitations) ? assessment.limitations : []),
      ...(evidenceGate.reason ? [evidenceGate.reason] : []),
    ],
  };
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
  assessment = enrichAssessmentWithDimensions({
    scenario: request.scenario as MarketScenario,
    input: normalizedInput,
    assessment,
    evidenceReview,
    evidenceGate,
    startedAtMs: assessmentStartedAtMs,
  });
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
