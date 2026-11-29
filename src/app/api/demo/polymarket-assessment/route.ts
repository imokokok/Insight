import { NextResponse } from 'next/server';

import { ApiResponseBuilder, createApiHandler } from '@/lib/api/handler';
import { attestPolymarketMarketAssessment } from '@/lib/prediction/polymarketMarketAssessmentAttestation';
import {
  assessPolymarketMarket,
  PolymarketAssessmentInputSchema,
} from '@/lib/prediction/polymarketV2/market';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** Session-authenticated, rate-limited website assessment for one binary child market. */
export const POST = createApiHandler(
  async (_request, context) => {
    try {
      const input = context.validated!.body as ReturnType<
        typeof PolymarketAssessmentInputSchema.parse
      >;
      const assessment = await assessPolymarketMarket(input);
      const attestation = await attestPolymarketMarketAssessment(assessment);
      if (!attestation) {
        return NextResponse.json(
          ApiResponseBuilder.error('ATTESTATION_UNAVAILABLE', 'Signed assessment is unavailable.', {
            requestId: context.requestId,
          }),
          { status: 503, headers: { 'Cache-Control': 'private, no-store' } }
        );
      }
      return NextResponse.json(
        ApiResponseBuilder.success(
          { assessment, attestation },
          {
            requestId: context.requestId,
            meta: { verdict: assessment.verdict, execution: 'not_performed' },
          }
        ),
        { headers: { 'Cache-Control': 'private, no-store' } }
      );
    } catch {
      return NextResponse.json(
        ApiResponseBuilder.error(
          'UPSTREAM_ERROR',
          'Polymarket assessment could not be completed.',
          {
            requestId: context.requestId,
          }
        ),
        { status: 502, headers: { 'Cache-Control': 'private, no-store' } }
      );
    }
  },
  {
    middlewares: {
      logging: { logQuery: false },
      auth: { required: true },
      rateLimit: { preset: 'moderate' },
    },
    validation: { body: PolymarketAssessmentInputSchema },
    maxBodyBytes: 4 * 1024,
  }
);
