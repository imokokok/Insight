import { verifyWorkerCronTrigger } from '@/lib/api/cronAuth';
import {
  computeFeedOperationsHealth,
  FEED_OPERATIONS_WATCH_QUERY,
  type FeedOperationsHealthRow,
} from '@/lib/d1/feedOperationsWatch';

export const maxDuration = 60;

/**
 * Internal feed-operations stale check invoked by the insight-web Cloudflare
 * Cron Trigger ('7,37 * * * *') through src/worker.ts. Reads the same D1
 * registry/publication and hourly snapshot state as the retained manual
 * feed-operations-watch workflow_dispatch entry.
 */
export async function GET(request: Request): Promise<Response> {
  const denied = await verifyWorkerCronTrigger(request);
  if (denied) return denied;

  let binding: unknown;
  try {
    const workerModule = (await import('cloudflare:workers')) as {
      env?: Record<string, unknown>;
    };
    binding = workerModule.env?.INSIGHT_TIMESERIES;
  } catch {
    binding = undefined;
  }
  if (
    !binding ||
    typeof binding !== 'object' ||
    typeof (binding as { prepare?: unknown }).prepare !== 'function'
  ) {
    return Response.json(
      { success: false, error: 'FEED_OPS_D1_UNAVAILABLE' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const result = await (
      binding as {
        prepare: (sql: string) => { all: () => Promise<{ results?: FeedOperationsHealthRow[] }> };
      }
    )
      .prepare(FEED_OPERATIONS_WATCH_QUERY)
      .all();
    const health = computeFeedOperationsHealth(result.results?.[0], Date.now());
    console.info(
      JSON.stringify({
        event: 'cf_cron_feed_operations_watch',
        ...health,
      })
    );
    return Response.json(
      { success: true, ...health },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch {
    console.error('Feed operations watch stale check failed');
    return Response.json(
      { success: false, error: 'FEED_OPS_CHECK_FAILED' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
