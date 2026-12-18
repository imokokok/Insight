import {
  HYPERLIQUID_HIP3_MAX_NOTIONAL_USD,
  HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID,
  HYPERLIQUID_HIP3_REVIEWED_MARKETS,
} from '../dex/hyperliquidHip3Profiles.ts';
import { SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID } from '../perps/synthetixMainnetConstants.ts';

/** Reviewed Telegram lending routes. The Mini App, parser, and assessment API share this registry. */
const LENDING_PROTOCOL_CAPABILITIES = {
  'aave-v3-ethereum': { chainId: 1, label: 'Aave V3 · Ethereum' },
  'spark-lend-ethereum': { chainId: 1, label: 'SparkLend · Ethereum' },
  'kamino-lend-main-usdc': {
    chainId: 0,
    label: 'Kamino Lend · Solana · Main Market USDC',
    supplyOnly: true,
  },
  'aave-v3-base': { chainId: 8453, label: 'Aave V3 · Base', publicPositionRead: true },
  'morpho-blue-base': {
    chainId: 8453,
    label: 'Morpho Blue · Base',
    ref: 'marketId',
    publicPositionRead: true,
  },
  'compound-v3-base': { chainId: 8453, label: 'Compound V3 · Base', publicPositionRead: true },
  'moonwell-base': { chainId: 8453, label: 'Moonwell · Base' },
  'aave-v3-polygon': { chainId: 137, label: 'Aave V3 · Polygon', publicPositionRead: true },
  'morpho-blue-polygon': { chainId: 137, label: 'Morpho Blue · Polygon', ref: 'marketId' },
  'aave-v3-arbitrum': { chainId: 42161, label: 'Aave V3 · Arbitrum', publicPositionRead: true },
  'compound-v3-arbitrum': {
    chainId: 42161,
    label: 'Compound V3 · Arbitrum',
    publicPositionRead: true,
  },
  'morpho-blue-arbitrum': {
    chainId: 42161,
    label: 'Morpho Blue · Arbitrum',
    ref: 'marketId',
  },
  'euler-v2-arbitrum': {
    chainId: 42161,
    label: 'Euler V2 · Arbitrum',
    ref: 'marketAddress',
    collateralVaultRequiredForBorrow: true,
  },
  'dolomite-arbitrum': { chainId: 42161, label: 'Dolomite · Arbitrum', ref: 'dolomite' },
  'fluid-vault-t1-arbitrum': {
    chainId: 42161,
    label: 'Fluid T1 · Arbitrum',
    ref: 'marketAddress',
    supplyOnly: true,
  },
  'aave-v3-bnb': { chainId: 56, label: 'Aave V3 · BNB Chain' },
  'venus-core-bnb': {
    chainId: 56,
    label: 'Venus Core · BNB Chain',
    publicPositionRead: true,
  },
  'lista-moolah-bnb': { chainId: 56, label: 'Lista Moolah · BNB Chain', ref: 'marketId' },
  'euler-v2-base': {
    chainId: 8453,
    label: 'Euler V2 · Base',
    ref: 'marketAddress',
    collateralVaultRequiredForBorrow: true,
  },
  'fluid-vault-t1-base': {
    chainId: 8453,
    label: 'Fluid T1 · Base',
    ref: 'marketAddress',
    supplyOnly: true,
  },
  'morpho-blue-hyperevm': {
    chainId: 999,
    label: 'Morpho Blue · HyperEVM',
    ref: 'marketId',
  },
  'euler-v2-hyperevm': {
    chainId: 999,
    label: 'Euler V2 · HyperEVM',
    ref: 'marketAddress',
    collateralVaultRequiredForBorrow: true,
  },
  'hyperlend-core-hyperevm': { chainId: 999, label: 'HyperLend Core · HyperEVM' },
} as const;

export type TelegramLendingProtocolId = keyof typeof LENDING_PROTOCOL_CAPABILITIES;
export type TelegramLendingProtocol = {
  id: TelegramLendingProtocolId;
  chainId: number;
  label: string;
  ref?: 'marketId' | 'marketAddress' | 'dolomite';
  supplyOnly?: true;
  collateralVaultRequiredForBorrow?: true;
  publicPositionRead?: true;
};

export const TELEGRAM_LENDING_PROTOCOL_IDS = Object.keys(LENDING_PROTOCOL_CAPABILITIES) as [
  TelegramLendingProtocolId,
  ...TelegramLendingProtocolId[],
];

export const TELEGRAM_LENDING_PROTOCOLS: readonly TelegramLendingProtocol[] =
  TELEGRAM_LENDING_PROTOCOL_IDS.map((id) => ({
    id,
    ...LENDING_PROTOCOL_CAPABILITIES[id],
  }));

export const TELEGRAM_LENDING_CHAINS: readonly [number, string][] = [
  [0, 'Solana'],
  [1, 'Ethereum'],
  [8453, 'Base'],
  [137, 'Polygon'],
  [42161, 'Arbitrum'],
  [56, 'BNB Chain'],
  [999, 'HyperEVM'],
];

export function getTelegramLendingProtocol(id: string): TelegramLendingProtocol | null {
  return Object.hasOwn(LENDING_PROTOCOL_CAPABILITIES, id)
    ? (TELEGRAM_LENDING_PROTOCOLS.find((protocol) => protocol.id === id) ?? null)
    : null;
}

export function supportsTelegramLendingPositionRead(id: string): boolean {
  return getTelegramLendingProtocol(id)?.publicPositionRead === true;
}

const HIP3_ASSETS = Object.values(HYPERLIQUID_HIP3_REVIEWED_MARKETS).map((market) => market.coin);

/** Reviewed Telegram perpetual routes, including the market-specific account and size boundaries. */
const PERP_VENUE_CAPABILITIES = {
  'hyperliquid-perps-mainnet': {
    label: 'Hyperliquid · Mainnet',
    marginAssetSymbol: 'USDC',
    assets: ['BTC', 'ETH'],
    publicAccountRead: true,
  },
  [HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID]: {
    label: 'Hyperliquid · HIP-3 · XYZ',
    marginAssetSymbol: 'USDC',
    dex: 'xyz',
    assets: HIP3_ASSETS,
    publicAccountRead: true,
    maxNotionalUsd: HYPERLIQUID_HIP3_MAX_NOTIONAL_USD,
  },
  [SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID]: {
    label: 'Synthetix Exchange · Ethereum Mainnet',
    marginAssetSymbol: 'USDT',
    // The live Mainnet catalog supplies current markets to the Mini App.
    assets: [],
  },
  'aster-perps-bnb-mainnet': {
    label: 'Aster · BNB Chain',
    marginAssetSymbol: 'USDT',
    assets: ['BTC', 'ETH'],
    publicAccountRead: true,
  },
} as const;

export type TelegramPerpProtocolId = keyof typeof PERP_VENUE_CAPABILITIES;
export type TelegramPerpVenue = {
  id: TelegramPerpProtocolId;
  label: string;
  marginAssetSymbol: 'USDC' | 'USDT';
  assets: readonly string[];
  dex?: string;
  publicAccountRead?: true;
  maxNotionalUsd?: number;
};

export const TELEGRAM_PERP_PROTOCOL_IDS = Object.keys(PERP_VENUE_CAPABILITIES) as [
  TelegramPerpProtocolId,
  ...TelegramPerpProtocolId[],
];

export const TELEGRAM_PERP_VENUES: readonly TelegramPerpVenue[] = TELEGRAM_PERP_PROTOCOL_IDS.map(
  (id) => ({ id, ...PERP_VENUE_CAPABILITIES[id] })
);

export function getTelegramPerpVenue(id: string): TelegramPerpVenue | null {
  return Object.hasOwn(PERP_VENUE_CAPABILITIES, id)
    ? (TELEGRAM_PERP_VENUES.find((venue) => venue.id === id) ?? null)
    : null;
}

export function supportsTelegramPerpAccountRead(id: string): boolean {
  return getTelegramPerpVenue(id)?.publicAccountRead === true;
}
