import { type NextRequest, NextResponse } from 'next/server';

import { enforceCapabilityRateLimit } from '@/lib/api/capabilityRateLimit';
import { ApiResponseBuilder, createOptionsHandler } from '@/lib/api/handler';
import {
  lifecycleErrorResponse,
  requireBearerToken,
} from '@/lib/api/services/positionLifecycleHttp';
import { closePositionLifecycle } from '@/lib/api/services/positionLifecycleService';
import { CACHE_PRESETS } from '@/lib/api/utils';

/**
 * Close the lifecycle (idempotent) and return monitor, guard, and receipt usage. Also
 * works on an expired lifecycle — the summary is the record of what the
 * lifecycle covered.
 */

export const OPTIONS = createOptionsHandler();

/** Close the position lifecycle and return its combined summary. */
export const POST = async (
  request: NextRequest,
  routeContext: { params: Promise<Record<string, string>> }
): Promise<NextResponse> => {
  const requestId = request.headers.get('x-request-id') ?? undefined;
  const rateLimitResponse = await enforceCapabilityRateLimit(request);
  if (rateLimitResponse) return rateLimitResponse;
  const { lifecycleId } = await routeContext.params;
  try {
    const token = requireBearerToken(request);
    const summary = await closePositionLifecycle(lifecycleId, token);
    return NextResponse.json(
      ApiResponseBuilder.success(summary, {
        requestId,
        meta: {
          lifecycleId: summary.lifecycleId,
          guardUsed: summary.guardUsed,
          receiptState: summary.receiptState,
          monitorPolls: summary.monitor?.pollsIssued ?? 0,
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
