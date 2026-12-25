import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import { getFeedReadTelemetrySnapshot } from '@/lib/oracles/feedReadTelemetry';
import { getFeedReadMetricsSnapshot } from '@/lib/oracles/readPublicFeedPrice';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Authenticated operational view of fail-closed feed read rejections and
 * shared-layer cache/read outcomes. Non-destructive and never cached: polling
 * this endpoint cannot drain or reset what it observes. Counts are per Node
 * isolate; fleet-wide alerting should key on `feed_read_rejection` warn logs.
 */
export async function GET(request: Request) {
  const authResponse = verifyCronSecret(request);
  if (authResponse) return authResponse;

  return NextResponse.json(
    {
      scope: 'instance-local',
      scopeNote:
        'Counts cover only the Node isolate serving this request since cold start. For fleet-wide alerting use structured feed_read_rejection warn events.',
      generatedAtMs: Date.now(),
      readMetrics: getFeedReadMetricsSnapshot(),
      telemetry: getFeedReadTelemetrySnapshot(),
    },
    { headers: { 'Cache-Control': 'private, no-store, max-age=0' } }
  );
}
