/** Profile IDs accepted by both the Insight assessment API and Telegram form parser. */
export const TELEGRAM_DEX_PROFILE_IDS = [
  'base-aerodrome-slipstream-weth-usdc-cl100',
  'base-aerodrome-slipstream-usdc-usdt-cl1',
  'base-weth-usdc',
  'base-uniswap-v3-weth-usdc-500',
  'base-pancakeswap-v3-usdc-usdt',
  'bnb-pancakeswap-v3-usdt-usdc',
  'bnb-pancakeswap-v3-usdt-wbnb',
  'ethereum-uniswap-v3-usdc-weth-3000',
  'ethereum-uniswap-v3-usdc-usdt-100',
  'arbitrum-uniswap-v3-weth-usdc-500',
  'base-uniswap-v3-usdc-cbbtc-500',
  'bnb-pancakeswap-v3-usdt-btcb-500',
  'robinhood-uniswap-v3-weth-usdg-100',
  'hyperevm-hyperswap-v3-whype-usdc-500',
  'solana-jupiter-sol-usdc',
] as const;

export type TelegramDexProfileId = (typeof TELEGRAM_DEX_PROFILE_IDS)[number];
export type TelegramDexCallerPolicyField =
  | 'maxPriceImpactBps'
  | 'maxTwapDeviationBps'
  | 'maxReferenceDeviationBps'
  | 'maxQuoteAgeSeconds'
  | 'maxRouteSteps';
export type TelegramDexNetwork =
  | 'arbitrum'
  | 'base'
  | 'bnb'
  | 'ethereum'
  | 'hyperevm'
  | 'robinhood'
  | 'solana';
export type TelegramDexVenue =
  | 'aerodrome-slipstream'
  | 'uniswap-v3'
  | 'pancakeswap-v3'
  | 'hyperswap-v3'
  | 'jupiter';

export interface TelegramDexProfile {
  network: TelegramDexNetwork;
  chainId: 0 | 1 | 56 | 8453 | 42161 | 999 | 4663;
  venue: TelegramDexVenue;
  label: string;
  token0: string;
  token1: string;
  /** Existing Guard profile for reviewed exact unsigned calls, when supported. */
  guardProfileId?:
    | 'base-aerodrome-slipstream-weth-usdc-cl100'
    | 'base-aerodrome-slipstream-usdc-usdt-cl1'
    | 'base-pancakeswap-v3-usdc-usdt-100'
    | 'bnb-pancakeswap-v3-usdt-usdc-100'
    | 'bnb-pancakeswap-v3-usdt-wbnb-100';
}

/** One source of truth for Telegram route labels, quote routing, and guard coverage. */
export const TELEGRAM_DEX_PROFILES: Record<TelegramDexProfileId, TelegramDexProfile> = {
  'base-aerodrome-slipstream-weth-usdc-cl100': {
    network: 'base',
    chainId: 8453,
    venue: 'aerodrome-slipstream',
    label: 'Aerodrome · WETH / USDC',
    token0: 'WETH',
    token1: 'USDC',
    guardProfileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
  },
  'base-aerodrome-slipstream-usdc-usdt-cl1': {
    network: 'base',
    chainId: 8453,
    venue: 'aerodrome-slipstream',
    label: 'Aerodrome · USDC / USDT',
    token0: 'USDC',
    token1: 'USDT',
    guardProfileId: 'base-aerodrome-slipstream-usdc-usdt-cl1',
  },
  'base-weth-usdc': {
    network: 'base',
    chainId: 8453,
    venue: 'uniswap-v3',
    label: 'Uniswap · WETH / USDC',
    token0: 'WETH',
    token1: 'USDC',
  },
  'base-uniswap-v3-weth-usdc-500': {
    network: 'base',
    chainId: 8453,
    venue: 'uniswap-v3',
    label: 'Uniswap · WETH / USDC · 0.05% pool',
    token0: 'WETH',
    token1: 'USDC',
  },
  'base-pancakeswap-v3-usdc-usdt': {
    network: 'base',
    chainId: 8453,
    venue: 'pancakeswap-v3',
    label: 'PancakeSwap · USDC / USDT',
    token0: 'USDC',
    token1: 'USDT',
    guardProfileId: 'base-pancakeswap-v3-usdc-usdt-100',
  },
  'bnb-pancakeswap-v3-usdt-usdc': {
    network: 'bnb',
    chainId: 56,
    venue: 'pancakeswap-v3',
    label: 'PancakeSwap · USDT / USDC',
    token0: 'USDT',
    token1: 'USDC',
    guardProfileId: 'bnb-pancakeswap-v3-usdt-usdc-100',
  },
  'bnb-pancakeswap-v3-usdt-wbnb': {
    network: 'bnb',
    chainId: 56,
    venue: 'pancakeswap-v3',
    label: 'PancakeSwap · USDT / WBNB',
    token0: 'USDT',
    token1: 'WBNB',
    guardProfileId: 'bnb-pancakeswap-v3-usdt-wbnb-100',
  },
  'ethereum-uniswap-v3-usdc-weth-3000': {
    network: 'ethereum',
    chainId: 1,
    venue: 'uniswap-v3',
    label: 'Uniswap · USDC / WETH · 0.3% pool',
    token0: 'USDC',
    token1: 'WETH',
  },
  'ethereum-uniswap-v3-usdc-usdt-100': {
    network: 'ethereum',
    chainId: 1,
    venue: 'uniswap-v3',
    label: 'Uniswap · USDC / USDT · 0.01% pool',
    token0: 'USDC',
    token1: 'USDT',
  },
  'arbitrum-uniswap-v3-weth-usdc-500': {
    network: 'arbitrum',
    chainId: 42161,
    venue: 'uniswap-v3',
    label: 'Uniswap · WETH / USDC · 0.05% pool',
    token0: 'WETH',
    token1: 'USDC',
  },
  'base-uniswap-v3-usdc-cbbtc-500': {
    network: 'base',
    chainId: 8453,
    venue: 'uniswap-v3',
    label: 'Uniswap · USDC / cbBTC · 0.05% pool',
    token0: 'USDC',
    token1: 'CBBTC',
  },
  'bnb-pancakeswap-v3-usdt-btcb-500': {
    network: 'bnb',
    chainId: 56,
    venue: 'pancakeswap-v3',
    label: 'PancakeSwap · USDT / BTCB · 0.05% pool',
    token0: 'USDT',
    token1: 'BTCB',
  },
  'robinhood-uniswap-v3-weth-usdg-100': {
    network: 'robinhood',
    chainId: 4663,
    venue: 'uniswap-v3',
    label: 'Uniswap · WETH / USDG · 0.01% pool',
    token0: 'WETH',
    token1: 'USDG',
  },
  'hyperevm-hyperswap-v3-whype-usdc-500': {
    network: 'hyperevm',
    chainId: 999,
    venue: 'hyperswap-v3',
    label: 'HyperSwap · WHYPE / USDC · 0.05% pool',
    token0: 'WHYPE',
    token1: 'USDC',
  },
  'solana-jupiter-sol-usdc': {
    network: 'solana',
    chainId: 0,
    venue: 'jupiter',
    label: 'Jupiter · SOL / USDC',
    token0: 'SOL',
    token1: 'USDC',
  },
};

export const TELEGRAM_DEX_NETWORKS: readonly [TelegramDexNetwork, string][] = [
  ['arbitrum', 'Arbitrum'],
  ['base', 'Base'],
  ['bnb', 'BNB Chain'],
  ['ethereum', 'Ethereum'],
  ['hyperevm', 'HyperEVM'],
  ['robinhood', 'Robinhood Chain'],
  ['solana', 'Solana'],
];

export function getTelegramDexProfile(profileId: string): TelegramDexProfile | null {
  return Object.hasOwn(TELEGRAM_DEX_PROFILES, profileId)
    ? TELEGRAM_DEX_PROFILES[profileId as TelegramDexProfileId]
    : null;
}

/** Only expose caller limits that the selected route and mode can evaluate. */
export function getTelegramDexCallerPolicyFields(
  profileId: string,
  executionMode: 'quote_only' | 'guarded'
): readonly TelegramDexCallerPolicyField[] {
  const profile = getTelegramDexProfile(profileId);
  if (!profile) return [];
  if (profile.venue === 'jupiter')
    return ['maxPriceImpactBps', 'maxQuoteAgeSeconds', 'maxRouteSteps'];
  if (executionMode === 'guarded')
    return [
      'maxPriceImpactBps',
      'maxTwapDeviationBps',
      'maxReferenceDeviationBps',
      'maxQuoteAgeSeconds',
    ];
  return ['maxPriceImpactBps', 'maxTwapDeviationBps', 'maxQuoteAgeSeconds'];
}
