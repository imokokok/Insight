import { NextResponse } from 'next/server';

import { fetchSynthetixMainnetMarkets } from '@/lib/dex/synthetixPerpMarket';

export const runtime = 'nodejs';
export const maxDuration = 10;
export const dynamic = 'force-dynamic';

const CATALOG_CACHE_TTL_MS = 30_000;
const CATALOG_CACHE_HEADERS = {
  'Cache-Control': 'public, max-age=15, s-maxage=30, stale-while-revalidate=60',
};

type MarketOption = { assetSymbol: string; symbol: string };

let cachedMarkets: { expiresAt: number; markets: MarketOption[] } | null = null;
let catalogRequest: Promise<MarketOption[]> | null = null;

async function readCurrentMarkets(): Promise<MarketOption[]> {
  if (cachedMarkets && cachedMarkets.expiresAt > Date.now()) return cachedMarkets.markets;
  if (!catalogRequest) {
    catalogRequest = fetchSynthetixMainnetMarkets()
      .then((catalog) => {
        const seen = new Set<string>();
        const markets = catalog.flatMap((market) => {
          const assetSymbol = market.baseAsset.trim().toUpperCase();
          const symbol = market.symbol.trim().toUpperCase();
          if (
            !market.isOpen ||
            market.isCloseOnly ||
            market.quoteAsset !== 'USDT' ||
            market.settleAsset !== 'USDT' ||
            !/^[A-Z0-9][A-Z0-9.-]{0,15}$/.test(assetSymbol) ||
            symbol !== `${assetSymbol}-USDT` ||
            seen.has(assetSymbol)
          ) {
            return [];
          }
          seen.add(assetSymbol);
          return [{ assetSymbol, symbol }];
        });
        if (markets.length === 0) throw new Error('SYNTHETIX_MARKETS_UNAVAILABLE');
        return markets.slice(0, 100);
      })
      .finally(() => {
        catalogRequest = null;
      });
  }
  const markets = await catalogRequest;
  cachedMarkets = { expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, markets };
  return markets;
}

/** Public, read-only list of currently open USDT-settled Synthetix markets. */
export async function GET() {
  try {
    const markets = await readCurrentMarkets();
    return NextResponse.json(
      { success: true, data: { markets } },
      { headers: CATALOG_CACHE_HEADERS }
    );
  } catch {
    return NextResponse.json(
      { success: false, code: 'SYNTHETIX_MARKETS_UNAVAILABLE' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
