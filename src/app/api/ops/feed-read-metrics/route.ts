import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import {
  getFeedCriticalSinkStatsSnapshot,
  listRecentPersistedCriticalEvents,
} from '@/lib/oracles/feedCriticalEventSink';
import { getFeedReadTelemetrySnapshot } from '@/lib/oracles/feedReadTelemetry';
import { getFeedReadMetricsSnapshot } from '@/lib/oracles/readPublicFeedPrice';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Authenticated operational view of fail-closed feed read rejections and
 * shared-layer cache/read outcomes. Non-destructive and never cached: polling
 * this endpoint cannot drain or reset what it observes. Counters are per Worker
 * isolate; pass `?persisted=1` to also read cross-isolate durable critical
 * rejections from D1 (the only branch that issues a D1 read).
 */
export async function GET(request: Request) {
  const authResponse = verifyCronSecret(request);
  if (authResponse) return authResponse;

  const url = new URL(request.url);
  const includePersisted = url.searchParams.get('persisted') === '1';
  const persistedCritical = includePersisted
    ? await listRecentPersistedCriticalEvents(20)
    : undefined;

  return NextResponse.json(
    {
      scope: 'instance-local',
      scopeNote:
        'Counters cover only the Worker isolate serving this request since cold start. Durable cross-isolate identity_mismatch/block_mismatch events are stored in D1 feed_read_critical_events (query with ?persisted=1); Workers Logs are head-sampled at 0.1.',
      generatedAtMs: Date.now(),
      readMetrics: getFeedReadMetricsSnapshot(),
      telemetry: getFeedReadTelemetrySnapshot(),
      criticalSink: getFeedCriticalSinkStatsSnapshot(),
      ...(persistedCritical ? { persistedCritical } : {}),
    },
    { headers: { 'Cache-Control': 'private, no-store, max-age=0' } }
  );
}
