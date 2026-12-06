import { type NextRequest } from 'next/server';

import { z } from 'zod';

import {
  createApiHandler,
  createOptionsHandler,
  ApiResponseBuilder,
  V1_STANDARD_MIDDLEWARES,
} from '@/lib/api/handler';
import { createCachedJsonResponse } from '@/lib/api/utils';
import { MAX_OFFSET_PAGE_WINDOW, isWithinOffsetPageWindow } from '@/lib/database/readBudget';
import { SafeProviderSchema, SafeSymbolSchema } from '@/lib/security/validation';
import { get7dAgoUtc, getTodayUtc } from '@/lib/utils/date';
import { roundTo } from '@/lib/utils/format';

const SignalsQuerySchema = z
  .object({
    provider: SafeProviderSchema.optional(),
    symbol: SafeSymbolSchema.optional(),
    from: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format, expected YYYY-MM-DD')
      .optional(),
    to: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format, expected YYYY-MM-DD')
      .optional(),
    limit: z.coerce.number().int().min(1).max(1000).optional().default(200),
    offset: z.coerce.number().int().min(0).optional().default(0),
  })
  .refine(({ limit, offset }) => isWithinOffsetPageWindow(limit, offset), {
    path: ['offset'],
    message: `Combined limit and offset must not exceed ${MAX_OFFSET_PAGE_WINDOW}.`,
  });

export const OPTIONS = createOptionsHandler();

export const GET = createApiHandler(
  async (_request: NextRequest, context) => {
    const { from, to } = context.validated!.query!;
    const fromOrDefault = from ?? get7dAgoUtc();
    const toOrDefault = to ?? getTodayUtc();

    type SignalRecord = {
      provider: string;
      symbol: string;
      timestamp: string;
      price: number;
      confidence: number | null;
      failure_mode: string | null;
      signal_vector: Record<string, number> | null;
      metadata: Record<string, unknown> | null;
    };

    // `price_records` is excluded from the new architecture and S5 found no
    // rows to migrate. Price samples remain available through price exports,
    // but they do not carry reconstructable signal vectors.
    const records: SignalRecord[] = [];

    // Filter to only records that have signal_vector data
    const withSignals = records.filter((r) => r.signal_vector !== null);

    const signals = withSignals.map((r) => ({
      provider: r.provider,
      symbol: r.symbol,
      timestamp: r.timestamp,
      price: r.price,
      confidence: r.confidence,
      failureMode: r.failure_mode,
      signalVector: r.signal_vector,
      metadata: r.metadata,
    }));

    // Aggregate averages for the returned set
    const vectorSums: Record<string, { sum: number; count: number }> = {};
    for (const s of signals) {
      if (s.signalVector) {
        for (const [dim, val] of Object.entries(s.signalVector)) {
          if (!vectorSums[dim]) vectorSums[dim] = { sum: 0, count: 0 };
          vectorSums[dim].sum += val;
          vectorSums[dim].count++;
        }
      }
    }

    const averages: Record<string, number> = {};
    for (const [dim, agg] of Object.entries(vectorSums)) {
      averages[dim] = agg.count > 0 ? roundTo(agg.sum / agg.count, 4) : 0;
    }

    const payload = {
      from: fromOrDefault,
      to: toOrDefault,
      count: signals.length,
      dimensionAverages: averages,
      signals,
    };

    return createCachedJsonResponse(
      ApiResponseBuilder.success(payload, { requestId: context.requestId }),
      { preset: 'semiStatic' }
    );
  },
  {
    middlewares: V1_STANDARD_MIDDLEWARES,
    validation: { query: SignalsQuerySchema },
  }
);
