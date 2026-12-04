import { NextResponse } from 'next/server';

import { z } from 'zod';

import {
  ApiResponseBuilder,
  createApiHandler,
  createOptionsHandler,
  V1_READ_ONLY_MIDDLEWARES,
} from '@/lib/api/handler';
import {
  getHyperliquidHip3MarketCatalog,
  HyperliquidHip3CatalogError,
  listHyperliquidHip3Dexes,
} from '@/lib/dex/hyperliquidHip3Catalog';

export const OPTIONS = createOptionsHandler();

const QuerySchema = z
  .object({
    dex: z.string().trim().min(1).max(32).optional(),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .strict();

/** HIP-3 DEX directory when `dex` is absent; paged, book-free market catalog otherwise. */
export const GET = createApiHandler(
  async (_request, context) => {
    const query = context.validated!.query!;
    try {
      const result = query.dex
        ? await getHyperliquidHip3MarketCatalog({
            dex: query.dex,
            offset: query.offset,
            limit: query.limit,
          })
        : await listHyperliquidHip3Dexes();
      return NextResponse.json(
        ApiResponseBuilder.success(result, { requestId: context.requestId }),
        { headers: { 'Cache-Control': 'no-store' } }
      );
    } catch (error) {
      const notFound =
        error instanceof HyperliquidHip3CatalogError &&
        error.message === 'Requested builder-deployed perp DEX was not found.';
      return NextResponse.json(
        ApiResponseBuilder.error(
          notFound ? 'HYPERLIQUID_HIP3_DEX_NOT_FOUND' : 'HYPERLIQUID_HIP3_CATALOG_UNAVAILABLE',
          notFound
            ? 'The requested builder-deployed perp DEX was not found.'
            : 'Fresh HIP-3 DEX or market metadata could not be resolved.'
        ),
        { status: notFound ? 404 : 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
  },
  {
    middlewares: V1_READ_ONLY_MIDDLEWARES,
    validation: { query: QuerySchema },
  }
);
