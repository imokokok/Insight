import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import { readJupiterBorrowMarket } from '@/lib/lending/jupiterBorrowMarketData';
import { readJupiterLendEarnMarket } from '@/lib/lending/jupiterLendMarketData';
import { JUPITER_LEND_BORROW_MARKETS } from '@/lib/lending/jupiterLendReviewedMarkets';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const EARN_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const BORROW_VAULT = JUPITER_LEND_BORROW_MARKETS['1']!;

function safeReason(error: unknown): string {
  if (error instanceof Error && /^[A-Z_]+$/.test(error.message)) return error.message;
  return 'JUPITER_LEND_PROBE_FAILED';
}

/** Authenticated production probe for the exact Jupiter Lend calls Telegram depends on. */
export async function GET(request: Request) {
  const authResponse = verifyCronSecret(request);
  if (authResponse) return authResponse;

  const apiKey = process.env.JUPITER_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json(
      { status: 'unavailable', code: 'JUPITER_API_KEY_MISSING' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const [earn, borrow] = await Promise.all([
      readJupiterLendEarnMarket(EARN_MINT, apiKey),
      readJupiterBorrowMarket(
        {
          market: BORROW_VAULT.market,
          vaultId: BORROW_VAULT.vaultId,
          collateralMint: BORROW_VAULT.collateralMint,
          debtMint: BORROW_VAULT.debtMint,
        },
        apiKey
      ),
    ]);
    return NextResponse.json(
      {
        status: 'ok',
        checkedAt: new Date().toISOString(),
        earn: {
          source: earn.source,
          marketId: earn.marketId,
          assetMint: earn.assetMint,
          retrievedAt: earn.retrievedAt,
        },
        borrow: {
          source: borrow.source,
          market: borrow.market,
          vaultId: borrow.vaultId,
          retrievedAt: borrow.retrievedAt,
        },
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    return NextResponse.json(
      { status: 'unavailable', code: safeReason(error) },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
