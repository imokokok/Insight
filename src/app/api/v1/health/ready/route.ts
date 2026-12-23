import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import { createApiHandler, createOptionsHandler } from '@/lib/api/handler';
import { MAX_SNAPSHOT_AGE_MS } from '@/lib/api/health/readinessThresholds';
import { ApiResponseBuilder } from '@/lib/api/response';
import { CACHE_PRESETS } from '@/lib/api/utils';
import { FEED_REGISTRY_KEY } from '@/lib/d1/feedRegistry';
import { resolveInsightTimeseriesD1Database } from '@/lib/d1/insightTimeseriesD1';

const CHECK_TIMEOUT_MS = 2500;

type DependencyCheck = 'ok' | 'stale' | 'unavailable' | 'unknown';

/** Registry freshness budget: hourly publications, so one day is generous. */
const REGISTRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const OPTIONS = createOptionsHandler();

// Keep the middleware path independent of the data plane so this endpoint can
// report dependency unavailability (below) instead of timing out before its
// bounded readiness query runs.
export const GET = createApiHandler(
  async (request, context) => {
    // Public health monitors need only a liveness answer. The operationally
    // detailed dependency probe is an internal cron surface.
    if (request.nextUrl.searchParams.get('deep') !== '1') {
      const response = NextResponse.json(
        ApiResponseBuilder.success({ status: 'live' }, { requestId: context.requestId })
      );
      response.headers.set('Cache-Control', CACHE_PRESETS.noStore);
      return response;
    }

    const authResponse = verifyCronSecret(request);
    if (authResponse) return authResponse;

    const startedAt = Date.now();

    try {
      const db = await withTimeout(resolveInsightTimeseriesD1Database(), CHECK_TIMEOUT_MS);

      let registry: DependencyCheck = 'unknown';
      let snapshots: DependencyCheck = 'unknown';
      let latestSnapshotAt: number | null = null;

      try {
        const state = await withTimeout(
          db
            .prepare(
              'SELECT active_version, published_at_ms FROM feed_registry_state WHERE registry_key = ? LIMIT 1'
            )
            .bind(FEED_REGISTRY_KEY)
            .first<{ active_version: string; published_at_ms: number }>(),
          CHECK_TIMEOUT_MS
        );
        const publishedAtMs = state?.published_at_ms;
        registry =
          publishedAtMs && Number.isFinite(publishedAtMs)
            ? Date.now() - publishedAtMs <= REGISTRY_MAX_AGE_MS
              ? 'ok'
              : 'stale'
            : 'unavailable';
      } catch {
        registry = 'unavailable';
      }

      try {
        const row = await withTimeout(
          db
            .prepare('SELECT MAX(snapshot_hour) AS latest FROM hourly_price_snapshots')
            .first<{ latest: string | null }>(),
          CHECK_TIMEOUT_MS
        );
        latestSnapshotAt = row?.latest ? Date.parse(row.latest) : null;
        const snapshotAgeMs = latestSnapshotAt === null ? null : Date.now() - latestSnapshotAt;
        snapshots =
          snapshotAgeMs !== null && snapshotAgeMs >= 0 && snapshotAgeMs <= MAX_SNAPSHOT_AGE_MS
            ? 'ok'
            : 'stale';
      } catch {
        snapshots = 'unavailable';
      }

      const ready = registry === 'ok' && snapshots === 'ok';

      const response = NextResponse.json(
        ready
          ? ApiResponseBuilder.success(
              {
                status: 'ready',
                runtime: { node: process.version },
                checks: { registry, snapshots },
                latestSnapshotAt:
                  latestSnapshotAt === null ? null : new Date(latestSnapshotAt).toISOString(),
                latencyMs: Date.now() - startedAt,
              },
              { requestId: context.requestId }
            )
          : ApiResponseBuilder.error('SERVICE_UNAVAILABLE', 'Service dependencies are not ready', {
              retryable: true,
              requestId: context.requestId,
              details: {
                runtime: { node: process.version },
                checks: { registry, snapshots },
                latestSnapshotAt:
                  latestSnapshotAt === null ? null : new Date(latestSnapshotAt).toISOString(),
              },
            }),
        { status: ready ? 200 : 503 }
      );
      response.headers.set('Cache-Control', CACHE_PRESETS.noStore);
      return response;
    } catch {
      const response = NextResponse.json(
        ApiResponseBuilder.error('SERVICE_UNAVAILABLE', 'Service dependencies are not ready', {
          retryable: true,
          requestId: context.requestId,
          details: {
            runtime: { node: process.version },
            checks: { registry: 'unavailable', snapshots: 'unavailable' },
          },
        }),
        { status: 503 }
      );
      response.headers.set('Cache-Control', CACHE_PRESETS.noStore);
      return response;
    }
  },
);

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('Dependency check timed out')), timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}
