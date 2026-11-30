import { NextResponse } from 'next/server';

import { ApiResponseBuilder } from '@/lib/api/handler';
import { CACHE_PRESETS } from '@/lib/api/utils';

import { type ProductLimitError, type ProductLimitScope } from './productLimits';

const MESSAGES: Record<ProductLimitScope, string> = {
  open_lifecycles: 'This API key already holds the maximum number of open 24h position lifecycles.',
};

/**
 * Map a product-limit refusal onto HTTP 429.
 *
 * Lifecycle concurrency refusals carry no `Retry-After`: a slot frees only
 * when the caller closes a lifecycle or it expires after 24h.
 */
export function productLimitErrorResponse(
  error: ProductLimitError,
  requestId?: string
): NextResponse {
  const response = NextResponse.json(
    ApiResponseBuilder.error('PRODUCT_CONCURRENCY_LIMIT', MESSAGES[error.scope], {
      requestId,
      retryable: true,
      details: {
        scope: error.scope,
        limit: error.limit,
        current: error.current,
        hint:
          'Release a slot first: close an open lifecycle or wait for its 24h expiry. ' +
          'No Retry-After is sent because slots do not free on a timer.',
      },
    }),
    { status: 429, headers: { 'Cache-Control': CACHE_PRESETS.noStore } }
  );
  return response;
}
