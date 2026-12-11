import { hashTypedData, keccak256, toBytes } from 'viem';
import { z } from 'zod';

import { getAttesterAccount } from '@/lib/attestations/attesterAccount';
import { buildKeyRegistryConfig, trustedAttesterEntry } from '@/lib/attestations/keyRegistryConfig';
import {
  HYPERLIQUID_HIP3_MAX_NOTIONAL_USD,
  HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID,
  HYPERLIQUID_HIP3_REVIEWED_MARKETS,
} from '@/lib/dex/hyperliquidHip3Profiles';
import {
  createTelegramDexAssessment,
  TelegramDexAssessmentInputSchema,
} from '@/lib/dex/telegramDexAssessment';
import { BaseLendingProtocolIdSchema } from '@/lib/lending/baseLendingAction';
import { assessBaseLendingGuard } from '@/lib/lending/baseLendingGuard';
import { assessHyperEvmLendingGuard } from '@/lib/lending/hyperEvmLendingGuard';
import { HYPEREVM_CHAIN_ID } from '@/lib/lending/hyperEvmLendingProtocols';
import { assessMultichainEvmLendingGuard } from '@/lib/lending/multichainEvmLendingGuard';
import { lendingProtocolChainId } from '@/lib/lending/multichainEvmLendingProtocols';
import {
  assessBasePerpGuard,
  SYNTHETIX_PERPS_V3_BASE_PROTOCOL_ID,
} from '@/lib/perps/basePerpGuard';
import { fetchBasePerpLiquidityEvidence } from '@/lib/perps/basePerpLiquidityEvidence';
import { assessBnbPerpGuard, BNB_PERP_GUARD_ASTER_PROTOCOL_ID } from '@/lib/perps/bnbPerpGuard';
import { assessHyperliquidHip3PerpGuard } from '@/lib/perps/hyperliquidHip3Guard';
import { assessHyperliquidPerpGuard } from '@/lib/perps/hyperliquidPerpGuard';
import { importPosition } from '@/lib/protocols/importer';
import { getBlockNumber } from '@/lib/protocols/importer/rpcClient';
import { getProtocolById } from '@/lib/protocols/protocolRegistry';
import { createTelegramAssessmentEvidenceContract } from '@/lib/telegram/evidence-contract';
import {
  evaluateTelegramPreTradeCallerPolicy,
  TelegramPreTradeCallerPolicySchema,
} from '@/lib/telegram/telegramPreTradeSchema';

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
  'hyperlend-core-hyperevm',
] as const;
const BASE_LENDING_PROTOCOLS = new Set(BaseLendingProtocolIdSchema.options);
const TELEGRAM_PUBLIC_POSITION_READ_PROTOCOLS = new Set([
  'aave-v3-base',
  'aave-v3-polygon',
  'aave-v3-arbitrum',
  'compound-v3-base',
  'compound-v3-arbitrum',
  'morpho-blue-base',
  'venus-core-bnb',
]);
const POSITION_IMPORT_PROTOCOL_ID: Record<string, string> = { 'venus-core-bnb': 'venus-bnb-chain' };
function expectedLendingChainId(protocolId: (typeof TELEGRAM_LENDING_PROTOCOL_IDS)[number]) {
  if (BASE_LENDING_PROTOCOLS.has(protocolId as never)) return 8453;
  if (protocolId === 'hyperlend-core-hyperevm') return HYPEREVM_CHAIN_ID;
  return lendingProtocolChainId(protocolId as Parameters<typeof lendingProtocolChainId>[0]);
}

const lending = z
  .object({
    chainId: z
      .union([z.literal(56), z.literal(137), z.literal(42161), z.literal(8453), z.literal(999)])
      .optional(),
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
    if (input.accountAddress && !TELEGRAM_PUBLIC_POSITION_READ_PROTOCOLS.has(input.protocolId)) {
      context.addIssue({
        code: 'custom',
        path: ['accountAddress'],
        message:
          'This Telegram route has no configured public position importer for the selected deployment',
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
      HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID,
      SYNTHETIX_PERPS_V3_BASE_PROTOCOL_ID,
      BNB_PERP_GUARD_ASTER_PROTOCOL_ID,
    ]),
    dex: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_.-]{0,31}$/)
      .optional(),
    accountAddress: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/)
      .optional(),
    action: z.enum(['open_long', 'open_short']),
    assetSymbol: z.string().regex(/^[A-Za-z][A-Za-z0-9.-]{0,15}$/),
    marginAssetSymbol: z.enum(['USDC', 'USDT']),
    sizeUsd: z.number().finite().positive().max(1_000_000_000_000),
    marginValueUsd: z.number().finite().positive().max(1_000_000_000_000),
  })
  .strict()
  .superRefine((input, context) => {
    if (
      input.accountAddress &&
      ![
        'hyperliquid-perps-mainnet',
        HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID,
        BNB_PERP_GUARD_ASTER_PROTOCOL_ID,
      ].includes(input.protocolId)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['accountAddress'],
        message: 'Public account reads are supported only for Hyperliquid and Aster',
      });
    }
    const supportedAssets: Record<string, readonly string[]> = {
      'hyperliquid-perps-mainnet': ['BTC', 'ETH'],
      [HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID]: Object.keys(HYPERLIQUID_HIP3_REVIEWED_MARKETS).map(
        (market) => market.split(':')[1]!
      ),
      [SYNTHETIX_PERPS_V3_BASE_PROTOCOL_ID]: ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'PEPE'],
      [BNB_PERP_GUARD_ASTER_PROTOCOL_ID]: ['BTC', 'ETH'],
    };
    if (!supportedAssets[input.protocolId]?.includes(input.assetSymbol.toUpperCase())) {
      context.addIssue({
        code: 'custom',
        path: ['assetSymbol'],
        message: 'Asset is not in the reviewed market set',
      });
    }
    const expectedMargin = input.protocolId === BNB_PERP_GUARD_ASTER_PROTOCOL_ID ? 'USDT' : 'USDC';
    if (input.marginAssetSymbol !== expectedMargin) {
      context.addIssue({
        code: 'custom',
        path: ['marginAssetSymbol'],
        message: 'Margin asset does not match venue',
      });
    }
    if (
      (input.protocolId === HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID &&
        (input.dex !== 'xyz' ||
          input.sizeUsd > HYPERLIQUID_HIP3_MAX_NOTIONAL_USD ||
          input.marginValueUsd > HYPERLIQUID_HIP3_MAX_NOTIONAL_USD)) ||
      (input.protocolId !== HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID && input.dex !== undefined)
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

export async function createTelegramScenarioAssessment(raw: unknown) {
  const request = TelegramScenarioInputSchema.parse(raw);
  const safeRequest = publicScenarioRequest(request);
  let assessment: Record<string, unknown>;
  if (request.scenario === 'base_lending') {
    const input = request.input;
    const chainId = input.chainId ?? 8453;
    let startBlock: string | null = null;
    try {
      startBlock = (await getBlockNumber(chainId)).toString();
    } catch {
      // The guard still performs its own fail-closed source checks. Keep the
      // missing snapshot boundary explicit in the signed provenance contract.
    }
    const { chainId: _declaredChainId, accountAddress: _accountAddress, ...guardInput } = input;
    const decision = BASE_LENDING_PROTOCOLS.has(input.protocolId as never)
      ? await assessBaseLendingGuard(guardInput as Parameters<typeof assessBaseLendingGuard>[0])
      : input.protocolId === 'hyperlend-core-hyperevm'
        ? await assessHyperEvmLendingGuard(
            guardInput as Parameters<typeof assessHyperEvmLendingGuard>[0]
          )
        : await assessMultichainEvmLendingGuard({ ...input, chainId } as Parameters<
            typeof assessMultichainEvmLendingGuard
          >[0]);
    let endBlock: string | null = null;
    try {
      endBlock = (await getBlockNumber(chainId)).toString();
    } catch {
      // Preserve a partial read window rather than imply a pinned snapshot.
    }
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
      ...decision,
      chainReadWindow: { chainId, startBlock, endBlock },
      ...(accountRead ? { accountRead } : {}),
      schema: 'insight.telegram-lending-readonly-assessment.v1',
      request: {
        ...safeRequest,
        input: { ...(safeRequest.input as Record<string, unknown>), chainId },
      },
      scope: {
        ...decision.scope,
        chainId,
        protocolId: input.protocolId,
        transactionAuthority: 'none',
      },
      limitations: [
        ...(accountRead?.status === 'observed'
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
          : input.protocolId === SYNTHETIX_PERPS_V3_BASE_PROTOCOL_ID
            ? await assessBasePerpGuard(guardInput as Parameters<typeof assessBasePerpGuard>[0], {
                fetchLiquidityEvidence: fetchBasePerpLiquidityEvidence,
              })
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
  if (request.callerPolicy) {
    const callerPolicyResult = evaluateTelegramPreTradeCallerPolicy(
      request.callerPolicy,
      request.scenario,
      { ...assessment, verdict: insightVerdict }
    );
    assessment = {
      ...assessment,
      insightVerdict,
      callerPolicyResult,
      verdict: callerPolicyResult.combinedVerdict,
    };
  }
  const verdict = assessment.verdict;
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
