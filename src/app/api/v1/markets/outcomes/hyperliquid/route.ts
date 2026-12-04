import { NextResponse } from 'next/server';

import { z } from 'zod';

import {
  ApiResponseBuilder,
  createApiHandler,
  createOptionsHandler,
  V1_READ_ONLY_MIDDLEWARES,
} from '@/lib/api/handler';
import { listHyperliquidOutcomeCatalog } from '@/lib/prediction/hyperliquidOutcomeCatalog';

export const OPTIONS = createOptionsHandler();

const QuerySchema = z
  .object({
    protocolId: z.enum(['hyperliquid-hip4-outcomes-testnet', 'hyperliquid-hip4-outcomes-mainnet']),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
    limit: z.coerce.number().int().min(1).max(200).default(100),
    search: z.string().trim().max(64).optional(),
  })
  .strict();

/** Paged outcome and template discovery; does not fetch books or imply an event-rule approval. */
export const GET = createApiHandler(
  async (_request, context) => {
    try {
      const result = await listHyperliquidOutcomeCatalog(context.validated!.query!);
      return NextResponse.json(
        ApiResponseBuilder.success(result, { requestId: context.requestId }),
        { headers: { 'Cache-Control': 'no-store' } }
      );
    } catch {
      return NextResponse.json(
        ApiResponseBuilder.error(
          'HYPERLIQUID_OUTCOME_CATALOG_UNAVAILABLE',
          'HIP-4 outcome metadata or templates could not be resolved from the selected network.'
        ),
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
  },
  {
    middlewares: V1_READ_ONLY_MIDDLEWARES,
    validation: { query: QuerySchema },
  }
);
