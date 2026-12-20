import { createRequire as __createRequire } from 'node:module'; import { fileURLToPath as __fileURLToPath } from 'node:url'; import { dirname as __pathDirname } from 'node:path'; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __pathDirname(__filename);
var FEED_RESERVE_PLAN_SYMBOLS=new Set(`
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
`.trim().split(/\s+/)),UNBOUND_P1_ASSET_SYMBOLS=new Set(["NEAR","ZEC","XMR","LIT","VVV","UNI","PRIME","USDBC","U","USD1","LISUSD","FRXUSD","SFRXUSD","SYRUPUSDG","SPUSDG","EURE","SUSDAI","REUSD","LIMUSD","USDHL","BRZ","ARGT"]);function isUnboundP1AssetSymbol(symbol){return UNBOUND_P1_ASSET_SYMBOLS.has(symbol.trim().toUpperCase())}function isFeedReservePlanAssetSymbol(symbol){let normalized=symbol.trim().toUpperCase();return FEED_RESERVE_PLAN_SYMBOLS.has(normalized)||/^PT-KHYPE-[A-Z0-9-]+$/.test(normalized)}export{isUnboundP1AssetSymbol,isFeedReservePlanAssetSymbol};
