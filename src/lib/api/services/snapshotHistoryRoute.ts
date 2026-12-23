import type { NextRequest } from 'next/server';

import { z } from 'zod';

import { createApiHandler, ApiResponseBuilder, V1_STANDARD_MIDDLEWARES } from '@/lib/api/handler';
import { createCachedJsonResponse } from '@/lib/api/utils';
import { loadHourlyHistoryPage, resolveHourlyHistoryDatabase } from '@/lib/d1/hourlyHistory';
import { MAX_OFFSET_PAGE_WINDOW, isWithinOffsetPageWindow } from '@/lib/database/readBudget';
import { SafeProviderSchema, SafeSymbolSchema } from '@/lib/security/validation';
import { get7dAgoUtc, getTodayUtc, addDay } from '@/lib/utils/date';

const SnapshotQuerySchema = z
  .object({
    symbol: SafeSymbolSchema.optional(),
    provider: SafeProviderSchema.optional(),
    chainId: z.coerce.number().int().min(0).optional(),
    from: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format, expected YYYY-MM-DD')
      .optional(),
    to: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format, expected YYYY-MM-DD')
      .optional(),
    limit: z.coerce.number().int().min(1).max(10000).optional().default(2000),
    offset: z.coerce.number().int().min(0).optional().default(0),
  })
  .refine(({ limit, offset }) => isWithinOffsetPageWindow(limit, offset), {
    path: ['offset'],
    message: `Combined limit and offset must not exceed ${MAX_OFFSET_PAGE_WINDOW}.`,
  });

/** Columns returned by the hourly history route (matches the former contract). */
const HOURLY_COLUMNS = [
  'snapshot_hour',
  'provider',
  'symbol',
  'chain_id',
  'price',
  'consensus_price',
  'deviation_pct',
  'latency_ms',
  'data_age_seconds',
  'confidence',
  'is_success',
] as const;

/**
 * Hourly snapshot history from the D1 insight-timeseries archive. The 15-minute
 * price-snapshot route and the Supabase/Turso dual-source history layer were
 * retired with the legacy feed stores (2026-12-23).
 */
export function createHourlySnapshotsRoute() {
  return createApiHandler(
    async (_request: NextRequest, context) => {
      const { symbol, provider, chainId, from, to, limit, offset } = context.validated!.query!;
      const fromOrDefault = from ?? get7dAgoUtc();
      const toOrDefault = to ?? getTodayUtc();

      let data;
      try {
        const db = await resolveHourlyHistoryDatabase();
        const page = await loadHourlyHistoryPage(db, fromOrDefault, addDay(toOrDefault), {
          providers: provider ? [provider] : undefined,
          symbol,
          chainId,
          limit,
          offset,
        });
        data = page.rows.map((row) =>
          Object.fromEntries(HOURLY_COLUMNS.map((column) => [column, row[column]]))
        );
      } catch {
        return ApiResponseBuilder.serverError(
          'Failed to fetch hourly snapshots',
          context.requestId
        );
      }

      const payload = {
        from: fromOrDefault,
        to: toOrDefault,
        count: data?.length ?? 0,
        snapshots: data ?? [],
      };
      return createCachedJsonResponse(
        ApiResponseBuilder.success(payload, { requestId: context.requestId }),
        { preset: 'semiStatic' }
      );
    },
    {
      // Historical reads remain authenticated and credit-metered.
      middlewares: V1_STANDARD_MIDDLEWARES,
      validation: { query: SnapshotQuerySchema },
    }
  );
}
