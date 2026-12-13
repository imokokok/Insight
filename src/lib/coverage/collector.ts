import { createServiceRoleClient } from '@/lib/supabase/server';
import { getTursoOpsClient } from '@/lib/turso/ops/client';
import {
  enrollTursoCoverageTarget,
  hasTursoCoverageSample,
  insertTursoCoverageSample,
  readTursoCoverageAlertHistory,
  readTursoCoverageCadenceStartSlot,
  readTursoCoverageSloMode,
  readTursoCoverageSummary,
  trimTursoCoverageSamples,
} from '@/lib/turso/ops/coverageSloRepository';
import { ensureTursoOpsSchema } from '@/lib/turso/ops/schema';
import { createLogger } from '@/lib/utils/logger';
import { throwIfAborted } from '@/lib/utils/requestDeadline';

import { assessCoverage, COVERAGE_POLICY_ID } from './service';
import { summarizeCoverageSlo, type CoverageSloCounts } from './slo';

// The route has a 240s ceiling. A stalled PostgREST request must fail with a
// useful stage code while the immutable slot can still be retried.
const COVERAGE_DB_TIMEOUT_MS = 20_000;
const logger = createLogger('coverage-slo-collector');
// Five targets run sequentially. Keep each probe bounded so one degraded
// oracle quorum cannot consume the route's entire platform allowance.
const COVERAGE_TARGET_TIMEOUT_MS = 45_000;
// Turso retention window (mirrors migration 0138's 90-day cleanup).
const COVERAGE_SAMPLE_RETENTION_DAYS = 90;

function resolveCoverageTursoMode(cadenceSeconds: number): boolean {
  if (cadenceSeconds !== 900 && cadenceSeconds !== 1800) {
    throw new Error('COVERAGE_SLOT_CADENCE_INVALID');
  }
  const tursoMode = readTursoCoverageSloMode() === 'turso';
  if (!tursoMode && cadenceSeconds !== 1800) {
    // Migration 0159's Supabase RPC has a fixed 30-minute denominator and
    // cannot safely summarize 15-minute samples.
    throw new Error('COVERAGE_SUPABASE_RPC_REQUIRES_1800S_CADENCE');
  }
  return tursoMode;
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function databaseDeadline(signal?: AbortSignal): AbortSignal {
  return combineSignals(signal, COVERAGE_DB_TIMEOUT_MS);
}

async function assertSupabaseCoverage30mReady(
  db: ReturnType<typeof createServiceRoleClient>,
  signal?: AbortSignal
): Promise<number> {
  const { data, error } = await db
    .rpc('coverage_slo_30m_rollout_status')
    .abortSignal(databaseDeadline(signal));
  throwIfAborted(signal);
  const startSlot = typeof data === 'number' ? data : Number.NaN;
  if (error || !Number.isSafeInteger(startSlot) || startSlot < 0 || startSlot % 1800 !== 0) {
    throw new Error('COVERAGE_SLO_30M_SCHEMA_UNAVAILABLE');
  }
  return startSlot;
}

// Bounded production baseline; adding a new scope enrolls it from the current time.
export const COVERAGE_TARGETS = [
  { asset: 'ETH', chainId: 1 },
  { asset: 'USDC', chainId: 1 },
  { asset: 'ETH', chainId: 8453 },
  { asset: 'USDC', chainId: 8453 },
  { asset: 'HYPE', chainId: 999 },
] as const;

export async function collectCoverageSlo(
  options: { signal?: AbortSignal; scheduledFor?: string; cadenceSeconds?: 900 | 1800 } = {}
) {
  const cadenceSeconds = options.cadenceSeconds ?? 1800;
  const tursoMode = resolveCoverageTursoMode(cadenceSeconds);
  const scheduledMs = options.scheduledFor ? Date.parse(options.scheduledFor) : Date.now();
  if (!Number.isFinite(scheduledMs)) throw new Error('COVERAGE_SCHEDULED_FOR_INVALID');
  const slot = Math.floor(scheduledMs / (cadenceSeconds * 1000)) * cadenceSeconds;
  let rolloutStartSlot: number | null = null;
  // Egress retirement (2026-11): under TURSO_COVERAGE_SLO_MODE=turso the
  // enrollment/dedupe/persist calls land in the Turso ops data plane.
  const tursoDb = tursoMode ? getTursoOpsClient() : null;
  if (tursoDb) {
    await ensureTursoOpsSchema(tursoDb);
    // Missing or disabled cadence markers must fail before retention,
    // enrollment, or provider probes. The 900-second marker bounds the legacy
    // table to post-cutover samples, leaving ambiguous earlier evidence intact.
    rolloutStartSlot = await readTursoCoverageCadenceStartSlot(tursoDb, cadenceSeconds);
    if (slot < rolloutStartSlot) throw new Error('COVERAGE_SLOT_BEFORE_ROLLOUT');
    // A cleanup failure fails the scheduled job closed. Exact source slot
    // evidence must not be reported as a successful collection when the
    // retention obligation could not be verified.
    try {
      const deleted = await trimTursoCoverageSamples(
        tursoDb,
        COVERAGE_SAMPLE_RETENTION_DAYS,
        new Date(),
        cadenceSeconds
      );
      // Keep exact cleanup counts in production logs even when the app logger
      // filters info-level entries in its default production configuration.
      // eslint-disable-next-line no-console -- retained delete counts are cleanup evidence
      console.info('[coverage-slo] retention cleanup completed', {
        cadenceSeconds,
        retentionDays: COVERAGE_SAMPLE_RETENTION_DAYS,
        deleted,
      });
    } catch (error) {
      const failureCode = 'COVERAGE_SLO_RETENTION_CLEANUP_FAILED';
      logger.error('Turso retention cleanup failed', new Error(failureCode), {
        cadenceSeconds,
        retentionDays: COVERAGE_SAMPLE_RETENTION_DAYS,
        failureCode,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      throw new Error(failureCode);
    }
  }
  const supabaseDb = tursoMode ? null : createServiceRoleClient();
  if (supabaseDb && cadenceSeconds === 1800) {
    rolloutStartSlot = await assertSupabaseCoverage30mReady(supabaseDb, options.signal);
    if (slot < rolloutStartSlot) throw new Error('COVERAGE_SLOT_BEFORE_ROLLOUT');
  }
  const results: { asset: string; chainId: number; slot: number; status: string }[] = [];
  for (const target of COVERAGE_TARGETS) {
    throwIfAborted(options.signal);
    const id = `${target.asset}:${target.chainId}:${COVERAGE_POLICY_ID}`;
    const databaseSignal = databaseDeadline(options.signal);
    if (tursoDb) {
      await enrollTursoCoverageTarget(tursoDb, {
        id,
        asset: target.asset,
        chainId: target.chainId,
        policyId: COVERAGE_POLICY_ID,
        objectiveBps: 9900,
      });
    } else {
      const enrollment = await supabaseDb!
        .from('coverage_slo_targets')
        .upsert(
          {
            id,
            asset: target.asset,
            chain_id: target.chainId,
            policy_id: COVERAGE_POLICY_ID,
            objective_bps: 9900,
          },
          { onConflict: 'id', ignoreDuplicates: true }
        )
        .abortSignal(databaseSignal);
      if (enrollment.error) throw new Error('COVERAGE_SLO_ENROLLMENT_FAILED');
    }
    if (tursoDb) {
      if (await hasTursoCoverageSample(tursoDb, id, slot, cadenceSeconds)) {
        results.push({ ...target, slot, status: 'ALREADY_RECORDED' });
        continue;
      }
    } else {
      const existing = await supabaseDb!
        .from(cadenceSeconds === 1800 ? 'coverage_slo_samples_30m' : 'coverage_slo_samples')
        .select('slot')
        .eq('target_id', id)
        .eq('slot', slot)
        .abortSignal(databaseSignal)
        .maybeSingle();
      if (existing.error) throw new Error('COVERAGE_SLO_READ_FAILED');
      if (existing.data) {
        results.push({ ...target, slot, status: 'ALREADY_RECORDED' });
        continue;
      }
    }
    let proof = null;
    let status = 'UNAVAILABLE';
    let reasons = ['PROBE_UNAVAILABLE'];
    try {
      proof = await assessCoverage(
        { ...target, policyId: COVERAGE_POLICY_ID },
        { signal: combineSignals(options.signal, COVERAGE_TARGET_TIMEOUT_MS) }
      );
      status = proof.report.evaluation.status;
      reasons = [...proof.report.evaluation.reasons];
      if (!proof.signature) reasons.push('SIGNER_UNAVAILABLE');
    } catch {
      throwIfAborted(options.signal);
      /* Persist failure, including registry/provider/signer outages. */
    }
    // Never label a slow previous-slot observation as a new current-slot success.
    if (Math.floor(Date.now() / (cadenceSeconds * 1000)) * cadenceSeconds !== slot)
      throw new Error('COVERAGE_SAMPLE_SLOT_ELAPSED');
    const signedReady =
      status === 'PASS' &&
      Boolean(proof?.signature) &&
      proof!.report.validUntil > Math.floor(Date.now() / 1000);
    if (tursoDb) {
      const inserted = await insertTursoCoverageSample(
        tursoDb,
        {
          targetId: id,
          slot,
          status,
          signedReady,
          reasons,
          proof,
          recordedAt: new Date().toISOString(),
        },
        cadenceSeconds
      );
      if (!inserted) {
        results.push({ ...target, slot, status: 'ALREADY_RECORDED' });
        continue;
      }
    } else {
      const saved = await supabaseDb!
        .from(cadenceSeconds === 1800 ? 'coverage_slo_samples_30m' : 'coverage_slo_samples')
        .upsert(
          { target_id: id, slot, status, signed_ready: signedReady, reasons, proof },
          { onConflict: 'target_id,slot', ignoreDuplicates: true }
        )
        .select('target_id,slot')
        .abortSignal(combineSignals(options.signal, COVERAGE_DB_TIMEOUT_MS))
        .maybeSingle();
      if (saved.error) throw new Error('COVERAGE_SLO_PERSISTENCE_FAILED');
      if (!saved.data) {
        results.push({ ...target, slot, status: 'ALREADY_RECORDED' });
        continue;
      }
    }
    results.push({ ...target, slot, status });
  }
  return results;
}

interface SummaryRow extends CoverageSloCounts {
  id: string;
  asset: string;
  chain_id: number;
  policy_id: string;
  latest: {
    slot: number;
    status: string;
    signedReady: boolean;
    reasons: string[];
    /** Safe diagnostic metadata; provider evaluation excludes prices and endpoints. */
    providers?: unknown;
  } | null;
}
export async function getCoverageSlo(
  hours: 24 | 168 | 672 = 24,
  options: { signal?: AbortSignal; cadenceSeconds?: 900 | 1800 } = {}
) {
  const cadenceSeconds = options.cadenceSeconds ?? 1800;
  const tursoMode = resolveCoverageTursoMode(cadenceSeconds);
  throwIfAborted(options.signal);
  if (tursoMode) {
    // Egress-retired read path: cadence-specific sample namespaces and the
    // summary aggregation (JS port of the Supabase RPC) run in Turso.
    const tursoDb = getTursoOpsClient();
    await ensureTursoOpsSchema(tursoDb);
    const rows = await readTursoCoverageSummary(tursoDb, hours, new Date(), cadenceSeconds);
    return {
      windowHours: hours,
      cadenceSeconds,
      measuredAt: new Date().toISOString(),
      limitation: 'Fixed-slot sampled readiness, not continuous uptime, trade safety or an SLA.',
      // Old policy targets and immutable samples remain available for audit, but
      // they must not accrue perpetual missing slots after a policy rotation.
      targets: rows
        .filter((row) => row.policy_id === COVERAGE_POLICY_ID)
        .map((row) => ({ ...row, ...summarizeCoverageSlo(row) })),
    };
  }
  const db = createServiceRoleClient();
  await assertSupabaseCoverage30mReady(db, options.signal);
  const { data, error } = await db
    .rpc('coverage_slo_summary_30m', { window_hours: hours, cadence_seconds: 1800 })
    .abortSignal(databaseDeadline(options.signal));
  throwIfAborted(options.signal);
  if (error || !Array.isArray(data)) throw new Error('COVERAGE_SLO_STORAGE_UNAVAILABLE');
  return {
    windowHours: hours,
    cadenceSeconds,
    measuredAt: new Date().toISOString(),
    limitation: 'Fixed-slot sampled readiness, not continuous uptime, trade safety or an SLA.',
    // Old policy targets and immutable samples remain available for audit, but
    // they must not accrue perpetual missing slots after a policy rotation.
    targets: (data as SummaryRow[])
      .filter((row) => row.policy_id === COVERAGE_POLICY_ID)
      .map((row) => ({ ...row, ...summarizeCoverageSlo(row) })),
  };
}

type CoverageSummary = Awaited<ReturnType<typeof getCoverageSlo>>;
type CoverageSamples = Awaited<ReturnType<typeof collectCoverageSlo>>;

/** Notify on a sustained state change; immutable slots are the incident ledger. */
export async function getCoverageAlertChanges(
  samples: CoverageSamples,
  summary: CoverageSummary,
  options: { signal?: AbortSignal; cadenceSeconds?: 900 | 1800 } = {}
) {
  const cadenceSeconds = options.cadenceSeconds ?? 1800;
  const tursoMode = resolveCoverageTursoMode(cadenceSeconds);
  throwIfAborted(options.signal);
  const fresh = samples.filter((sample) => sample.status !== 'ALREADY_RECORDED');
  if (fresh.length === 0) return { newFailures: [], recoveries: [] };
  const slots = new Set(fresh.map((sample) => sample.slot));
  if (slots.size !== 1) throw new Error('COVERAGE_SAMPLE_SLOT_MISMATCH');
  const slot = fresh[0].slot;
  const ids = fresh.map((sample) => `${sample.asset}:${sample.chainId}:${COVERAGE_POLICY_ID}`);
  let data: { target_id: string; slot: number; status: string; signed_ready: number }[];
  let rolloutStartSlot = 0;
  if (tursoMode) {
    rolloutStartSlot = await readTursoCoverageCadenceStartSlot(getTursoOpsClient(), cadenceSeconds);
    data = await readTursoCoverageAlertHistory(
      getTursoOpsClient(),
      ids,
      slot - 3 * cadenceSeconds,
      slot,
      cadenceSeconds
    );
  } else {
    const db = createServiceRoleClient();
    rolloutStartSlot = await assertSupabaseCoverage30mReady(db, options.signal);
    const result = await db
      .from('coverage_slo_samples_30m')
      .select('target_id,slot,status,signed_ready')
      .in('target_id', ids)
      .gte('slot', Math.max(slot - 3 * cadenceSeconds, rolloutStartSlot))
      .lt('slot', slot)
      .abortSignal(databaseDeadline(options.signal));
    throwIfAborted(options.signal);
    if (result.error || !Array.isArray(result.data)) {
      throw new Error('COVERAGE_ALERT_HISTORY_UNAVAILABLE');
    }
    data = result.data;
  }
  const previous = new Map(data.map((row) => [`${row.target_id}:${row.slot}`, row]));
  const current = new Map(summary.targets.map((target) => [target.id, target]));
  const newFailures: { asset: string; chainId: number; status: string; reasons: string[] }[] = [];
  const recoveries: { asset: string; chainId: number }[] = [];

  for (const sample of fresh) {
    const id = `${sample.asset}:${sample.chainId}:${COVERAGE_POLICY_ID}`;
    const latest = current.get(id)?.latest;
    if (!latest || latest.slot !== slot || latest.status !== sample.status)
      throw new Error('COVERAGE_ALERT_CURRENT_SAMPLE_UNAVAILABLE');
    const wasBad = (pastSlot: number) => {
      const record = previous.get(`${id}:${pastSlot}`);
      return record ? record.status !== 'PASS' || !record.signed_ready : false;
    };
    const isBad = latest.status !== 'PASS' || !latest.signedReady;
    // A single bad sample remains visible in the SLO and logs. Two consecutive
    // bad samples open one incident. A one-slot good blip cannot close it.
    if (
      isBad &&
      wasBad(slot - cadenceSeconds) &&
      !wasBad(slot - 2 * cadenceSeconds) &&
      !wasBad(slot - 3 * cadenceSeconds)
    )
      newFailures.push({
        asset: sample.asset,
        chainId: sample.chainId,
        status: latest.status,
        reasons: latest.reasons,
      });
    if (!isBad && !wasBad(slot - cadenceSeconds) && wasBad(slot - 2 * cadenceSeconds))
      recoveries.push({ asset: sample.asset, chainId: sample.chainId });
  }
  return { newFailures, recoveries };
}
