import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import {
  publishProtocolRiskParams,
  type RiskD1Database,
} from '@/lib/d1/protocolRiskParamsRepository';
import {
  fetchAllProtocolRiskParams,
  type ProtocolRiskParamsResult,
} from '@/lib/protocols/services';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { createLogger, normalizeError } from '@/lib/utils/logger';

const logger = createLogger('CronProtocolMetrics');

interface SyncSummary {
  riskParams: {
    total: number;
    updated: number;
    fallback: number;
    errors: number;
    details: ProtocolRiskParamsResult[];
  };
}

/** Structured result returned by `runProtocolMetrics` for both the HTTP route and the GH Actions script. */
export interface ProtocolMetricsResult {
  status: number;
  body: Record<string, unknown>;
}

async function upsertProtocolRiskParams(results: ProtocolRiskParamsResult[]): Promise<number> {
  const fetchedAt = new Date().toISOString();
  const rows: Array<{
    protocol_id: string;
    asset_symbol: string;
    liquidation_threshold: number;
    max_ltv: number;
    collateral_factor: number;
    exchange_rate: number;
    fetched_at: string;
  }> = [];

  for (const result of results) {
    for (const param of result.params) {
      rows.push({
        protocol_id: result.protocolId,
        asset_symbol: param.symbol,
        liquidation_threshold: param.liquidationThreshold,
        max_ltv: param.maxLtv,
        collateral_factor: param.collateralFactor,
        exchange_rate: param.exchangeRate,
        fetched_at: fetchedAt,
      });
    }
  }

  if (rows.length === 0) return 0;

  const supabase = createServiceRoleClient();
  const { error } = await supabase
    .from('protocol_asset_risk_params')
    .upsert(rows, { onConflict: 'protocol_id, asset_symbol' });

  if (error) {
    logger.error(`Failed to batch upsert ${rows.length} risk params`, normalizeError(error));
    return 0;
  }

  return rows.length;
}

/**
 * Core protocol-metrics pipeline, extracted from the GET handler so the same
 * logic runs from both the Vercel route AND the GitHub Actions
 * `scripts/protocol-metrics.ts` job. The GH Actions job escapes Vercel's 60s
 * serverless timeout — risk-params mode scrapes per-asset parameters from
 * every lending protocol and can exceed the ceiling.
 *
 * @param mode `risk-params`
 * @returns `{ status, body }` — the HTTP route wraps this in NextResponse;
 *          the script reads `status` to decide its exit code.
 */
export async function runProtocolMetrics(
  mode: string,
  options: { riskD1?: RiskD1Database } = {}
): Promise<ProtocolMetricsResult> {
  if (mode !== 'risk-params') {
    return { status: 410, body: { error: 'Only risk-params collection remains available' } };
  }
  const storage =
    process.env.PROTOCOL_RISK_WRITE_MODE ?? process.env.PROTOCOL_RISK_STORAGE ?? 'legacy';
  if (storage !== 'legacy' && storage !== 'd1')
    return { status: 500, body: { success: false, error: 'Invalid risk storage mode' } };
  const useD1 = storage === 'd1' || options.riskD1 !== undefined;
  if (useD1 && !options.riskD1)
    return { status: 500, body: { success: false, error: 'D1 risk writer unavailable' } };
  try {
    const summary: SyncSummary = {
      riskParams: { total: 0, updated: 0, fallback: 0, errors: 0, details: [] },
    };

    const requestStart = Date.now();

    {
      const riskStart = Date.now();
      const observedAt = new Date().toISOString();
      const riskResults = await fetchAllProtocolRiskParams({ includeMorphoMarkets: useD1 });
      logger.info(`Risk params fetch completed in ${Date.now() - riskStart}ms`, {
        protocolCount: riskResults.length,
      });

      // Avoid serializing the potentially large market-level evidence in cron logs.
      summary.riskParams.details = useD1
        ? riskResults.map(({ protocolId, params, source, error }) => ({
            protocolId,
            params,
            source,
            ...(error ? { error } : {}),
          }))
        : riskResults;
      summary.riskParams.total = riskResults.length;

      const upsertStart = Date.now();
      if (useD1 && options.riskD1) {
        const publication = await publishProtocolRiskParams(
          options.riskD1,
          riskResults,
          observedAt
        );
        summary.riskParams.updated = publication.assets;
      } else {
        summary.riskParams.updated = await upsertProtocolRiskParams(riskResults);
      }
      logger.info(`Risk params upsert completed in ${Date.now() - upsertStart}ms`, {
        updated: summary.riskParams.updated,
      });
      summary.riskParams.fallback = riskResults.filter((r) => r.source === 'fallback').length;
      summary.riskParams.errors = riskResults.filter((r) => r.error).length;
    }

    logger.info(`Protocol metrics sync finished in ${Date.now() - requestStart}ms`, { mode });

    logger.info('Protocol metrics sync completed', {
      mode,
      riskParamsUpdated: summary.riskParams.updated,
    });

    return { status: 200, body: { success: true, mode, summary } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(
      'Protocol metrics sync failed',
      error instanceof Error ? error : new Error(message)
    );
    return { status: 500, body: { success: false, error: message } };
  }
}

/**
 * GET /api/cron/protocol-metrics
 *
 * Syncs protocol risk parameters. Other modes are retired.
 *
 * Auth: CRON_SECRET Bearer token (see verifyCronSecret).
 * This route does NOT use createApiHandler — it's a simple cron trigger,
 * not a user-facing API.
 */
export async function GET(request: Request) {
  const authResponse = verifyCronSecret(request);
  if (authResponse) return authResponse;

  const url = new URL(request.url);
  const mode = url.searchParams.get('mode') || 'all';

  const { status, body } = await runProtocolMetrics(mode);
  return NextResponse.json(body, { status });
}
