import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import { readRobinhoodUsdgBenchmarkLegForProbe } from '@/lib/dex/telegramDexAssessment';
import {
  getUniswapV3MarketSnapshot,
  reviewedUniswapV3PublicProfile,
} from '@/lib/dex/uniswapV3Market';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const PROFILE_ID = 'robinhood-uniswap-v3-weth-usdg-100' as const;

function safeReason(error: unknown, fallback = 'ROBINHOOD_PROBE_FAILED'): string {
  if (error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)) return error.message;
  return fallback;
}

async function readSnapshot() {
  try {
    return await getUniswapV3MarketSnapshot(reviewedUniswapV3PublicProfile(PROFILE_ID), {
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new Error(safeReason(error, 'ROBINHOOD_SNAPSHOT_FAILED'));
  }
}

async function readBenchmarkLeg() {
  try {
    return await readRobinhoodUsdgBenchmarkLegForProbe({ signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new Error(safeReason(error, 'ROBINHOOD_BENCHMARK_LEG_FAILED'));
  }
}

/**
 * Authenticated production probe for the reviewed Robinhood Chain WETH/USDG
 * quote route. Exercises the exact snapshot path (pool provenance, runtime
 * code identity, TWAP, quotes, block freshness) and the reviewed USDG/USD
 * benchmark leg. Returns only identity and timing data.
 */
export async function GET(request: Request) {
  const authResponse = verifyCronSecret(request);
  if (authResponse) return authResponse;

  try {
    const snapshot = await readSnapshot();
    const leg = await readBenchmarkLeg();
    const feedAgeSeconds = (Date.now() - Date.parse(leg.observedAt)) / 1_000;
    if (!Number.isFinite(feedAgeSeconds) || feedAgeSeconds < -60 || feedAgeSeconds > 86_400) {
      throw new Error('ROBINHOOD_BENCHMARK_LEG_STALE');
    }

    return NextResponse.json(
      {
        status: 'ok',
        checkedAt: new Date().toISOString(),
        profile: PROFILE_ID,
        chainId: snapshot.chainId,
        venue: snapshot.venue,
        pool: snapshot.contracts.pool,
        feeTier: snapshot.contracts.feeTier,
        codeIdentityVerified: Boolean(snapshot.contracts.codeIdentity),
        block: snapshot.block,
        sourceFreshnessSeconds: snapshot.sourceFreshnessSeconds,
        quoteCount: snapshot.quotes.length,
        benchmarkLeg: {
          provider: 'chainlink-data-feeds:4663:usdg-usd',
          observedAt: leg.observedAt,
          ageSeconds: Math.max(0, Math.round(feedAgeSeconds)),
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
