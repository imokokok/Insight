import { type NextRequest, NextResponse } from 'next/server';

import { createApiHandler } from '@/lib/api/handler';
import { loadHourlyHistoryPage, resolveHourlyHistoryDatabase } from '@/lib/d1/hourlyHistory';
import { getBlockchainByChainId } from '@/lib/oracles/constants/chainMapping';

function serializeSnapshot(row: {
  snapshot_hour: string;
  provider: string;
  symbol: string;
  chain_id: number;
  price: number;
  confidence: number | null;
  data_age_seconds: number | null;
}) {
  if (
    typeof row.provider !== 'string' ||
    typeof row.symbol !== 'string' ||
    typeof row.snapshot_hour !== 'string'
  ) {
    return null;
  }
  const chainId = Number(row.chain_id);
  const price = Number(row.price);
  if (!Number.isSafeInteger(chainId) || chainId < 0 || !Number.isFinite(price) || price <= 0) {
    return null;
  }
  return {
    provider: row.provider,
    symbol: row.symbol,
    chain: getBlockchainByChainId(chainId) ?? null,
    chainId,
    price,
    timestamp: row.snapshot_hour,
    confidence: row.confidence === null ? null : Number(row.confidence),
    dataAgeSeconds: row.data_age_seconds === null ? null : Number(row.data_age_seconds),
    source: 'hourly_price_snapshots',
    verification: null,
  };
}

function extractBearerToken(request: NextRequest): string | null {
  const authHeader = request.headers.get('authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return null;
  }
  return authHeader.slice(7);
}

/** Last 24 hours of successful hourly snapshots from the D1 archive, newest first. */
async function loadExportSnapshots(limit: number) {
  const endTime = Date.now();
  const db = await resolveHourlyHistoryDatabase();
  const page = await loadHourlyHistoryPage(
    db,
    new Date(endTime - 24 * 60 * 60 * 1_000).toISOString(),
    new Date(endTime).toISOString(),
    { successOnly: true, ascending: false, limit }
  );
  return page.rows;
}

export const GET = createApiHandler(
  async (_request: NextRequest, context) => {
    // Internal page requests skip the auth middleware (skipInternalAuthAndRateLimit),
    // but the UI still sends the Supabase session token in the Authorization header.
    // External callers must authenticate via the auth middleware first.
    const accessToken = context.auth?.accessToken ?? extractBearerToken(_request);

    if (!accessToken) {
      return NextResponse.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } },
        { status: 401 }
      );
    }

    const searchParams = _request.nextUrl.searchParams;
    // Egress guard: 50,000 rows ≈ 21 MB of Supabase egress per request;
    // 10,000 (~4 MB) still covers the UI's download needs.
    const parsedLimit = parseInt(searchParams.get('limit') || '10000', 10);
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 10000) : 10000;

    let snapshotRows: Awaited<ReturnType<typeof loadExportSnapshots>>;
    try {
      snapshotRows = await loadExportSnapshots(limit);
    } catch {
      return NextResponse.json(
        {
          success: false,
          error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch price snapshot history' },
        },
        { status: 500 }
      );
    }

    // Rich `price_records` were not migrated; S5 confirmed zero rows in each
    // source. The hourly snapshot archive lives in the insight-timeseries D1
    // database since the legacy feed stores were retired (2026-12-23).
    const data: never[] = [];
    const snapshots = snapshotRows.flatMap((row) => {
      const snapshot = serializeSnapshot(row);
      return snapshot ? [snapshot] : [];
    });

    return NextResponse.json({
      exportedAt: new Date().toISOString(),
      records: data,
      count: data?.length || 0,
      snapshots,
      snapshotCount: snapshots.length,
    });
  },
  {
    middlewares: {
      logging: true,
      rateLimit: { preset: 'moderate' },
      auth: { required: true },
      cors: true,
    },
    skipInternalAuthAndRateLimit: true,
  }
);
