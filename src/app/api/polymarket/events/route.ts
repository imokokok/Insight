import { NextResponse } from 'next/server';

import { ApiResponseBuilder, createApiHandler } from '@/lib/api/handler';
import {
  discoverPolymarketEvents,
  PolymarketEventDiscoveryInputSchema,
} from '@/lib/prediction/polymarketV2/market';

export const dynamic = 'force-dynamic';
export const maxDuration = 20;

export const GET = createApiHandler(
  async (_request, context) => {
    try {
      const result = await discoverPolymarketEvents(
        context.validated!.query as ReturnType<typeof PolymarketEventDiscoveryInputSchema.parse>
      );
      return NextResponse.json(
        ApiResponseBuilder.success(result, { requestId: context.requestId }),
        {
          headers: { 'Cache-Control': 'private, no-store' },
        }
      );
    } catch {
      return NextResponse.json(
        ApiResponseBuilder.error('UPSTREAM_ERROR', 'Polymarket events could not be loaded.', {
          requestId: context.requestId,
        }),
        { status: 502, headers: { 'Cache-Control': 'private, no-store' } }
      );
    }
  },
  {
    middlewares: { logging: { logQuery: false }, rateLimit: { preset: 'moderate' } },
    validation: { query: PolymarketEventDiscoveryInputSchema },
  }
);
