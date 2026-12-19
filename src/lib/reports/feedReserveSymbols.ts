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

// P1 assets require an enabled market, exact asset identity and a consumer
// binding. The current collector has no such binding, so defer these assets
// until it can supply that evidence. An active price feed alone is insufficient.
const UNBOUND_P1_ASSET_SYMBOLS = new Set([
  'NEAR',
  'ZEC',
  'XMR',
  'LIT',
  'VVV',
  'UNI',
  'PRIME',
  'USDBC',
  'U',
  'USD1',
  'LISUSD',
  'FRXUSD',
  'SFRXUSD',
  'SYRUPUSDG',
  'SPUSDG',
  'EURE',
  'SUSDAI',
  'REUSD',
  'LIMUSD',
  'USDHL',
  'BRZ',
  'ARGT',
]);

export function isUnboundP1AssetSymbol(symbol: string): boolean {
  return UNBOUND_P1_ASSET_SYMBOLS.has(symbol.trim().toUpperCase());
}

export function isFeedReservePlanAssetSymbol(symbol: string): boolean {
  const normalized = symbol.trim().toUpperCase();
  return FEED_RESERVE_PLAN_SYMBOLS.has(normalized) || /^PT-KHYPE-[A-Z0-9-]+$/.test(normalized);
}
