import {
  HYPERCORE_LENDING_CANDIDATES,
  type HypercoreLendingCandidate,
} from './hypercoreMarketData.ts';

export const HYPERCORE_L1_CLUSTER = 'hyperliquid-l1' as const;
export const HYPERCORE_EARN_MARKET = 'earn' as const;
const ASSET_PREFIX = `hypercore:${HYPERCORE_L1_CLUSTER}:`;

export function hypercoreEarnAssetRef(asset: HypercoreLendingCandidate): string {
  return `${ASSET_PREFIX}${asset}`;
}

export function parseHypercoreEarnAssetRef(value: string): HypercoreLendingCandidate | null {
  if (!value.startsWith(ASSET_PREFIX)) return null;
  const asset = value.slice(ASSET_PREFIX.length);
  return HYPERCORE_LENDING_CANDIDATES.find((candidate) => candidate === asset) ?? null;
}
