import { hashTypedData, keccak256, toBytes } from 'viem';
import { z } from 'zod';

import { getAttesterAccount } from '@/lib/attestations/attesterAccount';
import { buildKeyRegistryConfig, trustedAttesterEntry } from '@/lib/attestations/keyRegistryConfig';
import { REVIEWED_AERODROME_SLIPSTREAM_PROFILE_IDS } from '@/lib/dex/aerodromeSlipstream';
import { getReviewedAerodromeSlipstreamPreTradeEvidence } from '@/lib/dex/preTradeAerodromeSlipstream';
import { getReviewedUniswapV3PreTradeEvidence } from '@/lib/dex/preTradeUniswapV3';
import { SOLANA_USDC, SOLANA_WRAPPED_SOL } from '@/lib/dex/solanaJupiterRoute';
import { quoteSolanaJupiterSwap } from '@/lib/dex/solanaJupiterSwap';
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
import { importPosition } from '@/lib/protocols/importer';
import { getBlockNumber } from '@/lib/protocols/importer/rpcClient';
import { getProtocolById } from '@/lib/protocols/protocolRegistry';
import { createTelegramAssessmentEvidenceContract } from '@/lib/telegram/evidence-contract';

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
      SYNTHETIX_PERPS_V3_BASE_PROTOCOL_ID,
      BNB_PERP_GUARD_ASTER_PROTOCOL_ID,
      MONAD_PERP_GUARD_PERPL_PROTOCOL_ID,
    ]),
    accountAddress: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/)
      .optional(),
    action: z.enum(['open_long', 'open_short']),
    assetSymbol: z.string().regex(/^[A-Za-z][A-Za-z0-9.-]{0,15}$/),
    marginAssetSymbol: z.enum(['USDC', 'USDT', 'AUSD']),
    sizeUsd: z.number().finite().positive().max(1_000_000_000_000),
    marginValueUsd: z.number().finite().positive().max(1_000_000_000_000),
  })
  .strict()
  .superRefine((input, context) => {
    if (
      input.accountAddress &&
      !['hyperliquid-perps-mainnet', BNB_PERP_GUARD_ASTER_PROTOCOL_ID].includes(input.protocolId)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['accountAddress'],
        message: 'Public account reads are supported only for Hyperliquid and Aster',
      });
    }
    const supportedAssets: Record<string, readonly string[]> = {
      'hyperliquid-perps-mainnet': ['BTC', 'ETH'],
      [SYNTHETIX_PERPS_V3_BASE_PROTOCOL_ID]: ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'PEPE'],
      [BNB_PERP_GUARD_ASTER_PROTOCOL_ID]: ['BTC', 'ETH'],
      [MONAD_PERP_GUARD_PERPL_PROTOCOL_ID]: ['BTC', 'ETH', 'SOL', 'MON'],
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
      ...REVIEWED_AERODROME_SLIPSTREAM_PROFILE_IDS,
      'base-weth-usdc',
      'base-uniswap-v3-weth-usdc-500',
      'base-pancakeswap-v3-usdc-usdt',
      'bnb-pancakeswap-v3-usdt-usdc',
      'bnb-pancakeswap-v3-usdt-wbnb',
      'monad-wmon-usdc',
      'hyperevm-hyperswap-v3-whype-usdc-500',
      'solana-jupiter-sol-usdc',
    ]),
    direction: z.enum(['token0-to-token1', 'token1-to-token0']),
    amountIn: z
      .string()
      .regex(/^(?:0\.(?:0*[1-9][0-9]*)|[1-9][0-9]*(?:\.[0-9]+)?)$/)
      .max(32),
    maxSlippageBps: z.number().int().min(0).max(1_000),
    deadlineUnixSeconds: z.number().int().positive(),
  })
  .strict()
  .superRefine((input, context) => {
    const now = Math.floor(Date.now() / 1_000);
    if (input.profileId === 'solana-jupiter-sol-usdc' && input.maxSlippageBps < 1) {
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
  });

export const TelegramScenarioInputSchema = z.discriminatedUnion('scenario', [
  z.object({ scenario: z.literal('base_lending'), input: lending }).strict(),
  z.object({ scenario: z.literal('hyperliquid_perps'), input: perps }).strict(),
  z.object({ scenario: z.literal('dex_swap'), input: dex }).strict(),
]);

function dexRoute(
  profileId: Exclude<z.infer<typeof dex>['profileId'], 'solana-jupiter-sol-usdc'>,
  forward: boolean
) {
  const aerodrome = profileId.startsWith('base-aerodrome-slipstream-');
  const [asset, destinationAsset, chainId] = profileId.includes('whype-usdc')
    ? [forward ? 'WHYPE' : 'USDC', forward ? 'USDC' : 'WHYPE', 999]
    : profileId.includes('weth-usdc')
      ? [forward ? 'WETH' : 'USDC', forward ? 'USDC' : 'WETH', 8453]
      : profileId === 'bnb-pancakeswap-v3-usdt-usdc'
        ? [forward ? 'USDT' : 'USDC', forward ? 'USDC' : 'USDT', 56]
        : profileId.includes('usdc-usdt')
          ? [forward ? 'USDC' : 'USDT', forward ? 'USDT' : 'USDC', 8453]
          : profileId.includes('usdt-wbnb')
            ? [forward ? 'USDT' : 'WBNB', forward ? 'WBNB' : 'USDT', 56]
            : [forward ? 'WMON' : 'USDC', forward ? 'USDC' : 'WMON', 143];
  return {
    venue: aerodrome
      ? ('aerodrome-slipstream' as const)
      : profileId.includes('hyperswap')
        ? ('hyperswap-v3' as const)
        : ('uniswap-v3-compatible' as const),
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rawAmountToDecimal(rawAmount: string, decimals: number): string {
  if (
    !/^\d+$/.test(rawAmount) ||
    !Number.isSafeInteger(decimals) ||
    decimals < 0 ||
    decimals > 18
  ) {
    throw new Error('SCENARIO_AMOUNT_INVALID');
  }
  if (decimals === 0) return rawAmount;
  const padded = rawAmount.padStart(decimals + 1, '0');
  const whole = padded.slice(0, -decimals);
  const fraction = padded.slice(-decimals).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

function publicScenarioRequest(
  request: z.infer<typeof TelegramScenarioInputSchema>
): Record<string, unknown> {
  const input = { ...request.input } as Record<string, unknown>;
  const accountAddress = input.accountAddress;
  delete input.accountAddress;
  if (typeof accountAddress === 'string')
    input.accountAddressHash = keccak256(toBytes(accountAddress.toLowerCase()));
  return { scenario: request.scenario, input };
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

async function readHyperliquidAccount(address: string): Promise<Record<string, unknown>> {
  try {
    const response = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ type: 'clearinghouseState', user: address }),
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
      readAt: new Date().toISOString(),
      addressHash: keccak256(toBytes(address.toLowerCase())),
      openPositionCount: positions.filter((position) => position.size !== 0).length,
      positions,
    };
  } catch {
    return {
      status: 'unavailable',
      provider: 'hyperliquid-info-api',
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
      : MONAD_LENDING_PROTOCOLS.has(input.protocolId as never)
        ? await assessMonadLendingGuard(guardInput as Parameters<typeof assessMonadLendingGuard>[0])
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
        : input.protocolId === SYNTHETIX_PERPS_V3_BASE_PROTOCOL_ID
          ? await assessBasePerpGuard(guardInput as Parameters<typeof assessBasePerpGuard>[0], {
              fetchLiquidityEvidence: fetchBasePerpLiquidityEvidence,
            })
          : input.protocolId === BNB_PERP_GUARD_ASTER_PROTOCOL_ID
            ? await assessBnbPerpGuard(guardInput as Parameters<typeof assessBnbPerpGuard>[0])
            : await assessMonadPerpGuard(guardInput as Parameters<typeof assessMonadPerpGuard>[0]);
    assessment = {
      ...decision,
      ...(input.accountAddress
        ? {
            accountRead:
              input.protocolId === 'hyperliquid-perps-mainnet'
                ? await readHyperliquidAccount(input.accountAddress)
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
          ? `A temporary public account read was requested for ${input.protocolId}; the address is not persisted. The proposed size and margin remain caller-declared, and this does not predict the venue liquidation engine.`
          : 'This reads venue and oracle evidence, but not your wallet or open positions. Size and margin are your estimates; it does not predict the venue liquidation engine.',
        'This report does not construct, authorize, or submit an order. Any separate venue interaction happens outside this assessment.',
      ],
    };
  } else {
    const profile = request.input.profileId;
    const forward = request.input.direction === 'token0-to-token1';
    if (profile === 'solana-jupiter-sol-usdc') {
      const quote = await quoteSolanaJupiterSwap(
        {
          inputMint: forward ? SOLANA_WRAPPED_SOL : SOLANA_USDC,
          outputMint: forward ? SOLANA_USDC : SOLANA_WRAPPED_SOL,
          amount: request.input.amountIn,
          slippageBps: request.input.maxSlippageBps,
          maxSlippageBps: request.input.maxSlippageBps,
          quoteTtlSeconds: 60,
        },
        { signal: AbortSignal.timeout(15_000) }
      );
      const sourceFreshnessSeconds = Math.max(
        0,
        (Date.now() - Date.parse(quote.quote.quotedAt)) / 1_000
      );
      if (!Number.isFinite(sourceFreshnessSeconds) || sourceFreshnessSeconds > 60) {
        throw new Error('SCENARIO_SOURCE_UNAVAILABLE');
      }
      assessment = {
        schema: 'insight.telegram-dex-readonly-assessment.v1',
        request: safeRequest,
        verdict: 'CAUTION',
        evaluatedAt: quote.quote.quotedAt,
        scope: {
          network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
          venue: 'jupiter',
          transactionAuthority: 'none',
          valuation: 'aggregator_quote_only',
        },
        market: {
          profileId: profile,
          market: forward ? 'SOL/USDC' : 'USDC/SOL',
          direction: request.input.direction,
        },
        quote: {
          amountIn: quote.quote.amountIn,
          estimatedAmountOut: quote.quote.amountOut,
          minimumAmountOut: rawAmountToDecimal(
            quote.quote.minimumOutRaw,
            quote.quote.outputDecimals
          ),
          amountOutRaw: quote.quote.amountOutRaw,
          minimumOutRaw: quote.quote.minimumOutRaw,
          priceImpactPct: quote.quote.priceImpactPct,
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
        transactionIntent: {
          maxSlippageBps: request.input.maxSlippageBps,
          deadlineUnixSeconds: request.input.deadlineUnixSeconds,
          recipientBinding: 'not_collected',
          execution: 'not_performed',
        },
        reasons: [
          'This is a current Jupiter route quote for the exact input amount. It is not a pool-state simulation or execution guarantee and does not construct, authorize, sign, or submit a swap.',
        ],
        next: { execution: 'not_performed' },
      };
    } else {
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
                ...(profile === 'base-uniswap-v3-weth-usdc-500' ||
                profile === 'hyperevm-hyperswap-v3-whype-usdc-500'
                  ? { profileId: profile }
                  : {}),
              },
              { signal: AbortSignal.timeout(15_000) }
            );
      if (evidence.profile !== profile || evidence.direction !== request.input.direction) {
        throw new Error('SCENARIO_INPUT_MISMATCH');
      }
      if (
        evidence.sourceFreshnessSeconds > 60 ||
        !Number.isFinite(evidence.twapDeviationBpsFromSpot)
      ) {
        throw new Error('SCENARIO_SOURCE_UNAVAILABLE');
      }
      assessment = {
        schema: 'insight.telegram-dex-readonly-assessment.v1',
        request: safeRequest,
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
        transactionIntent: {
          maxSlippageBps: request.input.maxSlippageBps,
          deadlineUnixSeconds: request.input.deadlineUnixSeconds,
          recipientBinding: 'not_collected',
          execution: 'not_performed',
        },
        priceIntegrity: {
          spotToken1PerToken0: evidence.spotToken1PerToken0,
          twapToken1PerToken0: evidence.twapToken1PerToken0,
          deviationBps: evidence.twapDeviationBpsFromSpot,
        },
        reasons: [
          'The signed assessment binds the reviewed route, input amount, maximum slippage, and expiry. It does not bind a recipient, construct wallet calls, authorize, sign, or submit a swap.',
        ],
        next: { execution: 'not_performed' },
      };
    }
  }

  const verdict = assessment.verdict;
  if (verdict !== 'ALLOW' && verdict !== 'CAUTION' && verdict !== 'BLOCK')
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
