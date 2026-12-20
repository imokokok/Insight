// Turso repository for the coverage-SLO domain (egress retirement v4,
// 2026-11). Mirrors the Supabase write shape of src/lib/coverage/collector.ts:
// idempotent target enrollment, first-attempt slot dedupe keyed on
// (target_id, slot), and a duplicate-tolerant sample upsert. 90-day retention
// (migration 0138) is trimmed per run, keyed on recorded_at.
//
// Mode contract (house pattern):
//   'supabase' — write Supabase only (pre-migration behaviour)
//   'turso'    — write Turso only (egress-retired end state)
// No shadow mode: slots are immutable first-attempt samples and dual-writing
// would burn egress during the restricted window this migration exists to
// escape.
import type { Client, InStatement, InValue } from '@libsql/client/web';

export type TursoCoverageSloMode = 'supabase' | 'turso';

export function readTursoCoverageSloMode(
  value: string | undefined = process.env.TURSO_COVERAGE_SLO_MODE
): TursoCoverageSloMode {
  if (value === undefined || value === '' || value === 'supabase') return 'supabase';
  if (value === 'turso') return value;
  throw new Error('TURSO_COVERAGE_SLO_MODE must be supabase or turso');
}

export interface TursoCoverageTarget {
  id: string;
  asset: string;
  chainId: number;
  policyId: string;
  objectiveBps: number;
}

export interface TursoCoverageSample {
  targetId: string;
  slot: number;
  status: string;
  signedReady: boolean;
  reasons: readonly string[];
  /** Signed report payload (JSON-serializable; stored as TEXT). */
  proof: unknown;
  recordedAt: string;
}

export type CoverageSlotCadenceSeconds = 900 | 1800;

function sampleTable(cadenceSeconds: CoverageSlotCadenceSeconds): string {
  if (cadenceSeconds === 900) return 'coverage_slo_samples';
  if (cadenceSeconds === 1800) return 'coverage_slo_samples_30m';
  throw new Error('Unsupported coverage cadence');
}

/**
 * A cadence is usable only after its rollout marker has been provisioned and
 * enabled. The 900-second marker bounds the legacy table to post-cutover rows;
 * earlier ambiguous rows remain auditable but cannot inflate either cadence.
 */
export async function readTursoCoverageCadenceStartSlot(
  client: Client,
  cadenceSeconds: CoverageSlotCadenceSeconds
): Promise<number> {
  try {
    await client.execute(`SELECT 1 FROM ${sampleTable(cadenceSeconds)} LIMIT 0`);
    const result = await client.execute({
      sql: `SELECT rollout_start_slot FROM coverage_slo_cadence_rollout
            WHERE cadence_seconds = ? AND enabled = 1`,
      args: [cadenceSeconds],
    });
    const startSlot = Number(result.rows[0]?.rollout_start_slot);
    if (!Number.isSafeInteger(startSlot) || startSlot < 0 || startSlot % cadenceSeconds !== 0) {
      throw new Error('invalid rollout marker');
    }
    return startSlot;
  } catch {
    throw new Error(
      cadenceSeconds === 1800
        ? 'COVERAGE_SLO_30M_SCHEMA_UNAVAILABLE'
        : 'COVERAGE_SLO_900_SCHEMA_UNAVAILABLE'
    );
  }
}

export async function readTursoCoverage30mStartSlot(client: Client): Promise<number> {
  return readTursoCoverageCadenceStartSlot(client, 1800);
}

/** Idempotent enrollment, mirroring `onConflict: 'id', ignoreDuplicates`. */
export async function enrollTursoCoverageTarget(
  client: Client,
  target: TursoCoverageTarget,
  enrolledAt: string = new Date().toISOString()
): Promise<void> {
  await client.execute({
    sql: `
      INSERT INTO coverage_slo_targets (id, asset, chain_id, policy_id, objective_bps, enrolled_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO NOTHING
    `,
    args: [
      target.id,
      target.asset,
      target.chainId,
      target.policyId,
      target.objectiveBps,
      enrolledAt,
    ],
  });
}

/** True when the slot already has a first-attempt sample. */
export async function hasTursoCoverageSample(
  client: Client,
  targetId: string,
  slot: number,
  cadenceSeconds: CoverageSlotCadenceSeconds = 900
): Promise<boolean> {
  const result = await client.execute({
    sql: `SELECT 1 FROM ${sampleTable(cadenceSeconds)} WHERE target_id = ? AND slot = ?`,
    args: [targetId, slot],
  });
  return result.rows.length > 0;
}

function insertSampleSql(cadenceSeconds: CoverageSlotCadenceSeconds): string {
  return `
  INSERT INTO ${sampleTable(cadenceSeconds)} (
    target_id, slot, status, signed_ready, reasons, proof, recorded_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (target_id, slot) DO NOTHING
`;
}

/** Duplicate-tolerant sample insert, mirroring the Supabase upsert. */
export async function insertTursoCoverageSample(
  client: Client,
  sample: TursoCoverageSample,
  cadenceSeconds: CoverageSlotCadenceSeconds = 900
): Promise<boolean> {
  const statements: InStatement[] = [
    {
      sql: insertSampleSql(cadenceSeconds),
      args: [
        sample.targetId,
        sample.slot,
        sample.status,
        sample.signedReady ? 1 : 0,
        JSON.stringify(sample.reasons),
        sample.proof === null || sample.proof === undefined ? null : JSON.stringify(sample.proof),
        sample.recordedAt,
      ] satisfies InValue[],
    },
  ];
  const results = await client.batch(statements, 'write');
  return Number(results[0]?.rowsAffected ?? 0) > 0;
}

export interface TursoCoverageAlertHistoryRow {
  target_id: string;
  slot: number;
  status: string;
  signed_ready: number;
}

/** Window history for alert state-change detection (previous 3 slots). */
export async function readTursoCoverageAlertHistory(
  client: Client,
  targetIds: readonly string[],
  fromSlot: number,
  toSlotExclusive: number,
  cadenceSeconds: CoverageSlotCadenceSeconds = 900
): Promise<TursoCoverageAlertHistoryRow[]> {
  if (targetIds.length === 0) return [];
  const rolloutStartSlot = await readTursoCoverageCadenceStartSlot(client, cadenceSeconds);
  const placeholders = targetIds.map(() => '?').join(', ');
  const result = await client.execute({
    sql: `SELECT target_id, slot, status, signed_ready
          FROM ${sampleTable(cadenceSeconds)}
          WHERE target_id IN (${placeholders}) AND slot >= ? AND slot < ?
          ORDER BY target_id, slot`,
    args: [...targetIds, Math.max(fromSlot, rolloutStartSlot), toSlotExclusive],
  });
  return result.rows.map((row) => ({
    target_id: String(row.target_id),
    slot: Number(row.slot),
    status: String(row.status),
    signed_ready: Number(row.signed_ready),
  }));
}

/** Retention trim (90-day window, migration 0138). Best-effort per run. */
export async function trimTursoCoverageSamples(
  client: Client,
  retentionDays: number,
  now: Date = new Date(),
  cadenceSeconds: CoverageSlotCadenceSeconds = 900
): Promise<number> {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) {
    throw new Error('retentionDays must be a positive integer');
  }
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
  const result = await client.execute({
    sql: `DELETE FROM ${sampleTable(cadenceSeconds)} WHERE recorded_at < ?`,
    args: [cutoff],
  });
  const deleted = Number(result.rowsAffected);
  if (!Number.isSafeInteger(deleted) || deleted < 0) {
    throw new Error('COVERAGE_SLO_RETENTION_DELETE_COUNT_UNAVAILABLE');
  }
  return deleted;
}

export interface TursoCoverageSummaryRow {
  id: string;
  asset: string;
  chain_id: number;
  policy_id: string;
  objective_bps: number;
  expected: number;
  observed: number;
  data_ready: number;
  signed_ready: number;
  unavailable: number;
  missing: number;
  latest: {
    slot: number;
    status: string;
    signedReady: boolean;
    reasons: string[];
    providers: unknown;
  } | null;
}

const SUPPORTED_WINDOWS = [24, 168, 672] as const;

/**
 * JS port of the cadence-specific coverage summary: per target, aggregate
 * samples inside [max(enrolled_slot, rollout_slot, end_slot - window), end)
 * and attach the newest post-rollout sample. The repository does not filter
 * by policy — callers do that.
 */
export async function readTursoCoverageSummary(
  client: Client,
  windowHours: 24 | 168 | 672,
  now: Date = new Date(),
  cadenceSeconds: CoverageSlotCadenceSeconds = 900
): Promise<TursoCoverageSummaryRow[]> {
  if (!SUPPORTED_WINDOWS.includes(windowHours)) {
    throw new Error('Unsupported SLO window');
  }
  if (cadenceSeconds !== 900 && cadenceSeconds !== 1800) {
    throw new Error('Unsupported coverage cadence');
  }
  const intervalMs = cadenceSeconds * 1000;
  const endSlot = Math.floor(now.getTime() / intervalMs) * cadenceSeconds;
  const rolloutStartSlot = await readTursoCoverageCadenceStartSlot(client, cadenceSeconds);
  const table = sampleTable(cadenceSeconds);
  const targets = await client.execute(
    `SELECT id, asset, chain_id, policy_id, objective_bps, enrolled_at
     FROM coverage_slo_targets ORDER BY asset, chain_id, policy_id`
  );

  const rows: TursoCoverageSummaryRow[] = [];
  for (const target of targets.rows) {
    const enrolledMs = Date.parse(String(target.enrolled_at ?? ''));
    // Rows enrolled before the v5 column existed carry an empty string; treat
    // them as enrolled at the epoch so the full window is evaluated.
    const enrolledSlot = Number.isFinite(enrolledMs)
      ? Math.ceil(enrolledMs / intervalMs) * cadenceSeconds
      : 0;
    const startSlot = Math.max(enrolledSlot, rolloutStartSlot, endSlot - windowHours * 3600);
    const samples = await client.execute({
      sql: `SELECT slot, status, signed_ready, reasons, proof
            FROM ${table}
            WHERE target_id = ? AND slot >= ? AND slot < ?
            ORDER BY slot ASC`,
      args: [String(target.id), startSlot, endSlot],
    });
    // Mirrors the RPC: the newest sample is NOT window-bounded, so a sample
    // written for the in-progress slot is still visible to alert checks.
    const newest = await client.execute({
      sql: `SELECT slot, status, signed_ready, reasons, proof
            FROM ${table}
            WHERE target_id = ? AND slot >= ?
            ORDER BY slot DESC LIMIT 1`,
      args: [String(target.id), rolloutStartSlot],
    });

    let dataReady = 0;
    let signedReady = 0;
    let unavailable = 0;
    for (const sample of samples.rows) {
      const status = String(sample.status);
      if (status === 'PASS') dataReady++;
      if (Number(sample.signed_ready) === 1) signedReady++;
      if (status === 'UNAVAILABLE') unavailable++;
    }
    const newestRow = newest.rows[0];
    let latest: TursoCoverageSummaryRow['latest'] = null;
    if (newestRow) {
      const proof =
        newestRow.proof === null || newestRow.proof === undefined
          ? null
          : (JSON.parse(String(newestRow.proof)) as Record<string, unknown>);
      const providers =
        proof !== null &&
        typeof proof === 'object' &&
        'report' in proof &&
        typeof proof.report === 'object' &&
        proof.report !== null &&
        'evaluation' in proof.report &&
        typeof (proof.report as Record<string, unknown>).evaluation === 'object'
          ? ((proof.report as Record<string, unknown>).evaluation as Record<string, unknown>)
              .providers
          : undefined;
      latest = {
        slot: Number(newestRow.slot),
        status: String(newestRow.status),
        signedReady: Number(newestRow.signed_ready) === 1,
        reasons: JSON.parse(String(newestRow.reasons)) as string[],
        providers,
      };
    }

    const expected = Math.max(0, Math.floor((endSlot - startSlot) / cadenceSeconds));
    const observed = samples.rows.length;
    rows.push({
      id: String(target.id),
      asset: String(target.asset),
      chain_id: Number(target.chain_id),
      policy_id: String(target.policy_id),
      objective_bps: Number(target.objective_bps),
      expected,
      observed,
      data_ready: dataReady,
      signed_ready: signedReady,
      unavailable,
      missing: Math.max(0, expected - observed),
      latest,
    });
  }
  return rows;
}
