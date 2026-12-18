import { getSupportedOracleProviders } from '@/lib/oracles/factory';
import type { OracleProvider } from '@/types/oracle';

export const REPORT_ASSETS = [
  // Major crypto
  'BTC',
  'ETH',
  'SOL',
  'BNB',
  'XRP',
  'DOGE',
  'LINK',
  // Stablecoins (depeg risk)
  'USDC',
  'USDT',
  'DAI',
  // Wrapped / liquid-staking assets (peg risk)
  'WBTC',
  'CBBTC',
  'TBTC',
  'STETH',
  'WSTETH',
  'CBETH',
  // Major DeFi collateral/borrow assets (liquidation risk)
  'AAVE',
  'UNI',
] as const;

// The collector constructs each client before checking the feed registry.
// Keep enum members without a factory constructor out of the collection loop.
export const REPORT_PROVIDERS: OracleProvider[] = getSupportedOracleProviders();

// Candidate symbols explicitly listed in the Feed reserve plan. This is only
// an exclusion filter for existing health probes, not an active-market or
// chain/contract identity approval. It never adds a provider or a probe.
const FEED_RESERVE_PLAN_SYMBOLS = new Set(
  `
AAPL AAVE AERO AMZN ARB ARGT ASBNB ASTER BEHYPE BNB
BRENTOIL BRZ BTC BTCB CAKE CBBTC CBETH CBXRP CL COIN
DAI DOGE ETH EURC EURE EZETH FDUSD FRXUSD GHO GLV[USDG-USDG]
GLV[WBTC-USDC] GLV[WETH-USDC] GOLD GOOGL HYPE JITOSOL JLP JUPSOL KBTC KHYPE
LBTC LIMUSD LINK LISUSD LIT LSTHYPE LTC MATIC MATICX META
MGLO MSFT MSOL NEAR NVDA NVDAB PEPE POL PRIME PYUSD
QQQ RETH REUSD RSETH RUNE SAVETH SFRXUSD SILVER SOL SOLVBTC
SP500 SPCX SPUSDG SPY STETH SUSDAI SYRUPUSDG TBTC THBILL TSLA
U UBTC UETH UNI USD1 USDBC USDC USDE USDG USDHL
USDS USDT USDT0 USOL VVV WBETH WBNB WBTC WEETH WETH
WETH-WETH-GMX-V2 WHYPE WMATIC WPOL WRSETH WSTETH WSTHYPE WSUPEROETHB XAUT XMR
XAG XAU XRP XSOLVBTC XYZ100 ZEC WTI BRENT
`
    .trim()
    .split(/\s+/)
);

export function isFeedReservePlanAssetSymbol(symbol: string): boolean {
  const normalized = symbol.trim().toUpperCase();
  return FEED_RESERVE_PLAN_SYMBOLS.has(normalized) || /^PT-KHYPE-[A-Z0-9-]+$/.test(normalized);
}
