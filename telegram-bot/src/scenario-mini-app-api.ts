import { hyperliquidHip3MarketProfile } from '../../src/lib/dex/hyperliquidHip3Profiles.ts';
import { parseHypercoreEarnAssetRef } from '../../src/lib/hypercore/hypercoreReviewedMarkets.ts';
import {
  jupiterLendBorrowMarket,
  jupiterLendEarnMarket,
} from '../../src/lib/lending/jupiterLendReviewedMarkets.ts';
import { SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID } from '../../src/lib/perps/synthetixMainnetConstants.ts';
import { isXyzMacroAsset } from '../../src/lib/perps/xyzMacroMarkets.ts';
import {
  getTelegramLendingProtocol,
  getTelegramPerpVenue,
  supportsTelegramLendingPositionRead,
  supportsTelegramPerpAccountRead,
} from '../../src/lib/telegram/scenario-capabilities.ts';
import {
  TELEGRAM_DEX_PROFILES,
  TELEGRAM_DEX_PROFILE_IDS,
  type TelegramDexProfileId,
} from '../../src/lib/telegram/scenario-profiles.ts';
import { TelegramPreTradeCallerPolicySchema } from '../../src/lib/telegram/telegramPreTradeSchema.ts';

type ScenarioPayload = {
  scenario: 'base_lending' | 'hyperliquid_perps' | 'dex_swap';
  request: Record<string, unknown>;
  accountReadRequested: boolean;
};

type ScenarioAccountAddressPayload = {
  token: string;
  accountAddress: string;
};

const DEX_PROFILES = new Set<string>(TELEGRAM_DEX_PROFILE_IDS);
const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const MORPHO_MARKET_ID = /^0x[a-fA-F0-9]{64}$/;
const SOLANA_MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const UINT = /^(?:0|[1-9][0-9]*)$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

function boundedAmount(value: unknown, allowZero = false): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= (allowZero ? 0 : Number.MIN_VALUE) &&
    value <= 1_000_000_000_000
  );
}

/** Parse the untrusted string sent through Telegram WebApp.sendData. */
// eslint-disable-next-line complexity -- Validate all Mini App scenario variants and reject unrecognized fields at the boundary.
export function parseScenarioMiniAppData(raw: unknown): ScenarioPayload | null {
  if (typeof raw !== 'string' || raw.length > 4_096) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isObject(parsed) ||
    parsed.type !== 'insight_telegram_scenario_v1' ||
    !isObject(parsed.input) ||
    (parsed.accountReadRequested !== undefined && typeof parsed.accountReadRequested !== 'boolean')
  )
    return null;
  const input = parsed.input;
  const accountReadRequested = parsed.accountReadRequested === true;
  const policyResult =
    parsed.callerPolicy === undefined
      ? null
      : TelegramPreTradeCallerPolicySchema.safeParse(parsed.callerPolicy);
  if (parsed.callerPolicy !== undefined && !policyResult?.success) return null;
  const callerPolicy = policyResult?.success ? policyResult.data : null;
  const envelopeKeys = [
    'type',
    'scenario',
    'input',
    ...(parsed.accountReadRequested !== undefined ? ['accountReadRequested'] : []),
    ...(parsed.callerPolicy !== undefined ? ['callerPolicy'] : []),
  ];

  if (parsed.scenario === 'base_lending') {
    const protocolId = typeof input.protocolId === 'string' ? input.protocolId : '';
    const protocol = getTelegramLendingProtocol(protocolId);
    const requiresMarketId = protocol?.ref === 'marketId';
    const requiresMarketAddress = protocol?.ref === 'marketAddress';
    const requiresAssetMint = protocol?.ref === 'assetMint';
    const requiresVaultId = protocol?.ref === 'vaultId';
    const isHypercoreEarn = protocolId === 'hypercore-earn';
    const requiresDolomite = protocol?.ref === 'dolomite';
    const expectedKeys = [
      'chainId',
      'protocolId',
      'action',
      'collateralSymbol',
      'loanSymbol',
      'collateralValueUsd',
      'debtValueUsd',
      ...(requiresMarketId ? ['marketId'] : []),
      ...(requiresMarketAddress ? ['marketAddress'] : []),
      ...(requiresAssetMint ? ['assetMint'] : []),
      ...(requiresVaultId ? ['vaultId'] : []),
      ...(isHypercoreEarn ? ['tokenIndex'] : []),
      ...(protocol?.collateralVaultRequiredForBorrow && input.action === 'borrow'
        ? ['collateralVaultAddress']
        : []),
      ...(requiresDolomite ? ['collateralMarketId', 'loanMarketId', 'accountNumber'] : []),
    ];
    if (
      !hasOnlyKeys(parsed, envelopeKeys) ||
      !hasOnlyKeys(input, expectedKeys) ||
      (callerPolicy !== null && callerPolicy.scenario !== 'base_lending') ||
      !protocol ||
      input.chainId !== protocol.chainId ||
      !['supply', 'borrow'].includes(String(input.action)) ||
      (protocol.supplyOnly === true && input.action !== 'supply') ||
      typeof input.collateralSymbol !== 'string' ||
      !/^[A-Za-z][A-Za-z0-9.-]{0,15}$/.test(input.collateralSymbol) ||
      typeof input.loanSymbol !== 'string' ||
      !/^[A-Za-z][A-Za-z0-9.-]{0,15}$/.test(input.loanSymbol) ||
      !boundedAmount(input.collateralValueUsd) ||
      !boundedAmount(input.debtValueUsd, true) ||
      (accountReadRequested && !supportsTelegramLendingPositionRead(protocolId)) ||
      (requiresMarketId &&
        (typeof input.marketId !== 'string' || !MORPHO_MARKET_ID.test(input.marketId))) ||
      (requiresMarketAddress &&
        (typeof input.marketAddress !== 'string' || !EVM_ADDRESS.test(input.marketAddress))) ||
      (protocolId === 'jupiter-lend-earn-solana' &&
        requiresAssetMint &&
        (typeof input.assetMint !== 'string' ||
          !SOLANA_MINT.test(input.assetMint) ||
          jupiterLendEarnMarket(input.assetMint)?.symbol !==
            String(input.collateralSymbol).toUpperCase() ||
          jupiterLendEarnMarket(input.assetMint)?.symbol !==
            String(input.loanSymbol).toUpperCase())) ||
      (requiresVaultId &&
        (typeof input.vaultId !== 'string' ||
          !UINT.test(input.vaultId) ||
          jupiterLendBorrowMarket(input.vaultId)?.collateralSymbol !==
            String(input.collateralSymbol).toUpperCase() ||
          jupiterLendBorrowMarket(input.vaultId)?.debtSymbol !==
            String(input.loanSymbol).toUpperCase())) ||
      (isHypercoreEarn &&
        (typeof input.assetMint !== 'string' ||
          parseHypercoreEarnAssetRef(input.assetMint) === null ||
          parseHypercoreEarnAssetRef(input.assetMint) !==
            String(input.collateralSymbol).toUpperCase() ||
          parseHypercoreEarnAssetRef(input.assetMint) !== String(input.loanSymbol).toUpperCase() ||
          typeof input.tokenIndex !== 'string' ||
          !UINT.test(input.tokenIndex))) ||
      (protocol.collateralVaultRequiredForBorrow &&
        input.action === 'borrow' &&
        (typeof input.collateralVaultAddress !== 'string' ||
          !EVM_ADDRESS.test(input.collateralVaultAddress))) ||
      (requiresDolomite &&
        ![input.collateralMarketId, input.loanMarketId, input.accountNumber].every(
          (value) => typeof value === 'string' && UINT.test(value)
        )) ||
      ((protocolId === 'aave-v3-ethereum' || protocolId === 'spark-lend-ethereum') &&
        (String(input.collateralSymbol).toUpperCase() !== 'WETH' ||
          String(input.loanSymbol).toUpperCase() !== 'USDC')) ||
      (protocolId === 'kamino-lend-main-usdc' &&
        (String(input.collateralSymbol).toUpperCase() !== 'USDC' ||
          String(input.loanSymbol).toUpperCase() !== 'USDC' ||
          input.debtValueUsd !== 0))
    )
      return null;
    return {
      scenario: 'base_lending',
      request: {
        scenario: 'base_lending',
        input,
        ...(callerPolicy ? { callerPolicy } : {}),
      },
      accountReadRequested,
    };
  }

  if (parsed.scenario === 'hyperliquid_perps') {
    const protocolId = typeof input.protocolId === 'string' ? input.protocolId : '';
    const venue = getTelegramPerpVenue(protocolId);
    const maxNotionalUsd = venue?.maxNotionalUsd;
    const expectedPerpKeys = [
      'protocolId',
      ...(venue?.dex !== undefined ? ['dex'] : []),
      'action',
      'assetSymbol',
      'marginAssetSymbol',
      'sizeUsd',
      'marginValueUsd',
    ];
    if (
      !hasOnlyKeys(parsed, envelopeKeys) ||
      !hasOnlyKeys(input, expectedPerpKeys) ||
      (callerPolicy !== null && callerPolicy.scenario !== 'hyperliquid_perps') ||
      !venue ||
      (accountReadRequested && !supportsTelegramPerpAccountRead(protocolId)) ||
      !['open_long', 'open_short'].includes(String(input.action)) ||
      !/^[A-Z0-9][A-Z0-9.-]{0,15}$/.test(String(input.assetSymbol)) ||
      (protocolId !== SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID &&
        !venue.assets.includes(String(input.assetSymbol).toUpperCase())) ||
      input.marginAssetSymbol !== venue.marginAssetSymbol ||
      (venue.dex !== undefined &&
        (typeof input.dex !== 'string' ||
          input.dex !== venue.dex ||
          (hyperliquidHip3MarketProfile(input.dex, String(input.assetSymbol)) === null &&
            !(input.dex === 'xyz' && isXyzMacroAsset(String(input.assetSymbol).toUpperCase()))) ||
          maxNotionalUsd === undefined ||
          !boundedAmount(input.sizeUsd) ||
          input.sizeUsd > maxNotionalUsd ||
          !boundedAmount(input.marginValueUsd) ||
          input.marginValueUsd > maxNotionalUsd)) ||
      (venue.dex === undefined && input.dex !== undefined) ||
      !boundedAmount(input.sizeUsd) ||
      !boundedAmount(input.marginValueUsd)
    )
      return null;
    return {
      scenario: 'hyperliquid_perps',
      request: {
        scenario: 'hyperliquid_perps',
        input,
        ...(callerPolicy ? { callerPolicy } : {}),
      },
      accountReadRequested,
    };
  }

  if (parsed.scenario === 'dex_swap') {
    const executionMode = input.executionMode ?? 'quote_only';
    const profile =
      typeof input.profileId === 'string' && DEX_PROFILES.has(input.profileId)
        ? TELEGRAM_DEX_PROFILES[input.profileId as TelegramDexProfileId]
        : null;
    const slippageRequired = executionMode === 'guarded' || profile?.venue === 'jupiter';
    const dexRequiredKeys = [
      'profileId',
      'direction',
      'amountIn',
      ...(slippageRequired ? ['maxSlippageBps'] : []),
      'deadlineUnixSeconds',
    ];
    const dexOptionalKeys = [
      'executionMode',
      'recipient',
      'sourceDecisionPriceUsd',
      'destinationDecisionPriceUsd',
    ];
    const expectedDexKeys = [...dexRequiredKeys, ...dexOptionalKeys.filter((key) => key in input)];
    const isGuarded = executionMode === 'guarded';
    if (
      !hasOnlyKeys(parsed, envelopeKeys) ||
      (callerPolicy !== null && callerPolicy.scenario !== 'dex_swap') ||
      (callerPolicy?.scenario === 'dex_swap' &&
        (callerPolicy.profileId !== input.profileId ||
          callerPolicy.executionMode !== executionMode)) ||
      accountReadRequested ||
      !hasOnlyKeys(input, expectedDexKeys) ||
      !dexRequiredKeys.every((key) => key in input) ||
      !['quote_only', 'guarded'].includes(String(executionMode)) ||
      (isGuarded &&
        (!profile?.guardProfileId ||
          callerPolicy === null ||
          typeof input.recipient !== 'string' ||
          !EVM_ADDRESS.test(input.recipient) ||
          !boundedAmount(input.sourceDecisionPriceUsd) ||
          !boundedAmount(input.destinationDecisionPriceUsd))) ||
      (!isGuarded &&
        (input.recipient !== undefined ||
          input.sourceDecisionPriceUsd !== undefined ||
          input.destinationDecisionPriceUsd !== undefined)) ||
      typeof input.profileId !== 'string' ||
      !DEX_PROFILES.has(input.profileId) ||
      !['token0-to-token1', 'token1-to-token0'].includes(String(input.direction)) ||
      typeof input.amountIn !== 'string' ||
      input.amountIn.length > 32 ||
      !/^(?:0\.(?:0*[1-9][0-9]*)|[1-9][0-9]*(?:\.[0-9]+)?)$/.test(input.amountIn) ||
      (slippageRequired &&
        (typeof input.maxSlippageBps !== 'number' ||
          !Number.isSafeInteger(input.maxSlippageBps) ||
          input.maxSlippageBps < (profile?.venue === 'jupiter' ? 1 : 0) ||
          input.maxSlippageBps > 1000)) ||
      (!slippageRequired && input.maxSlippageBps !== undefined) ||
      typeof input.deadlineUnixSeconds !== 'number' ||
      !Number.isSafeInteger(input.deadlineUnixSeconds) ||
      input.deadlineUnixSeconds <= Math.floor(Date.now() / 1000) ||
      input.deadlineUnixSeconds > Math.floor(Date.now() / 1000) + 30 * 60
    )
      return null;
    return {
      scenario: 'dex_swap',
      request: {
        scenario: 'dex_swap',
        input,
        ...(callerPolicy ? { callerPolicy } : {}),
      },
      accountReadRequested: false,
    };
  }

  return null;
}

/** Parse the address form opened only after the user confirmed an assessment. */
export function parseScenarioAccountAddressData(
  raw: unknown
): ScenarioAccountAddressPayload | null {
  if (typeof raw !== 'string' || raw.length > 256) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isObject(parsed) ||
    !hasOnlyKeys(parsed, ['type', 'token', 'accountAddress']) ||
    parsed.type !== 'insight_telegram_scenario_account_address_v1' ||
    typeof parsed.token !== 'string' ||
    !/^[a-f0-9]{24}$/.test(parsed.token) ||
    typeof parsed.accountAddress !== 'string' ||
    !EVM_ADDRESS.test(parsed.accountAddress)
  )
    return null;
  return { token: parsed.token, accountAddress: parsed.accountAddress };
}
