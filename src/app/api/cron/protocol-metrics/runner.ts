import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import {
  publishProtocolRiskParams,
  type RiskD1Database,
} from '@/lib/d1/protocolRiskParamsRepository';
import { PROTOCOL_RISK_D1_PROTOCOL_IDS } from '@/lib/protocols/protocolRiskScope';
import {
  fetchAllProtocolRiskParams,
  type ProtocolRiskParamsResult,
} from '@/lib/protocols/services';
import { fetchProtocolRiskParamsForId } from '@/lib/protocols/services/protocolRiskParamsService';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { createLogger, normalizeError } from '@/lib/utils/logger';

const logger = createLogger('CronProtocolMetrics');

type RiskFailureCategory =
  | 'missing-config'
  | 'no-supported'
  | 'empty-return'
  | 'invalid-address'
  | 'no-healthy-endpoint'
  | 'rpc-method'
  | 'rpc-range'
  | 'rpc-revert'
  | 'transport'
  | 'timeout'
  | 'rpc-application'
  | 'decode'
  | 'other';

/** Classify locally without including error text or endpoint details in diagnostics. */
function riskFailureCategory(error: unknown): RiskFailureCategory {
  if (typeof error !== 'string') return 'other';
  if (/^missing .*(?:address|comptroller)|no rpc config/i.test(error)) return 'missing-config';
  if (/no supported .*?(?:config|market|reserve)/i.test(error)) return 'no-supported';
  if (/returned no data|returned empty data|empty return data/i.test(error)) return 'empty-return';
  if (
    /invalid address|address .* (?:is invalid|is not a valid address)|checksum.*address/i.test(
      error
    )
  )
    return 'invalid-address';
  if (/all rpc endpoints failed|no rpc endpoints|no healthy (?:rpc )?endpoint/i.test(error))
    return 'no-healthy-endpoint';
  if (/timed?\s*out|timeout|abort(?:ed|error)?/i.test(error)) return 'timeout';
  if (/execution reverted|contract revert|rpc error:.*revert/i.test(error)) return 'rpc-revert';
  if (
    /rpc error:.*(?:method .*?(?:not found|not supported|unavailable|not exist)|method (?:not found|not supported|unavailable)|unsupported method)/i.test(
      error
    )
  )
    return 'rpc-method';
  if (
    /rpc error:.*(?:block range|range (?:too|limit|exceed)|too many (?:results|logs)|query returned more|response size|(?:limited to|maximum) .*blocks?)/i.test(
      error
    )
  )
    return 'rpc-range';
  if (/fetch failed|network|econn|enotfound|socket|rpc call failed:\s*\d/i.test(error))
    return 'transport';
  if (/rpc error:/i.test(error)) return 'rpc-application';
  if (/decod|\babi\b|invalid (?:return|hex|data)/i.test(error)) return 'decode';
  return 'other';
}

function failedRiskSources(results: ProtocolRiskParamsResult[]) {
  return results.flatMap((result) => {
    const missingMorphoMarkets =
      result.protocolId.startsWith('morpho-blue') &&
      (result.source !== 'on-chain' || !result.morphoMarkets?.length);
    if (!result.error && !missingMorphoMarkets) return [];
    return [
      {
        protocolId: /^[a-z0-9][a-z0-9-]{0,63}$/.test(result.protocolId)
          ? result.protocolId
          : 'unknown',
        category: riskFailureCategory(result.error),
      },
    ];
  });
}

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
  // The scheduled writer publishes D1 only; the manual HTTP fallback follows
  // the same default so a legacy Supabase write can never diverge from it.
  const storage = process.env.PROTOCOL_RISK_WRITE_MODE ?? process.env.PROTOCOL_RISK_STORAGE ?? 'd1';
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
      const riskResults = useD1
        ? await Promise.all(
            PROTOCOL_RISK_D1_PROTOCOL_IDS.map((id) =>
              fetchProtocolRiskParamsForId(id, { includeCompoundBaseIdentity: true })
            )
          )
        : await fetchAllProtocolRiskParams();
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
        const failures = failedRiskSources(riskResults);
        if (failures.length) logger.warn('D1 risk collection failed', { protocols: failures });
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
    if (useD1) {
      logger.error('D1 risk collection or publication failed');
      return {
        status: 500,
        body: { success: false, error: 'D1 risk collection or publication failed' },
      };
    }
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
