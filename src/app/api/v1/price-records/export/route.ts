import { type NextRequest, NextResponse } from 'next/server';

import { z } from 'zod';

import {
  createApiHandler,
  createOptionsHandler,
  ApiResponseBuilder,
  V1_STANDARD_MIDDLEWARES,
} from '@/lib/api/handler';
import { CACHE_PRESETS } from '@/lib/api/utils';
import {
  getPriceRecordsD1Database,
  getPriceRecordsFallbackOnMiss,
  getPriceRecordsMode,
  listD1PriceRecords,
} from '@/lib/cloudflare/priceRecords';
import { MAX_OFFSET_PAGE_WINDOW, isWithinOffsetPageWindow } from '@/lib/database/readBudget';
import { getBlockchainByChainId } from '@/lib/oracles/constants/chainMapping';
import { SafeProviderSchema, SafeSymbolSchema } from '@/lib/security/validation';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { loadSnapshotHistoryPage } from '@/lib/supabase/snapshotHistory';
import { loadTursoPriceRecords } from '@/lib/turso/price/recordsQuery';
import { getDaysAgoUtc, getTodayUtc, addDay } from '@/lib/utils/date';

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
    // Egress guard: price_records rows average ~420B on the wire, so the old
    // 50,000 ceiling allowed a single request to pull ~21 MB out of Supabase.
    // 10,000 rows (~4 MB) still covers a full day of high-frequency symbols.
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

    const supabase = createServiceRoleClient();

    const loadRecords = async () => {
      const mode = await getPriceRecordsMode();
      const fallbackOnMiss = await getPriceRecordsFallbackOnMiss();
      if (mode === 'd1') {
        try {
          const records = await listD1PriceRecords(await getPriceRecordsD1Database(), {
            provider,
            symbol,
            startTime: Date.parse(fromOrDefault),
            endTime: Date.parse(addDay(toOrDefault)) - 1,
            limit,
            offset,
          });
          if (records.length > 0 || !fallbackOnMiss) return records;
        } catch {
          if (!fallbackOnMiss) throw new Error('D1 price_records unavailable');
        }
      }
      if (mode === 'turso') {
        const records = await loadTursoPriceRecords({
          provider,
          symbol,
          startTime: Date.parse(fromOrDefault),
          endTime: Date.parse(addDay(toOrDefault)) - 1,
          limit,
          offset,
        });
        if (records !== null && (records.length > 0 || !fallbackOnMiss)) {
          return records;
        }
        if (records === null && !fallbackOnMiss) {
          throw new Error('Turso price_records unavailable');
        }
      }
      let query = supabase
        .from('price_records')
        .select('provider, symbol, chain, price, timestamp, confidence, source, verification')
        .gte('timestamp', fromOrDefault)
        .lt('timestamp', addDay(toOrDefault))
        .order('timestamp', { ascending: false })
        .range(offset, offset + limit - 1);
      if (symbol) query = query.eq('symbol', symbol);
      if (provider) query = query.eq('provider', provider);
      const { data, error } = await query;
      if (error) throw error;
      return data ?? [];
    };

    let data;
    let snapshotRows;
    try {
      [data, snapshotRows] = await Promise.all([
        loadRecords(),
        loadSnapshotHistoryPage(
          supabase,
          'price',
          fromOrDefault,
          addDay(toOrDefault),
          [
            'snapshot_ts',
            'provider',
            'symbol',
            'chain_id',
            'price',
            'confidence',
            'data_age_seconds',
          ],
          {
            providers: provider ? [provider] : undefined,
            symbol,
            successOnly: true,
            ascending: false,
            limit,
            offset,
          }
        ),
      ]);
    } catch {
      return ApiResponseBuilder.serverError(
        'Failed to fetch price snapshot history',
        context.requestId
      );
    }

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
          // `records` remains the rich, short-retention compatibility stream.
          // `snapshots` carries the complete 15-minute price series; it has no
          // rich verification payload, which is intentionally sampled hourly.
          snapshotCount: snapshotRows.length,
          snapshots: snapshotRows.map((row) => ({
            provider: row.provider,
            symbol: row.symbol,
            chain: getBlockchainByChainId(row.chain_id) ?? null,
            chainId: row.chain_id,
            price: row.price,
            timestamp: row.snapshot_ts,
            confidence: row.confidence,
            dataAgeSeconds: row.data_age_seconds,
            source: 'price_snapshots',
            verification: null,
          })),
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
