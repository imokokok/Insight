import { resolveFeed } from '@/lib/oracles/utils/dynamicFeedResolver';

export const SUPRA_DORA_REST_URL = 'https://rpc-mainnet-dora-2.supra.com';

export const SUPRA_CACHE_TTL = {
  PRICE: 10000,
  HISTORY: 60000,
} as const;

// Supra trading pair index mapping (based on actual verification results - 2026-04-16)
// Note: MKR (index: 11) and FTM (index: 56) have been removed because data cannot be fetched
export const supraSymbols = [
  'AAVE',
  'ADA',
  'APE',
  'APT',
  'AR',
  'ARB',
  'AVAX',
  'AXS',
  'BAL',
  'BCH',
  'BLUR',
  'BNB',
  'BOME',
  'BONK',
  'BTC',
  'CAKE',
  'CELO',
  'COMP',
  'CRV',
  'CVX',
  'DAI',
  'DOGE',
  'DOT',
  'DYDX',
  'EIGEN',
  'ENA',
  'ENS',
  'ETC',
  'ETH',
  'FET',
  'FIL',
  'FLOKI',
  'FXS',
  'GALA',
  'GMX',
  'GRT',
  'HBAR',
  'ICP',
  'IMX',
  'INJ',
  'IO',
  'JUP',
  'KAVA',
  'LINK',
  'LTC',
  'MANA',
  'MEME',
  'MNT',
  'NEAR',
  'NOT',
  'ONDO',
  'OP',
  'PAXG',
  'PEPE',
  'MATIC',
  'RNDR',
  'RPL',
  'RUNE',
  'SAND',
  'SEI',
  'SHIB',
  'SNX',
  'SOL',
  'STETH',
  'STX',
  'SUI',
  'SUPRA',
  'SUSHI',
  'TAO',
  'THETA',
  'TIA',
  'TON',
  'TRX',
  'UMA',
  'UNI',
  'WBTC',
  'WETH',
  'WIF',
  'WLD',
  'XAUT',
  'XLM',
  'XRP',
  'YFI',
  'ZK',
  'ZRO',
] as const;

export const SUPRA_PAIR_INDEX_MAP: Record<string, number> = {
  BTC: 18,
  ETH: 19,
  LINK: 2,
  DOGE: 3,
  BCH: 4,
  AVAX: 5,
  DOT: 6,
  AAVE: 7,
  UNI: 8,
  LTC: 9,
  SOL: 10,
  COMP: 12,
  SUSHI: 13,
  XRP: 14,
  TRX: 15,
  ADA: 16,
  SNX: 22,
  YFI: 23,
  FIL: 24,
  ETC: 26,
  CRV: 35,
  MANA: 37,
  DAI: 41,
  XLM: 42,
  BNB: 49,
  BAL: 57,
  RUNE: 61,
  UMA: 74,
  HBAR: 75,
  ARB: 80,
  PEPE: 92,
  SUI: 90,
  SHIB: 102,
  APE: 103,
  APT: 104,
  DYDX: 105,
  ICP: 106,
  OP: 107,
  NEAR: 108,
  AXS: 109,
  IMX: 110,
  SAND: 111,
  RNDR: 112,
  GALA: 114,
  RPL: 118,
  THETA: 120,
  INJ: 121,
  KAVA: 122,
  CAKE: 125,
  FXS: 128,
  WLD: 130,
  AR: 131,
  MNT: 136,
  CELO: 142,
  STETH: 149,
  GRT: 163,
  TON: 164,
  WBTC: 166,
  STX: 167,
  PAXG: 169,
  BLUR: 177,
  CVX: 182,
  ENS: 187,
  GMX: 189,
  FET: 191,
  FLOKI: 192,
  POL: 197,
  BONK: 199,
  TIA: 205,
  SEI: 208,
  WETH: 211,
  XAUT: 250,
  ONDO: 301,
  TAO: 311,
  MEME: 337,
  JUP: 361,
  ENA: 465,
  BOME: 481,
  NOT: 483,
  ZK: 485,
  ZRO: 486,
  IO: 487,
  WIF: 442,
  EIGEN: 494,
  SUPRA: 500,
  USDT: 48,
  USDC: 89,
  PYUSD: 194,
  USDE: 461,
  FDUSD: 474,
  WSTETH: 436,
  HYPE: 551,
  ASTER: 565,
  XAU: 5500,
  XAG: 5501,
  WTI: 5503,
  TSLA: 6000,
  NVDA: 6002,
  AAPL: 6004,
  AMZN: 6005,
  COIN: 6010,
};

/**
 * Reviewed Supra USD price / USD-equivalent pairs pinned from the official
 * Data Feeds List (https://docs.supra.com/oracles/data-feeds/data-feeds-index)
 * and verified through DORA `get_proof` on 2026-12-24 (Asia/Shanghai).
 *
 * Supra labels its older deep-liquidity pairs `*_USDT` / `*_USDC`, matching the
 * repository's existing USD-equivalent Supra convention (prefer `_USD` when a
 * direct pair exists). The exact provider pair name is retained in metadata.
 */
export interface SupraReviewedPricePair {
  /** Canonical base symbol in the reviewed reserve-plan set. */
  symbol: string;
  /** Exact provider pair name from the official Supra pair table. */
  pair: string;
  pairIndex: number;
  /** Actual quote in the provider pair name (`USD`, `USDT`, or `USDC`). */
  pairQuote: 'USD' | 'USDT' | 'USDC';
}

export const REVIEWED_SUPRA_PRICE_PAIRS: readonly SupraReviewedPricePair[] = [
  { symbol: 'LINK', pair: 'LINK_USDT', pairIndex: 2, pairQuote: 'USDT' },
  { symbol: 'DOGE', pair: 'DOGE_USDT', pairIndex: 3, pairQuote: 'USDT' },
  { symbol: 'AAVE', pair: 'AAVE_USDT', pairIndex: 7, pairQuote: 'USDT' },
  { symbol: 'SOL', pair: 'SOL_USDT', pairIndex: 10, pairQuote: 'USDT' },
  { symbol: 'XRP', pair: 'XRP_USDT', pairIndex: 14, pairQuote: 'USDT' },
  { symbol: 'BTC', pair: 'BTC_USD', pairIndex: 18, pairQuote: 'USD' },
  { symbol: 'ETH', pair: 'ETH_USD', pairIndex: 19, pairQuote: 'USD' },
  { symbol: 'USDT', pair: 'USDT_USD', pairIndex: 48, pairQuote: 'USD' },
  { symbol: 'BNB', pair: 'BNB_USDT', pairIndex: 49, pairQuote: 'USDT' },
  { symbol: 'ARB', pair: 'ARB_USDT', pairIndex: 80, pairQuote: 'USDT' },
  { symbol: 'USDC', pair: 'USDC_USD', pairIndex: 89, pairQuote: 'USD' },
  { symbol: 'PEPE', pair: 'PEPE_USDT', pairIndex: 92, pairQuote: 'USDT' },
  { symbol: 'CAKE', pair: 'CAKE_USDT', pairIndex: 125, pairQuote: 'USDT' },
  { symbol: 'STETH', pair: 'stETH_USDT', pairIndex: 149, pairQuote: 'USDT' },
  { symbol: 'WBTC', pair: 'wBTC_USDT', pairIndex: 166, pairQuote: 'USDT' },
  { symbol: 'PYUSD', pair: 'PYUSD_USDT', pairIndex: 194, pairQuote: 'USDT' },
  { symbol: 'POL', pair: 'POL_USDT', pairIndex: 197, pairQuote: 'USDT' },
  { symbol: 'WETH', pair: 'WETH_USDT', pairIndex: 211, pairQuote: 'USDT' },
  { symbol: 'WSTETH', pair: 'wstETH_USDC', pairIndex: 436, pairQuote: 'USDC' },
  { symbol: 'USDE', pair: 'USDE_USDT', pairIndex: 461, pairQuote: 'USDT' },
  { symbol: 'FDUSD', pair: 'FDUSD_USDT', pairIndex: 474, pairQuote: 'USDT' },
  { symbol: 'HYPE', pair: 'HYPE_USDT', pairIndex: 551, pairQuote: 'USDT' },
  { symbol: 'ASTER', pair: 'ASTER_USDT', pairIndex: 565, pairQuote: 'USDT' },
  { symbol: 'XAU', pair: 'XAU_USD', pairIndex: 5500, pairQuote: 'USD' },
  { symbol: 'XAG', pair: 'XAG_USD', pairIndex: 5501, pairQuote: 'USD' },
  { symbol: 'WTI', pair: 'WTI_USD', pairIndex: 5503, pairQuote: 'USD' },
  { symbol: 'TSLA', pair: 'TSLA_USD', pairIndex: 6000, pairQuote: 'USD' },
  { symbol: 'NVDA', pair: 'NVDA_USD', pairIndex: 6002, pairQuote: 'USD' },
  { symbol: 'AAPL', pair: 'AAPL_USD', pairIndex: 6004, pairQuote: 'USD' },
  { symbol: 'AMZN', pair: 'AMZN_USD', pairIndex: 6005, pairQuote: 'USD' },
  { symbol: 'COIN', pair: 'COIN_USD', pairIndex: 6010, pairQuote: 'USD' },
] as const;

/**
 * Reviewed Supra exchange-rate pairs pinned from the same official table.
 * These project `${base}/${quote}` reference rates; they must never be labelled
 * as USD prices. `rETH_WETH` (pair 291) is an exchange rate, not `RETH/USD`.
 */
export interface SupraReviewedRatePair {
  base: string;
  quote: string;
  pair: string;
  pairIndex: number;
}

export const REVIEWED_SUPRA_RATE_PAIRS: readonly SupraReviewedRatePair[] = [
  { base: 'ETH', quote: 'BTC', pair: 'ETH_BTC', pairIndex: 115 },
  { base: 'WSTETH', quote: 'WETH', pair: 'wstETH_WETH', pairIndex: 290 },
  { base: 'RETH', quote: 'WETH', pair: 'rETH_WETH', pairIndex: 291 },
  { base: 'WSTETH', quote: 'STETH', pair: 'wstETH_stETH', pairIndex: 325 },
  { base: 'WEETH', quote: 'WETH', pair: 'weETH_WETH', pairIndex: 443 },
  { base: 'RSETH', quote: 'WETH', pair: 'rsETH_WETH', pairIndex: 468 },
  { base: 'EZETH', quote: 'WETH', pair: 'ezETH_WETH', pairIndex: 469 },
] as const;

export const SUPRA_INDEX_TO_SYMBOL: Record<number, string> = Object.fromEntries(
  Object.entries(SUPRA_PAIR_INDEX_MAP).map(([symbol, index]) => [index, symbol])
);

export async function getSupraPairIndexAsync(symbol: string): Promise<number | null> {
  const upperSymbol = symbol.toUpperCase();

  // Database-first: prefer the DB value so feed-discovery updates take effect.
  try {
    const feed = await resolveFeed('supra', upperSymbol, 0);
    if (feed) {
      const pairIndex =
        typeof feed.metadata?.pairIndex === 'number'
          ? (feed.metadata.pairIndex as number)
          : parseInt(feed.address, 10);
      if (!isNaN(pairIndex)) {
        return pairIndex;
      }
    }
  } catch {
    // Database lookup failed, fall through to hardcoded
  }

  // Hardcoded fallback when database is unavailable or has no entry.
  const hardcodedIndex = SUPRA_PAIR_INDEX_MAP[upperSymbol];
  if (hardcodedIndex !== undefined) {
    return hardcodedIndex;
  }

  return null;
}
