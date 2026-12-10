/**
 * Reviewed, read-only HIP-3 market scope. Dynamic exchange markets remain
 * discoverable, but only entries here may enter the Telegram risk assessment.
 * Chain 56 feeds are independently maintained in Insight's oracle registry.
 */
export const HYPERLIQUID_HIP3_PERPS_PROTOCOL_ID = 'hyperliquid-hip3-perps-mainnet' as const;
export const HYPERLIQUID_HIP3_ORACLE_CHAIN_ID = 56 as const;
export const HYPERLIQUID_HIP3_MAX_NOTIONAL_USD = 250_000;

export const HYPERLIQUID_HIP3_REVIEWED_MARKETS = {
  'xyz:AAPL': { dex: 'xyz', coin: 'AAPL', maxLeverage: 3, collateralToken: 0 },
  'xyz:AMZN': { dex: 'xyz', coin: 'AMZN', maxLeverage: 3, collateralToken: 0 },
  'xyz:TSLA': { dex: 'xyz', coin: 'TSLA', maxLeverage: 3, collateralToken: 0 },
  'xyz:GOOGL': { dex: 'xyz', coin: 'GOOGL', maxLeverage: 3, collateralToken: 0 },
  'xyz:NVDA': { dex: 'xyz', coin: 'NVDA', maxLeverage: 3, collateralToken: 0 },
  'xyz:COIN': { dex: 'xyz', coin: 'COIN', maxLeverage: 3, collateralToken: 0 },
} as const satisfies Record<
  string,
  { dex: string; coin: string; maxLeverage: number; collateralToken: number }
>;

export type HyperliquidHip3ReviewedMarket = keyof typeof HYPERLIQUID_HIP3_REVIEWED_MARKETS;

export function hyperliquidHip3MarketProfile(
  dex: string,
  coin: string
): (typeof HYPERLIQUID_HIP3_REVIEWED_MARKETS)[HyperliquidHip3ReviewedMarket] | null {
  const key = `${dex.trim().toLowerCase()}:${coin.trim().toUpperCase()}`;
  return Object.hasOwn(HYPERLIQUID_HIP3_REVIEWED_MARKETS, key)
    ? HYPERLIQUID_HIP3_REVIEWED_MARKETS[key as HyperliquidHip3ReviewedMarket]
    : null;
}

export function isHyperliquidHip3ReviewedDex(dex: string): boolean {
  return Object.values(HYPERLIQUID_HIP3_REVIEWED_MARKETS).some(
    (market) => market.dex === dex.trim().toLowerCase()
  );
}
