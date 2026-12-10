import {
  HYPERLIQUID_HIP3_MAX_NOTIONAL_USD,
  HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID,
  hyperliquidHip3MarketProfile,
} from '../../src/lib/dex/hyperliquidHip3Profiles.ts';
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
const PUBLIC_LENDING_POSITION_READS = new Set([
  'aave-v3-base',
  'aave-v3-polygon',
  'aave-v3-arbitrum',
  'compound-v3-base',
  'compound-v3-arbitrum',
  'morpho-blue-base',
  'venus-core-bnb',
]);
const LENDING_PROTOCOL_CHAIN: Record<string, number> = {
  'aave-v3-base': 8453,
  'morpho-blue-base': 8453,
  'compound-v3-base': 8453,
  'moonwell-base': 8453,
  'aave-v3-polygon': 137,
  'morpho-blue-polygon': 137,
  'aave-v3-arbitrum': 42161,
  'compound-v3-arbitrum': 42161,
  'morpho-blue-arbitrum': 42161,
  'euler-v2-arbitrum': 42161,
  'dolomite-arbitrum': 42161,
  'fluid-vault-t1-arbitrum': 42161,
  'aave-v3-bnb': 56,
  'venus-core-bnb': 56,
  'lista-moolah-bnb': 56,
  'euler-v2-base': 8453,
  'fluid-vault-t1-base': 8453,
  'morpho-blue-hyperevm': 999,
  'euler-v2-hyperevm': 999,
  'hyperlend-core-hyperevm': 999,
};
const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const MORPHO_MARKET_ID = /^0x[a-fA-F0-9]{64}$/;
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
    const requiresMarketId =
      protocolId.startsWith('morpho-blue-') || protocolId === 'lista-moolah-bnb';
    const requiresMarketAddress =
      protocolId.startsWith('euler-v2-') || protocolId.startsWith('fluid-vault-t1-');
    const requiresDolomite = protocolId === 'dolomite-arbitrum';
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
      ...(protocolId.startsWith('euler-v2-') && input.action === 'borrow'
        ? ['collateralVaultAddress']
        : []),
      ...(requiresDolomite ? ['collateralMarketId', 'loanMarketId', 'accountNumber'] : []),
    ];
    if (
      !hasOnlyKeys(parsed, envelopeKeys) ||
      !hasOnlyKeys(input, expectedKeys) ||
      (callerPolicy !== null && callerPolicy.scenario !== 'base_lending') ||
      typeof input.protocolId !== 'string' ||
      !(protocolId in LENDING_PROTOCOL_CHAIN) ||
      input.chainId !== LENDING_PROTOCOL_CHAIN[protocolId] ||
      !['supply', 'borrow'].includes(String(input.action)) ||
      (protocolId.startsWith('fluid-vault-t1-') && input.action !== 'supply') ||
      typeof input.collateralSymbol !== 'string' ||
      !/^[A-Za-z][A-Za-z0-9.-]{0,15}$/.test(input.collateralSymbol) ||
      typeof input.loanSymbol !== 'string' ||
      !/^[A-Za-z][A-Za-z0-9.-]{0,15}$/.test(input.loanSymbol) ||
      !boundedAmount(input.collateralValueUsd) ||
      !boundedAmount(input.debtValueUsd, true) ||
      (accountReadRequested && !PUBLIC_LENDING_POSITION_READS.has(protocolId)) ||
      (requiresMarketId &&
        (typeof input.marketId !== 'string' || !MORPHO_MARKET_ID.test(input.marketId))) ||
      (requiresMarketAddress &&
        (typeof input.marketAddress !== 'string' || !EVM_ADDRESS.test(input.marketAddress))) ||
      (protocolId.startsWith('euler-v2-') &&
        input.action === 'borrow' &&
        (typeof input.collateralVaultAddress !== 'string' ||
          !EVM_ADDRESS.test(input.collateralVaultAddress))) ||
      (requiresDolomite &&
        ![input.collateralMarketId, input.loanMarketId, input.accountNumber].every(
          (value) => typeof value === 'string' && UINT.test(value)
        ))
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
    const expectedPerpKeys = [
      'protocolId',
      ...(input.protocolId === HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID ? ['dex'] : []),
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
      (accountReadRequested &&
        ![
          'hyperliquid-perps-mainnet',
          HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID,
          'aster-perps-bnb-mainnet',
        ].includes(String(input.protocolId))) ||
      ![
        'hyperliquid-perps-mainnet',
        HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID,
        'synthetix-perps-v3-base',
        'aster-perps-bnb-mainnet',
      ].includes(String(input.protocolId)) ||
      !['open_long', 'open_short'].includes(String(input.action)) ||
      !/^[A-Z][A-Z0-9.-]{0,15}$/.test(String(input.assetSymbol)) ||
      !['USDC', 'USDT'].includes(String(input.marginAssetSymbol)) ||
      (input.protocolId === 'hyperliquid-perps-mainnet' &&
        (!['BTC', 'ETH'].includes(String(input.assetSymbol)) ||
          input.marginAssetSymbol !== 'USDC')) ||
      (input.protocolId === HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID &&
        (typeof input.dex !== 'string' ||
          hyperliquidHip3MarketProfile(input.dex, String(input.assetSymbol)) === null ||
          input.marginAssetSymbol !== 'USDC' ||
          !boundedAmount(input.sizeUsd) ||
          input.sizeUsd > HYPERLIQUID_HIP3_MAX_NOTIONAL_USD ||
          !boundedAmount(input.marginValueUsd) ||
          input.marginValueUsd > HYPERLIQUID_HIP3_MAX_NOTIONAL_USD)) ||
      (input.protocolId === 'synthetix-perps-v3-base' &&
        (!['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'PEPE'].includes(String(input.assetSymbol)) ||
          input.marginAssetSymbol !== 'USDC')) ||
      (input.protocolId === 'aster-perps-bnb-mainnet' &&
        (!['BTC', 'ETH'].includes(String(input.assetSymbol)) ||
          input.marginAssetSymbol !== 'USDT')) ||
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
