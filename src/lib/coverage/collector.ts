import {
  enrollCoverageTarget,
  hasCoverageSample,
  insertCoverageSample,
  readCoverageHistory,
  readCoverageRollout,
  readCoverageSummaries,
  resolveCoverageSloBinding,
  trimCoverageSamples,
} from '@/lib/d1/coverageSloRepository';
import { createLogger } from '@/lib/utils/logger';
import { throwIfAborted } from '@/lib/utils/requestDeadline';

import { assessCoverage, COVERAGE_POLICY_ID } from './service';
import { summarizeCoverageSlo, type CoverageSloCounts } from './slo';

// The route has a 240s ceiling. A stalled D1 request must fail with a useful
// stage code while the immutable slot can still be retried.
const COVERAGE_DB_TIMEOUT_MS = 20_000;
const logger = createLogger('coverage-slo-collector');
// Five targets run sequentially. Keep each probe bounded so one degraded
// oracle quorum cannot consume the route's entire platform allowance.
const COVERAGE_TARGET_TIMEOUT_MS = 45_000;
// D1 retention window (mirrors migration 0170's 90-day cleanup contract).
const COVERAGE_SAMPLE_RETENTION_DAYS = 90;

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function databaseDeadline(signal?: AbortSignal): AbortSignal {
  return combineSignals(signal, COVERAGE_DB_TIMEOUT_MS);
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
  if (cadenceSeconds !== 900 && cadenceSeconds !== 1800) {
    throw new Error('COVERAGE_SLOT_CADENCE_INVALID');
  }
  throwIfAborted(options.signal);
  const db = await resolveCoverageSloBinding();
  const scheduledMs = options.scheduledFor ? Date.parse(options.scheduledFor) : Date.now();
  if (!Number.isFinite(scheduledMs)) throw new Error('COVERAGE_SCHEDULED_FOR_INVALID');
  const slot = Math.floor(scheduledMs / (cadenceSeconds * 1000)) * cadenceSeconds;
  // Missing or disabled cadence markers must fail before retention,
  // enrollment, or provider probes.
  const rolloutStartSlot = await readCoverageRollout(
    db,
    cadenceSeconds,
    COVERAGE_POLICY_ID,
    options.signal
  );
  if (slot < rolloutStartSlot) throw new Error('COVERAGE_SLOT_BEFORE_ROLLOUT');
  // A cleanup failure fails the scheduled job closed. Exact source slot
  // evidence must not be reported as a successful collection when the
  // retention obligation could not be verified.
  try {
    const deleted = await trimCoverageSamples(db, cadenceSeconds, Date.now(), options.signal);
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
    logger.error('D1 retention cleanup failed', new Error(failureCode), {
      cadenceSeconds,
      retentionDays: COVERAGE_SAMPLE_RETENTION_DAYS,
      failureCode,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    throw new Error(failureCode);
  }
  const results: { asset: string; chainId: number; slot: number; status: string }[] = [];
  for (const target of COVERAGE_TARGETS) {
    throwIfAborted(options.signal);
    const id = `${target.asset}:${target.chainId}:${COVERAGE_POLICY_ID}`;
    await enrollCoverageTarget(
      db,
      {
        id,
        asset: target.asset,
        chainId: target.chainId,
        policyId: COVERAGE_POLICY_ID,
        objectiveBps: 9900,
      },
      databaseDeadline(options.signal)
    );
    if (await hasCoverageSample(db, id, slot, cadenceSeconds, databaseDeadline(options.signal))) {
      results.push({ ...target, slot, status: 'ALREADY_RECORDED' });
      continue;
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
    const inserted = await insertCoverageSample(
      db,
      {
        targetId: id,
        slot,
        status,
        signedReady,
        reasons,
        proof,
      },
      cadenceSeconds,
      databaseDeadline(options.signal)
    );
    if (!inserted) {
      results.push({ ...target, slot, status: 'ALREADY_RECORDED' });
      continue;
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
  if (cadenceSeconds !== 900 && cadenceSeconds !== 1800) {
    throw new Error('COVERAGE_SLOT_CADENCE_INVALID');
  }
  throwIfAborted(options.signal);
  const db = await resolveCoverageSloBinding();
  const start = await readCoverageRollout(db, cadenceSeconds, COVERAGE_POLICY_ID, options.signal);
  const targets = COVERAGE_TARGETS.map((target) => ({
    id: `${target.asset}:${target.chainId}:${COVERAGE_POLICY_ID}`,
    asset: target.asset,
    chainId: target.chainId,
    policyId: COVERAGE_POLICY_ID,
    objectiveBps: 9900,
  }));
  const rows = await readCoverageSummaries(
    db,
    targets,
    cadenceSeconds,
    start,
    hours,
    Date.now(),
    options.signal
  );
  return {
    windowHours: hours,
    cadenceSeconds,
    measuredAt: new Date().toISOString(),
    limitation: 'Fixed-slot sampled readiness, not continuous uptime, trade safety or an SLA.',
    targets: (rows as unknown as SummaryRow[]).map((row) => ({
      ...row,
      ...summarizeCoverageSlo(row),
    })),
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
  if (cadenceSeconds !== 900 && cadenceSeconds !== 1800) {
    throw new Error('COVERAGE_SLOT_CADENCE_INVALID');
  }
  throwIfAborted(options.signal);
  const fresh = samples.filter((sample) => sample.status !== 'ALREADY_RECORDED');
  if (fresh.length === 0) return { newFailures: [], recoveries: [] };
  const slots = new Set(fresh.map((sample) => sample.slot));
  if (slots.size !== 1) throw new Error('COVERAGE_SAMPLE_SLOT_MISMATCH');
  const slot = fresh[0].slot;
  const ids = fresh.map((sample) => `${sample.asset}:${sample.chainId}:${COVERAGE_POLICY_ID}`);
  const db = await resolveCoverageSloBinding();
  const rolloutStartSlot = await readCoverageRollout(
    db,
    cadenceSeconds,
    COVERAGE_POLICY_ID,
    options.signal
  );
  const data = await readCoverageHistory(
    db,
    ids,
    cadenceSeconds,
    Math.max(slot - 3 * cadenceSeconds, rolloutStartSlot),
    slot,
    options.signal
  );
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
