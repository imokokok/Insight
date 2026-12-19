/* eslint-disable no-console */
/**
 * Manipulation-cost collector entry (the step inside snapshot-collect.yml).
 * Delegates to `collectManipCost()` (DEX pool depth -> closed-form cost to
 * move price, arXiv:2606.03548) and upserts one row per (snapshot_ts, pool_key)
 * into `manip_cost_pool_snapshots` (migration 0082).
 *
 * Run locally:
 *   npx tsx --env-file=.env.local scripts/collect-manip-cost.ts
 *
 * Requires: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (writes); RPC via
 * ALCHEMY_ETHEREUM_RPC with public fallbacks.
 */
import { collectManipCost, MANIP_COST_POOLS, type ManipCostRow } from '@/lib/manipCost/collector';
import {
  readTursoManipCostMode,
  trimTursoManipCostRows,
  upsertTursoManipCostRows,
} from '@/lib/turso/ops/manipCostRepository';
import { getTursoOpsClient } from '@/lib/turso/ops/client';
import { ensureTursoOpsSchema } from '@/lib/turso/ops/schema';
import { retryIdempotentSupabaseWrite } from '@/lib/supabase/idempotentWrite';
import { createServiceRoleClient } from '@/lib/supabase/server';

const DATABASE_ID = '393f8622-5292-4709-98f8-300e19502fb2';
const INSERT_SQL = `INSERT INTO manip_cost_pool_snapshots (
  snapshot_ts, pool_key, chain, pool_addr, dex, fee_tier, block_number,
  mid_price, tvl_usd, eth_usd_mid, pool_state_json, cost_curve_json,
  is_success, error_message, collector_version
)
SELECT json_extract(value, '$.snapshot_ts'), json_extract(value, '$.pool_key'),
  json_extract(value, '$.chain'), json_extract(value, '$.pool_addr'),
  json_extract(value, '$.dex'), json_extract(value, '$.fee_tier'),
  json_extract(value, '$.block_number'), json_extract(value, '$.mid_price'),
  json_extract(value, '$.tvl_usd'), json_extract(value, '$.eth_usd_mid'),
  json_extract(value, '$.pool_state_json'), json_extract(value, '$.cost_curve_json'),
  json_extract(value, '$.is_success'), json_extract(value, '$.error_message'),
  json_extract(value, '$.collector_version')
FROM json_each(?) WHERE 1
ON CONFLICT(snapshot_ts, pool_key) DO NOTHING`;

interface D1Result {
  success: boolean;
  results: Record<string, unknown>[];
}

async function query(sql: string, params: unknown[]): Promise<D1Result> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !/^[a-f0-9]{32}$/i.test(accountId) || !token) {
    throw new Error('D1 collection requires the configured Cloudflare account and token');
  }
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${DATABASE_ID}/query`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(20_000),
    }
  );
  if (!response.ok) throw new Error(`D1 query returned HTTP ${response.status}`);
  const body: unknown = await response.json();
  if (
    !body ||
    typeof body !== 'object' ||
    !('success' in body) ||
    body.success !== true ||
    !('result' in body) ||
    !Array.isArray(body.result) ||
    body.result.length !== 1
  ) {
    throw new Error('Invalid D1 query response');
  }
  const result: unknown = body.result[0];
  if (
    !result ||
    typeof result !== 'object' ||
    !('success' in result) ||
    result.success !== true ||
    !('results' in result) ||
    !Array.isArray(result.results)
  ) {
    throw new Error('D1 query did not succeed');
  }
  return result as D1Result;
}

/** Publish only the existing reviewed pools and verify the exact written snapshot. */
async function writeD1ManipCostRows(rows: readonly ManipCostRow[]): Promise<number> {
  if (rows.length !== MANIP_COST_POOLS.length || rows.length === 0) {
    throw new Error('Unexpected D1 pool count');
  }
  const keys = new Set(rows.map((row) => row.pool_key));
  if (keys.size !== rows.length) throw new Error('Duplicate D1 pool key');
  for (const row of rows) {
    const spec = MANIP_COST_POOLS.find((pool) => pool.name === row.pool_key);
    if (
      !spec ||
      row.chain !== 'ethereum' ||
      row.pool_addr.toLowerCase() !== spec.addr.toLowerCase() ||
      !row.is_success ||
      !Array.isArray(row.cost_curve) ||
      !Number.isFinite(Date.parse(row.snapshot_ts)) ||
      new Date(row.snapshot_ts).toISOString() !== row.snapshot_ts
    ) {
      throw new Error('Invalid D1 pool snapshot');
    }
  }
  const payload = rows.map((row) => ({
    ...row,
    pool_state_json: row.pool_state === null ? null : JSON.stringify(row.pool_state),
    cost_curve_json: JSON.stringify(row.cost_curve),
    is_success: 1,
  }));
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json, 'utf8') > 256 * 1024)
    throw new Error('D1 snapshot exceeds byte limit');
  await query(INSERT_SQL, [json]);
  const placeholders = rows.map(() => '?').join(',');
  const readback = await query(
    `SELECT snapshot_ts, pool_key, is_success, cost_curve_json FROM manip_cost_pool_snapshots
     WHERE snapshot_ts = ? AND pool_key IN (${placeholders})`,
    [rows[0]!.snapshot_ts, ...rows.map((row) => row.pool_key)]
  );
  if (
    readback.results.length !== payload.length ||
    payload.some(
      (row) =>
        !readback.results.some(
          (saved) =>
            saved.snapshot_ts === row.snapshot_ts &&
            saved.pool_key === row.pool_key &&
            saved.is_success === 1 &&
            saved.cost_curve_json === row.cost_curve_json
        )
    )
  )
    throw new Error('D1 pool snapshot readback differs from the collected data');
  return payload.length;
}

const MANIP_COST_RETENTION_DAYS = 365;

async function upsertRowsTurso(rows: ManipCostRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const client = getTursoOpsClient();
  await ensureTursoOpsSchema(client);
  const inserted = await upsertTursoManipCostRows(client, rows);
  // Retention trim is best-effort: a failure only drifts the window.
  try {
    await trimTursoManipCostRows(client, MANIP_COST_RETENTION_DAYS);
  } catch {
    /* tolerate */
  }
  return inserted;
}

async function upsertRows(rows: ManipCostRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  if (readTursoManipCostMode() === 'turso') {
    return upsertRowsTurso(rows);
  }
  const supabase = createServiceRoleClient();
  await retryIdempotentSupabaseWrite(async () => {
    const { error } = await supabase.from('manip_cost_pool_snapshots').upsert(
      rows.map((r) => ({ ...r })),
      {
        onConflict: 'snapshot_ts,pool_key',
        ignoreDuplicates: true,
      }
    );
    if (error) {
      throw new Error(
        `Failed to upsert manipulation-cost rows: ${
          typeof error.message === 'string' ? error.message : '[object Object]'
        }`
      );
    }
  }, 'upsert manipulation-cost snapshots');
  return rows.length;
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  console.log('[collect-manip-cost] starting…');
  const snapshotTs = new Date();

  const { rows, summary } = await collectManipCost(snapshotTs);
  const d1 = process.argv.includes('--d1');
  if (d1 && (summary.failed.length > 0 || summary.covered.length !== rows.length)) {
    throw new Error('All configured pools must have usable evidence before D1 publication');
  }
  const inserted = d1 ? await writeD1ManipCostRows(rows) : await upsertRows(rows);

  console.log(
    `[collect-manip-cost] rows=${rows.length} inserted=${inserted} ` +
      `covered=${summary.covered.join(',') || '(none)'} ` +
      `failed=${summary.failed.join(',') || '(none)'} ` +
      `ethUsdMid=${summary.ethUsdMid?.toFixed(2) ?? 'n/a'} ` +
      `block=${summary.blockNumber ?? 'n/a'}`
  );

  // Fail-closed: if NO pool succeeded, the depth layer is down — fail the run
  // loudly. Partial coverage is reported but tolerated (error rows persisted).
  if (summary.covered.length === 0) {
    console.error('[collect-manip-cost] zero coverage — manipulation-cost layer down');
    process.exit(1);
  }

  console.log(`[collect-manip-cost] done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}

const HARD_DEADLINE_MS = Number(process.env.MANIP_COST_DEADLINE_MS) || 10 * 60 * 1000;
const deadlineTimer = setTimeout(() => {
  console.error(
    `[collect-manip-cost] hard deadline (${HARD_DEADLINE_MS}ms) exceeded — forcing exit`
  );
  process.exit(1);
}, HARD_DEADLINE_MS);
deadlineTimer.unref?.();

main()
  .then(() => {
    clearTimeout(deadlineTimer);
    const graceTimer = setTimeout(() => process.exit(0), 2000);
    graceTimer.unref?.();
  })
  .catch((error) => {
    clearTimeout(deadlineTimer);
    console.error('[collect-manip-cost] unhandled error:', error);
    process.exit(1);
  });
