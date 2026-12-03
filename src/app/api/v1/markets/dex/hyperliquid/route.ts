import { type NextRequest, NextResponse } from 'next/server';

import {
  ApiResponseBuilder,
  createApiHandler,
  createOptionsHandler,
  V1_READ_ONLY_MIDDLEWARES,
} from '@/lib/api/handler';
import { createCachedJsonResponse } from '@/lib/api/utils';
import { getHyperliquidHip3MarketEvidence } from '@/lib/dex/hyperliquidHip3Market';
import {
  getHyperliquidPerpMarketSnapshot,
  hyperliquidPerpMarketProfile,
  HYPERLIQUID_REVIEWED_PERP_MARKETS,
  type HyperliquidReviewedPerpMarket,
} from '@/lib/dex/hyperliquidPerpMarket';

export const OPTIONS = createOptionsHandler();

function requestedMarket(request: NextRequest): HyperliquidReviewedPerpMarket | null {
  const market = request.nextUrl.searchParams.get('market') ?? 'BTC';
  return HYPERLIQUID_REVIEWED_PERP_MARKETS.includes(market as HyperliquidReviewedPerpMarket)
    ? (market as HyperliquidReviewedPerpMarket)
    : null;
}

/**
 * Read-only Hyperliquid mainnet perpetual-market evidence. `market` is a
 * reviewed allowlist selector (BTC, ETH, or HYPE), never an arbitrary upstream
 * query parameter. No endpoint here signs, simulates, or submits an order.
 */
export const GET = createApiHandler(
  async (request: NextRequest, context) => {
    const dex = request.nextUrl.searchParams.get('dex');
    const hip3Coin = request.nextUrl.searchParams.get('coin');
    if (dex !== null || hip3Coin !== null) {
      if (!dex || !hip3Coin) {
        return NextResponse.json(
          ApiResponseBuilder.error('INVALID_MARKET', 'HIP-3 requests require both dex and coin.'),
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      try {
        const evidence = await getHyperliquidHip3MarketEvidence({ dex, coin: hip3Coin });
        return NextResponse.json(
          ApiResponseBuilder.success(
            {
              ...evidence,
              caveats: [
                'This is read-only HyperCore DEX and market evidence. It does not produce an execution authorization.',
                'HIP-3 deployers define and operate each market oracle. REVIEW_REQUIRED remains the status until this exact DEX and contract have a reviewed oracle and settlement profile.',
                'Reported mark, oracle, funding, open interest, and order-book values come from Hyperliquid Info API responses and are not independently authenticated by Insight.',
              ],
            },
            { requestId: context.requestId }
          ),
          { headers: { 'Cache-Control': 'no-store' } }
        );
      } catch {
        return NextResponse.json(
          ApiResponseBuilder.error(
            'HYPERLIQUID_HIP3_MARKET_UNAVAILABLE',
            'Fresh HIP-3 DEX or market evidence could not be resolved from Hyperliquid.'
          ),
          { status: 503, headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }
    const market = requestedMarket(request);
    if (!market) {
      return NextResponse.json(
        ApiResponseBuilder.error(
          'INVALID_MARKET',
          'market must be one of the reviewed Hyperliquid perpetual markets: BTC, ETH, or HYPE.'
        ),
        { status: 400 }
      );
    }
    try {
      const snapshot = await getHyperliquidPerpMarketSnapshot(hyperliquidPerpMarketProfile(market));
      return createCachedJsonResponse(
        ApiResponseBuilder.success(
          {
            ...snapshot,
            caveats: [
              'Hyperliquid perpetual-market evidence is read-only CLOB context, not an oracle-consensus vote or venue-independent fair price.',
              'Book-impact estimates consume at most the published L2 levels and exclude fees, funding, margin, matching priority, and future book changes.',
              'Funding, open interest, mark, and oracle values are exchange-reported perpetual context, not independently verified on-chain data.',
            ],
          },
          { requestId: context.requestId }
        ),
        { preset: 'realtime' }
      );
    } catch {
      return NextResponse.json(
        ApiResponseBuilder.error(
          'HYPERLIQUID_MARKET_UNAVAILABLE',
          'Fresh Hyperliquid perpetual-market evidence is currently unavailable.'
        ),
        { status: 503 }
      );
    }
  },
  { middlewares: V1_READ_ONLY_MIDDLEWARES }
);
