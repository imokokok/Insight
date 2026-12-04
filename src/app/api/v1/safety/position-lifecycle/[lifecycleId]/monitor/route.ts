import { type NextRequest, NextResponse } from 'next/server';

import { enforceCapabilityRateLimit } from '@/lib/api/capabilityRateLimit';
import { ApiResponseBuilder, createOptionsHandler } from '@/lib/api/handler';
import {
  lifecycleErrorResponse,
  requireBearerToken,
} from '@/lib/api/services/positionLifecycleHttp';
import { pollPositionLifecycleMonitor } from '@/lib/api/services/positionLifecycleService';
import { CACHE_PRESETS } from '@/lib/api/utils';

/**
 * Poll the signal embedded in a Position Lifecycle. This route is scoped to
 * the lifecycle id and accepts its one-time token; the route accepts no standalone monitor identifier.
 */

export const maxDuration = 60;
export const OPTIONS = createOptionsHandler();

export const GET = async (
  request: NextRequest,
  routeContext: { params: Promise<Record<string, string>> }
): Promise<NextResponse> => {
  const requestId = request.headers.get('x-request-id') ?? undefined;
  const rateLimitResponse = await enforceCapabilityRateLimit(request);
  if (rateLimitResponse) return rateLimitResponse;
  const { lifecycleId } = await routeContext.params;
  try {
    const token = requireBearerToken(request);
    const result = await pollPositionLifecycleMonitor(lifecycleId, token);
    return NextResponse.json(
      ApiResponseBuilder.success(result, {
        requestId,
        meta: {
          lifecycleId,
          recommendation: result.signal.recommendation,
          pollCount: result.monitor.pollCount,
          pollCap: result.monitor.pollCap,
        },
      }),
      { headers: { 'Cache-Control': CACHE_PRESETS.noStore } }
    );
  } catch (error) {
    const mapped = lifecycleErrorResponse(error, requestId);
    if (mapped) return mapped;
    throw error;
  }
};
