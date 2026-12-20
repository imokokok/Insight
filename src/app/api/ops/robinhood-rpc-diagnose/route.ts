import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import {
  getUniswapV3MarketSnapshot,
  reviewedUniswapV3PublicProfile,
  UniswapV3MarketRpcClient,
} from '@/lib/dex/uniswapV3Market';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const PROFILE_ID = 'robinhood-uniswap-v3-weth-usdg-100' as const;

export async function GET(request: Request) {
  const auth = verifyCronSecret(request);
  if (auth) return auth;

  const profile = reviewedUniswapV3PublicProfile(PROFILE_ID);
  const rpc = new UniswapV3MarketRpcClient(profile.chainId, profile.rpcEndpoints);
  const started = Date.now();
  try {
    const snapshot = await getUniswapV3MarketSnapshot(profile, {
      rpc,
      signal: AbortSignal.timeout(60_000),
    });
    return NextResponse.json(
      {
        status: 'ok',
        elapsedMs: Date.now() - started,
        quotes: snapshot.quotes.length,
        block: snapshot.block,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    return NextResponse.json(
      {
        status: 'unavailable',
        elapsedMs: Date.now() - started,
        reason: error instanceof Error ? error.message : String(error),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
