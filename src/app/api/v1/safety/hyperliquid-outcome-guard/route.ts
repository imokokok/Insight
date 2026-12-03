import { type NextRequest, NextResponse } from 'next/server';

import {
  createApiHandler as createValidatedApiHandler,
  ApiResponseBuilder,
  createApiHandler,
  createOptionsHandler,
  V1_STANDARD_MIDDLEWARES,
} from '@/lib/api/handler';
import { CACHE_PRESETS } from '@/lib/api/utils';
import {
  assessHyperliquidOutcomeGuard,
  HyperliquidOutcomeExactOrderInputSchema,
  HyperliquidOutcomeGuardInputSchema,
  prepareHyperliquidOutcomeIoc,
} from '@/lib/prediction/hyperliquidOutcomeGuard';

/** Reads outcome metadata and side books from the explicitly selected network. */
export const maxDuration = 30;
export const OPTIONS = createOptionsHandler();

export const GET = createApiHandler(
  async (_request: NextRequest, context) => {
    try {
      const result = await assessHyperliquidOutcomeGuard(context.validated!.query!);
      return NextResponse.json(
        ApiResponseBuilder.success(result, {
          requestId: context.requestId,
          meta: { verdict: result.verdict, execution: 'not_performed' },
        }),
        { headers: { 'Cache-Control': CACHE_PRESETS.noStore } }
      );
    } catch {
      return NextResponse.json(
        ApiResponseBuilder.error(
          'HYPERLIQUID_OUTCOME_UNAVAILABLE',
          'HIP-4 outcome metadata or a fresh selected-network book could not be verified.'
        ),
        { status: 503, headers: { 'Cache-Control': CACHE_PRESETS.noStore } }
      );
    }
  },
  {
    middlewares: V1_STANDARD_MIDDLEWARES,
    validation: { query: HyperliquidOutcomeGuardInputSchema },
  }
);

export const POST = createValidatedApiHandler(
  async (_request: NextRequest, context) => {
    try {
      const result = await prepareHyperliquidOutcomeIoc(context.validated!.body!);
      return NextResponse.json(
        ApiResponseBuilder.success(result, {
          requestId: context.requestId,
          meta: { verdict: result.verdict, execution: 'not_performed' },
        }),
        { headers: { 'Cache-Control': CACHE_PRESETS.noStore } }
      );
    } catch {
      return NextResponse.json(
        ApiResponseBuilder.error(
          'HYPERLIQUID_OUTCOME_UNAVAILABLE',
          'HIP-4 outcome metadata or a fresh selected-network book could not be verified.'
        ),
        { status: 503, headers: { 'Cache-Control': CACHE_PRESETS.noStore } }
      );
    }
  },
  {
    middlewares: V1_STANDARD_MIDDLEWARES,
    validation: { body: HyperliquidOutcomeExactOrderInputSchema },
  }
);
