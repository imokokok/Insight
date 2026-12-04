import { NextResponse } from 'next/server';

import { z } from 'zod';

import {
  ApiResponseBuilder,
  createApiHandler,
  createOptionsHandler,
  V1_STANDARD_MIDDLEWARES,
} from '@/lib/api/handler';
import { verifyHyperliquidOutcomeSettlement } from '@/lib/prediction/hyperliquidOutcomeSettlement';

export const OPTIONS = createOptionsHandler();

const QuerySchema = z
  .object({
    protocolId: z.enum(['hyperliquid-hip4-outcomes-testnet', 'hyperliquid-hip4-outcomes-mainnet']),
    outcomeId: z.coerce.number().int().min(1).max(1_000_000_000),
  })
  .strict();

/** Reads the venue settlement and cross-checks supported recurring price rules; no signing or execution. */
export const GET = createApiHandler(
  async (_request, context) => {
    try {
      const result = await verifyHyperliquidOutcomeSettlement(context.validated!.query!);
      return NextResponse.json(
        ApiResponseBuilder.success(result, {
          requestId: context.requestId,
          meta: { settlementStatus: result.status, independence: result.independence },
        }),
        { headers: { 'Cache-Control': 'no-store' } }
      );
    } catch {
      return NextResponse.json(
        ApiResponseBuilder.error(
          'HYPERLIQUID_OUTCOME_SETTLEMENT_UNAVAILABLE',
          'Selected-network HIP-4 settlement or metadata evidence could not be verified.'
        ),
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
  },
  {
    middlewares: V1_STANDARD_MIDDLEWARES,
    validation: { query: QuerySchema },
  }
);
