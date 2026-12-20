import {
  HYPERLIQUID_HIP3_MAX_NOTIONAL_USD,
  HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID,
  HYPERLIQUID_HIP3_REVIEWED_MARKETS,
} from '../dex/hyperliquidHip3Profiles.ts';
import { XYZ_MACRO_ASSETS } from '../perps/xyzMacroMarkets.ts';

import { getTelegramDexProfile } from './scenario-profiles.ts';

/** Reviewed Telegram lending routes. The Mini App, parser, and assessment API share this registry. */
const LENDING_PROTOCOL_CAPABILITIES = {
  'aave-v3-ethereum': { chainId: 1, label: 'Aave V3 · Ethereum' },
  'spark-lend-ethereum': { chainId: 1, label: 'SparkLend · Ethereum' },
  'morpho-blue-ethereum': {
    chainId: 1,
    label: 'Morpho Blue · Ethereum',
    ref: 'marketId',
  },
  'kamino-lend-main-usdc': {
    chainId: 0,
    label: 'Kamino Lend · Solana · Main Market USDC',
    supplyOnly: true,
  },
  'jupiter-lend-earn-solana': {
    chainId: 0,
    label: 'Jupiter Lend Earn · Solana',
    ref: 'assetMint',
    cluster: 'mainnet-beta',
    market: 'earn',
    supplyOnly: true,
  },
  'jupiter-lend-borrow-solana': {
    chainId: 0,
    label: 'Jupiter Lend Borrow · Solana',
    ref: 'vaultId',
    cluster: 'mainnet-beta',
    market: 'main',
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
  'hypercore-earn': {
    chainId: 999,
    label: 'HyperCore Earn · Hyperliquid L1',
    ref: 'assetMint',
    cluster: 'hyperliquid-l1',
    market: 'earn',
    supplyOnly: true,
  },
} as const;

export type TelegramLendingProtocolId = keyof typeof LENDING_PROTOCOL_CAPABILITIES;
export type TelegramLendingProtocol = {
  id: TelegramLendingProtocolId;
  chainId: number;
  label: string;
  ref?: 'marketId' | 'marketAddress' | 'dolomite' | 'assetMint' | 'vaultId';
  cluster?: 'mainnet-beta' | 'hyperliquid-l1';
  market?: 'earn' | 'main';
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

const HIP3_ASSETS = [
  ...Object.values(HYPERLIQUID_HIP3_REVIEWED_MARKETS).map((market) => market.coin),
  ...XYZ_MACRO_ASSETS,
];

/** Fixed numeric Lighter market IDs verified against the public orderBookDetails response. */
export const LIGHTER_PERP_MARKET_IDS = { BTC: 1, ETH: 0 } as const;

/**
 * Expanded crypto assets are runtime-gated by the perps adapter: HYPE is only
 * usable when a fresh, independent CoinGecko reference is available.
 */
const EXPANDED_CRYPTO_ASSETS = ['SOL', 'XRP', 'DOGE', 'PEPE', 'HYPE'] as const;

/**
 * CATALOG BOUNDARY: Variational (RFQ/OLP) remains outside the Telegram perp
 * allowlist, and HyperCore Spot remains closed pending its own order-book swap
 * evidence, execution policy, and independent USD benchmark. xyz HIP-3 indices
 * and commodities are admitted through the evidence-bound candidate adapter.
 * Jupiter Lend Earn/Borrow and HyperCore Earn are admitted as source-reported
 * candidates with pinned market identity and freshness checks; Robinhood Chain
 * WETH/USDG is code-open (production probe currently blocked by RPC rate limits)
 * while other Robinhood Chain markets remain closed.
 */
const PERP_CLOSED_CANDIDATES = [
  'Variational: RFQ/OLP quotes are not CLOB depth and the public read API is legacy',
  'HyperCore Spot: order-book spot needs dedicated swap evidence, finality policy, and independent USD benchmark',
] as const;
export { PERP_CLOSED_CANDIDATES };

/** Reviewed Telegram perpetual routes, including the market-specific account and size boundaries. */
const PERP_VENUE_CAPABILITIES = {
  'hyperliquid-perps-mainnet': {
    label: 'Hyperliquid · Mainnet',
    marginAssetSymbol: 'USDC',
    assets: ['BTC', 'ETH', ...EXPANDED_CRYPTO_ASSETS],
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
  'aster-perps-bnb-mainnet': {
    label: 'Aster · BNB Chain',
    marginAssetSymbol: 'USDT',
    assets: ['BTC', 'ETH', ...EXPANDED_CRYPTO_ASSETS],
    publicAccountRead: true,
  },
  'lighter-perps-mainnet': {
    label: 'Lighter · Mainnet',
    marginAssetSymbol: 'USDC',
    assets: ['BTC', 'ETH'],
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

/**
 * Per-market SOURCE_REPORTED verdict policy (market-expansion doc §5): critical
 * inputs that are only SOURCE_REPORTED may downgrade an ALLOW to CAUTION only
 * where the reviewed market registry explicitly allows it and the report
 * discloses the limitation. Everything else fails closed (BLOCK).
 */
const SOURCE_REPORTED_FAIL_CLOSED_PROTOCOLS: ReadonlySet<string> = new Set([
  'aave-v3-ethereum',
  'spark-lend-ethereum',
  'kamino-lend-main-usdc',
]);

export type TelegramEvidenceGateScenario = 'base_lending' | 'hyperliquid_perps' | 'dex_swap';

/** Resolve whether this registered market permits SOURCE_REPORTED → CAUTION. */
export function telegramSourceReportedCautionAllowed(
  scenario: TelegramEvidenceGateScenario,
  marketKey: string | undefined
): boolean {
  if (!marketKey || SOURCE_REPORTED_FAIL_CLOSED_PROTOCOLS.has(marketKey)) return false;
  if (scenario === 'base_lending') return getTelegramLendingProtocol(marketKey) !== null;
  if (scenario === 'hyperliquid_perps') return getTelegramPerpVenue(marketKey) !== null;
  return getTelegramDexProfile(marketKey) !== null;
}
