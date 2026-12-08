/**
 * GET /api/user/api-keys/[id]/usage
 *
 * Returns usage analytics for a single API key (last 7 completed UTC days):
 *   - Total calls
 *   - Calls grouped by date (YYYY-MM-DD)
 *   - Calls grouped by endpoint
 *
 * Used by the UsageChart component in the BillingPanel.
 *
 * Uses Bearer session auth. The keyId must belong to the authenticated user
 * (ownership is verified via a user_id filter on the api_keys lookup).
 */

import { NextResponse } from 'next/server';

import { createApiHandler, ApiResponseBuilder } from '@/lib/api/handler';
import { hashApiKeyUsageId } from '@/lib/api/middleware/rateLimitStore';
import { createServiceRoleClient } from '@/lib/supabase/server';
import {
  readApiKeyUsageForKey,
  summarizeApiKeyUsageRows,
} from '@/lib/turso/ops/apiKeyUsageRepository';
import { getTursoOpsClient } from '@/lib/turso/ops/client';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export const GET = createApiHandler(
  async (_request, context) => {
    const userId = context.auth?.userId;
    const keyId = context.validated?.params?.id;

    if (!userId) {
      return NextResponse.json(ApiResponseBuilder.error('UNAUTHORIZED', 'User not found'), {
        status: 401,
      });
    }

    if (!keyId) {
      return NextResponse.json(ApiResponseBuilder.error('BAD_REQUEST', 'Missing key id'), {
        status: 400,
      });
    }

    const client = createServiceRoleClient();

    // 1. Verify the key belongs to the user (prevent IDOR)
    const { data: key, error: keyError } = await client
      .from('api_keys')
      .select('id, name, plan')
      .eq('id', keyId)
      .eq('user_id', userId)
      .single();

    if (keyError || !key) {
      return NextResponse.json(
        ApiResponseBuilder.error('NOT_FOUND', 'API key not found', { retryable: false }),
        { status: 404 }
      );
    }

    // 2. Read the last seven finalized UTC days. The open hour is still held
    //    in the Durable Object and is intentionally not shown yet.
    const finalizedThroughMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const finalizedThrough = new Date(finalizedThroughMs).toISOString();
    const sinceHour = new Date(finalizedThroughMs - SEVEN_DAYS_MS).toISOString();
    let usageRows;
    try {
      const apiKeyHash = await hashApiKeyUsageId(keyId);
      usageRows = await readApiKeyUsageForKey(
        getTursoOpsClient(),
        apiKeyHash,
        sinceHour,
        finalizedThrough
      );
    } catch {
      return NextResponse.json(
        ApiResponseBuilder.error('INTERNAL_ERROR', 'Failed to fetch usage data'),
        { status: 500 }
      );
    }

    // 3. Aggregate bounded per-key/hour endpoint totals for the chart.
    const usageSummary = summarizeApiKeyUsageRows(usageRows);

    return NextResponse.json(
      ApiResponseBuilder.success({
        key: {
          id: key.id,
          name: key.name,
          plan: key.plan,
        },
        windowStart: sinceHour,
        finalizedThrough,
        ...usageSummary,
      })
    );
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
