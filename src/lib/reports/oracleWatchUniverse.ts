/**
 * @fileoverview The Oracle Watch history universe — the global and
 * (symbol, chain) targets `/oracle-watch/history` GUARANTEES a retrospective
 * curve for.
 *
 * Why this file exists: Oracle Watch is positioned as an "always-on" layer, but
 * the collector historically ran a fixed list of 16 GLOBAL symbols with no
 * chain dimension. A strategy running on Arbitrum ETH got an empty `/history`
 * series — silently. An empty array reads as "no incidents", which is the one
 * answer a dependent agent must never be handed by accident.
 *
 * The fix is not to cover every market (upstream cost scales with the target
 * list at an hourly cadence). It is to publish an explicit, narrow promise
 * and then keep it: these pairs have history, everything else is a point-in-
 * time signal only. A documented boundary is more trustworthy than an
 * undocumented gap.
 *
 * Adding a target here is a commitment: the collector will start writing rows
 * for it every hour, and `/history` will claim coverage. Remove one only when
 * its feeds are gone, not because a query returned empty once.
 */

/** A collection target. `chain` omitted = global cross-oracle coverage. */
export interface OracleWatchTarget {
  symbol: string;
  chain?: string;
}

/** Chains we publish per-chain history for. */
export const ORACLE_WATCH_HISTORY_CHAINS = ['ethereum', 'arbitrum', 'base'] as const;

export type OracleWatchHistoryChain = (typeof ORACLE_WATCH_HISTORY_CHAINS)[number];

/**
 * Global history targets. Each produces one cross-provider health evaluation
 * per hourly collector pass. PAXG/XAUT add tokenized-gold RWA coverage without
 * multiplying the collector across every chain deployment.
 */
export const ORACLE_WATCH_GLOBAL_HISTORY_SYMBOLS = [
  'BTC',
  'ETH',
  'SOL',
  'BNB',
  'XRP',
  'ADA',
  'AVAX',
  'ARB',
  'OP',
  'LINK',
  'UNI',
  'AAVE',
  'MATIC',
  'USDC',
  'USDT',
  'DAI',
  'PAXG',
  'XAUT',
] as const;

/**
 * The committed per-chain universe: majors + stablecoins across the chains the
 * collector actually has feeds for.
 *
 * Deliberately small. Each entry costs one full cross-oracle evaluation every
 * hour — 12 entries is ~288 rows/day, negligible; 200 would not be, and would
 * also mean most rows describe feeds nobody depends on.
 */
export const ORACLE_WATCH_HISTORY_UNIVERSE: ReadonlyArray<{
  symbol: string;
  chain: OracleWatchHistoryChain;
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

/**
 * True when (symbol, chain) is inside the committed universe, i.e. `/history`
 * is expected to return a populated series.
 *
 * Note the asymmetry with the point signal: `isInHistoryUniverse(...) === false`
 * does NOT mean the pair is unsupported — `oracle_watch` still evaluates any
 * symbol we have feeds for. It means there is no retrospective curve, and
 * callers must be told that rather than being handed an empty array.
 */
export function isInHistoryUniverse(symbol: string, chain?: string | null): boolean {
  const s = symbol.toUpperCase();
  const c = chain?.toLowerCase() ?? null;
  if (c === null) {
    return (
      ORACLE_WATCH_GLOBAL_HISTORY_SYMBOLS.includes(
        s as (typeof ORACLE_WATCH_GLOBAL_HISTORY_SYMBOLS)[number]
      ) || ORACLE_WATCH_HISTORY_UNIVERSE.some((t) => t.symbol === s)
    );
  }
  return ORACLE_WATCH_HISTORY_UNIVERSE.some((t) => t.symbol === s && t.chain === c);
}

/**
 * True when the symbol has any committed history, global or chain-specific.
 * Used to distinguish "we cover this asset, but not at this scope" from "we
 * have never collected it" — different remediations for a dependent agent.
 */
export function hasAnyHistoryCoverage(symbol: string): boolean {
  const s = symbol.toUpperCase();
  return (
    ORACLE_WATCH_GLOBAL_HISTORY_SYMBOLS.includes(
      s as (typeof ORACLE_WATCH_GLOBAL_HISTORY_SYMBOLS)[number]
    ) || ORACLE_WATCH_HISTORY_UNIVERSE.some((t) => t.symbol === s)
  );
}

/** True only for targets with chain-specific history rows. */
export function hasPerChainHistoryCoverage(symbol: string): boolean {
  const s = symbol.toUpperCase();
  return ORACLE_WATCH_HISTORY_UNIVERSE.some((t) => t.symbol === s);
}

/** Human-readable statement of the promise, for API meta + MCP output. */
export const HISTORY_UNIVERSE_NOTE =
  `Global history is guaranteed for ${ORACLE_WATCH_GLOBAL_HISTORY_SYMBOLS.join(', ')}; ` +
  'chain-specific history is guaranteed for ETH/BTC/USDC/USDT on ethereum/arbitrum/base. ' +
  'PAXG and XAUT have global-only history. Other pairs still return a live point signal from oracle_watch, but no retrospective curve.';
