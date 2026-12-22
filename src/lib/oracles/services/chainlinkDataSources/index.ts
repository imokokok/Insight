import {
  getCatalogSupportedSymbols,
  getFeedFromCatalog,
} from '../../constants/chainlinkCatalogLoader';

import { CHAINLINK_PRICE_FEEDS, type ChainlinkPriceFeed } from './priceFeedConfig';
import { CHAINLINK_RPC_CONFIG, type ChainlinkRPCConfig } from './rpcConfig';

export type { ChainlinkPriceFeed } from './priceFeedConfig';
export { CHAINLINK_PRICE_FEEDS } from './priceFeedConfig';
export { CHAINLINK_AGGREGATOR_ABI } from './abi';

function getFeedFromHardcoded(symbol: string, chainId: number): ChainlinkPriceFeed | null {
  const feeds = CHAINLINK_PRICE_FEEDS[symbol.toUpperCase()];
  if (!feeds) return null;
  return feeds[chainId] || null;
}

/**
 * Get Chainlink price feed info from the committed catalog directory
 * (official universe), falling back to the curated hardcoded map. The legacy
 * Supabase oracle_feeds lookup is retired; the catalog is the canonical
 * source and no runtime path reads the excluded legacy database.
 */
export async function getChainlinkPriceFeedAsync(
  symbol: string,
  chainId: number
): Promise<ChainlinkPriceFeed | null> {
  if (typeof window !== 'undefined') {
    return null;
  }
  return getFeedFromCatalog(symbol, chainId) ?? getFeedFromHardcoded(symbol, chainId);
}

/** Synchronous variant with identical catalog-first resolution. */
export function getChainlinkPriceFeed(symbol: string, chainId: number): ChainlinkPriceFeed | null {
  return getFeedFromCatalog(symbol, chainId) ?? getFeedFromHardcoded(symbol, chainId);
}

export function getChainlinkRPCConfig(chainId: number): ChainlinkRPCConfig | null {
  return CHAINLINK_RPC_CONFIG[chainId] || null;
}

export function getSupportedSymbols(): string[] {
  // The catalog is the broader official universe; union with the curated map so
  // legacy callers still observe every symbol we explicitly track.
  return Array.from(
    new Set([...getCatalogSupportedSymbols(), ...Object.keys(CHAINLINK_PRICE_FEEDS)])
  ).sort();
}

export function isPriceFeedSupported(symbol: string, chainId: number): boolean {
  return getChainlinkPriceFeed(symbol, chainId) !== null;
}
