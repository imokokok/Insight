import { NextResponse } from 'next/server';

import {
  ApiResponseBuilder,
  createApiHandler,
  createOptionsHandler,
  V1_STANDARD_MIDDLEWARES,
} from '@/lib/api/handler';
import { CACHE_PRESETS } from '@/lib/api/utils';
import { KalshiGuardInputSchema, assessKalshiGuard } from '@/lib/prediction/kalshiGuard';
import { attestKalshiGuardResult } from '@/lib/prediction/kalshiGuardAttestation';
import { createTelegramAssessmentEvidenceContract } from '@/lib/telegram/evidence-contract';

export const maxDuration = 30;
export const OPTIONS = createOptionsHandler();

const handler = createApiHandler(
  async (_request, context) => {
    const input = context.validated!.query as ReturnType<typeof KalshiGuardInputSchema.parse>;
    const rawGuard = await assessKalshiGuard(input);
    const guard = {
      ...rawGuard,
      evidenceContract: createTelegramAssessmentEvidenceContract({
        scenario: 'kalshi',
        input,
        assessment: rawGuard,
      }),
    };
    const decision = await attestKalshiGuardResult(guard);
    if (!decision) {
      return NextResponse.json(
        ApiResponseBuilder.error(
          'ATTESTATION_UNAVAILABLE',
          'A published Kalshi Guard attester is unavailable.',
          { requestId: context.requestId }
        ),
        { status: 503, headers: { 'Cache-Control': CACHE_PRESETS.noStore } }
      );
    }
    return NextResponse.json(
      ApiResponseBuilder.success(decision, {
        requestId: context.requestId,
        meta: { verdict: guard.verdict, execution: 'not_performed' },
      }),
      { headers: { 'Cache-Control': CACHE_PRESETS.noStore } }
    );
  },
  { middlewares: V1_STANDARD_MIDDLEWARES, validation: { query: KalshiGuardInputSchema } }
);

export const GET = handler;
