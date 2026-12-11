import { NextResponse, type NextRequest } from 'next/server';

import { ApiResponseBuilder, createApiHandler } from '@/lib/api/handler';
import { createServiceRoleClient } from '@/lib/supabase/server';

export const runtime = 'nodejs';

const PAGE_SIZE = 20;
const MAX_CURSOR_LENGTH = 256;
const LEDGER_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/;

type LedgerCursor = { createdAt: string; id: string };

function decodeCursor(value: string | null): LedgerCursor | null | undefined {
  if (value === null) return null;
  if (!value || value.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return undefined;
  }
  try {
    const decoded = Buffer.from(value, 'base64url').toString('utf8');
    if (Buffer.from(decoded, 'utf8').toString('base64url') !== value) return undefined;
    const payload: unknown = JSON.parse(decoded);
    if (
      payload === null ||
      typeof payload !== 'object' ||
      typeof (payload as Record<string, unknown>).createdAt !== 'string' ||
      typeof (payload as Record<string, unknown>).id !== 'string'
    ) {
      return undefined;
    }
    const { createdAt, id } = payload as LedgerCursor;
    if (
      !LEDGER_TIMESTAMP.test(createdAt) ||
      !Number.isFinite(Date.parse(createdAt)) ||
      !/^\d{1,19}$/.test(id)
    ) {
      return undefined;
    }
    return { createdAt, id };
  } catch {
    return undefined;
  }
}

function encodeCursor(cursor: LedgerCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export const GET = createApiHandler(
  async (request, context) => {
    const userId = context.auth?.userId;
    if (!userId) return ApiResponseBuilder.unauthorized();

    const cursor = decodeCursor((request as NextRequest).nextUrl.searchParams.get('cursor'));
    if (cursor === undefined) {
      return NextResponse.json(
        ApiResponseBuilder.error('VALIDATION_ERROR', 'Invalid ledger cursor'),
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const client = createServiceRoleClient();
    let query = client
      .from('credit_ledger')
      .select('id, delta, kind, source, reason, request_id, api_key_id, ref_id, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(PAGE_SIZE + 1);

    if (cursor) {
      query = query.or(
        `created_at.lt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.lt.${cursor.id})`
      );
    }

    const { data, error } = await query;
    if (error) {
      return NextResponse.json(
        ApiResponseBuilder.error('INTERNAL_ERROR', 'Could not read credit history'),
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const rows = data ?? [];
    const hasMore = rows.length > PAGE_SIZE;
    const page = rows.slice(0, PAGE_SIZE);
    const entries = page.flatMap((row) => {
      const delta = Number(row.delta);
      const createdAt = typeof row.created_at === 'string' ? row.created_at : null;
      if (!Number.isFinite(delta) || !createdAt || !Number.isFinite(Date.parse(createdAt))) {
        return [];
      }
      const reason = typeof row.reason === 'string' ? row.reason : null;
      const apiCharge =
        Boolean(row.api_key_id) ||
        [reason, row.ref_id].some(
          (value) =>
            typeof value === 'string' && (value.startsWith('api_') || value.startsWith('/api/'))
        );
      const channel = reason?.startsWith('telegram_') ? 'telegram' : apiCharge ? 'api' : 'account';
      return [
        {
          id: String(row.id),
          delta,
          kind: row.kind,
          channel,
          source: typeof row.source === 'string' ? row.source : null,
          reason,
          requestId: typeof row.request_id === 'string' ? row.request_id : null,
          ref: typeof row.ref_id === 'string' ? row.ref_id : null,
          createdAt,
        },
      ];
    });

    const lastRow = page.at(-1);
    const nextCursor =
      hasMore && lastRow
        ? encodeCursor({ createdAt: lastRow.created_at, id: String(lastRow.id) })
        : null;

    return NextResponse.json(ApiResponseBuilder.success({ entries, nextCursor }), {
      headers: { 'Cache-Control': 'no-store' },
    });
  },
  {
    middlewares: {
      logging: true,
      auth: { required: true, allowApiKey: false },
      rateLimit: { preset: 'strict' },
      cors: true,
    },
  }
);
