import { type NextRequest, NextResponse } from 'next/server';

import { z } from 'zod';

import {
  createApiHandler,
  createOptionsHandler,
  ApiResponseBuilder,
  V1_STANDARD_MIDDLEWARES,
} from '@/lib/api/handler';
import { CACHE_PRESETS } from '@/lib/api/utils';
import { MAX_OFFSET_PAGE_WINDOW, isWithinOffsetPageWindow } from '@/lib/database/readBudget';
import { getBlockchainByChainId } from '@/lib/oracles/constants/chainMapping';
import { SafeProviderSchema, SafeSymbolSchema } from '@/lib/security/validation';
import { getTursoPriceClient } from '@/lib/turso/price/client';
import {
  loadTursoPriceHistoryPage,
  type TursoPriceHistoryRecord,
} from '@/lib/turso/price/historyRepository';
import { ensureTursoPriceSchema } from '@/lib/turso/price/schema';
import { getDaysAgoUtc, getTodayUtc, addDay } from '@/lib/utils/date';

function serializeSnapshot(row: TursoPriceHistoryRecord) {
  if (
    typeof row.provider !== 'string' ||
    typeof row.symbol !== 'string' ||
    typeof row.snapshot_ts !== 'string'
  ) {
    return null;
  }
  const chainId = Number(row.chain_id);
  const price = Number(row.price);
  if (!Number.isSafeInteger(chainId) || chainId < 0 || !Number.isFinite(price) || price <= 0) {
    return null;
  }
  return {
    provider: row.provider,
    symbol: row.symbol,
    chain: getBlockchainByChainId(chainId) ?? null,
    chainId,
    price,
    timestamp: row.snapshot_ts,
    confidence: row.confidence === null ? null : Number(row.confidence),
    dataAgeSeconds: row.data_age_seconds === null ? null : Number(row.data_age_seconds),
    source: 'price_snapshots',
    verification: null,
  };
}

const ExportQuerySchema = z
  .object({
    symbol: SafeSymbolSchema.optional(),
    provider: SafeProviderSchema.optional(),
    from: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format, expected YYYY-MM-DD')
      .optional(),
    to: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format, expected YYYY-MM-DD')
      .optional(),
    // Bound each export page and the maximum offset work.
    limit: z.coerce.number().int().min(1).max(10000).optional().default(1000),
    offset: z.coerce.number().int().min(0).optional().default(0),
  })
  .refine(({ limit, offset }) => isWithinOffsetPageWindow(limit, offset), {
    path: ['offset'],
    message: `Combined limit and offset must not exceed ${MAX_OFFSET_PAGE_WINDOW}.`,
  });

export const OPTIONS = createOptionsHandler();

export const GET = createApiHandler(
  async (_request: NextRequest, context) => {
    const { symbol, provider, from, to, limit, offset } = context.validated!.query!;
    const fromOrDefault = from ?? getDaysAgoUtc(1);
    const toOrDefault = to ?? getTodayUtc();

    let snapshotRows: TursoPriceHistoryRecord[];
    try {
      const client = getTursoPriceClient();
      await ensureTursoPriceSchema(client);
      snapshotRows = await loadTursoPriceHistoryPage(
        client,
        Date.parse(fromOrDefault),
        Date.parse(addDay(toOrDefault)) - 1,
        {
          providers: provider ? [provider] : undefined,
          symbol,
          successOnly: true,
          ascending: false,
          limit,
          offset,
        }
      );
    } catch {
      return ApiResponseBuilder.serverError(
        'Failed to fetch price snapshot history',
        context.requestId
      );
    }

    // Rich `price_records` were not migrated; S5 found zero rows in each
    // source. The export keeps its response shape and serves canonical samples.
    const data: never[] = [];
    const snapshots = snapshotRows.flatMap((row) => {
      const snapshot = serializeSnapshot(row);
      return snapshot ? [snapshot] : [];
    });

    const response = NextResponse.json(
      ApiResponseBuilder.success(
        {
          exportedAt: new Date().toISOString(),
          filters: {
            symbol: symbol ?? null,
            provider: provider ?? null,
            from: fromOrDefault,
            to: toOrDefault,
          },
          count: data?.length ?? 0,
          records: data ?? [],
          // `records` remains empty because rich `price_records` were excluded.
          // `snapshots` carries the canonical price history without rich metadata.
          snapshotCount: snapshots.length,
          snapshots,
        },
        { requestId: context.requestId }
      )
    );

    response.headers.set('Cache-Control', CACHE_PRESETS.noStore);

    return response;
  },
  {
    middlewares: V1_STANDARD_MIDDLEWARES,
    validation: { query: ExportQuerySchema },
  }
);
