/**
 * @fileoverview Symbols and chains sampled by the shared feed-health collector.
 *
 * This bounded universe is shared by hourly feed-health collection and ML
 * training. Keeping the target list narrow limits provider requests and rows.
 */

/** A collection target. `chain` omitted = global cross-oracle coverage. */
export interface FeedHealthTarget {
  symbol: string;
  chain?: string;
}

/** Chains with explicit feed-health samples. */
export const FEED_HEALTH_CHAINS = ['ethereum', 'arbitrum', 'base'] as const;

export type FeedHealthChain = (typeof FEED_HEALTH_CHAINS)[number];

/**
 * Global targets. Each produces one cross-provider health evaluation per
 * hourly collector pass. XAUT remains pending verification of its
 * relationship to the documented XAUt feed. The plan retains MATIC only
 * as a migration mapping, so it has no separate global sample.
 */
export const FEED_HEALTH_GLOBAL_SYMBOLS = [
  'BTC',
  'ETH',
  'SOL',
  'BNB',
  'XRP',
  'ARB',
  'LINK',
  'UNI',
  'AAVE',
  'USDC',
  'USDT',
  'DAI',
  'XAUT',
] as const;

/**
 * Per-chain universe: majors and stablecoins across chains with active feeds.
 *
 * Deliberately small. Each entry costs one full cross-oracle evaluation every
 * hour — 12 entries is ~288 rows/day, negligible; 200 would not be, and would
 * also mean most rows describe feeds nobody depends on.
 */
export const FEED_HEALTH_CHAIN_TARGETS: ReadonlyArray<{
  symbol: string;
  chain: FeedHealthChain;
}> = [
  // Majors — the collateral most lending strategies are actually built on.
  { symbol: 'ETH', chain: 'ethereum' },
  { symbol: 'ETH', chain: 'arbitrum' },
  { symbol: 'ETH', chain: 'base' },
  { symbol: 'BTC', chain: 'ethereum' },
  { symbol: 'BTC', chain: 'arbitrum' },
  { symbol: 'BTC', chain: 'base' },
  // Stablecoins — peg risk is the failure mode that matters most here, and it
  // is chain-specific: a depeg on one chain's USDC feed is invisible globally.
  { symbol: 'USDC', chain: 'ethereum' },
  { symbol: 'USDC', chain: 'arbitrum' },
  { symbol: 'USDC', chain: 'base' },
  { symbol: 'USDT', chain: 'ethereum' },
  { symbol: 'USDT', chain: 'arbitrum' },
  { symbol: 'USDT', chain: 'base' },
];
