export interface CoverageD1Result<T = Record<string, unknown>> {
  success?: boolean;
  results?: T[];
  meta?: { changes?: number };
}
export interface CoverageD1Statement {
  bind(...values: (string | number)[]): CoverageD1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<CoverageD1Result<T>>;
  run(): Promise<CoverageD1Result>;
}
export interface CoverageD1Database {
  prepare(sql: string): CoverageD1Statement;
}

let resolver: (() => unknown | Promise<unknown>) | undefined;
export function installCoverageSloWorkerBindingResolver(
  next: () => unknown | Promise<unknown>
): void {
  resolver = next;
}
export async function resolveCoverageSloBinding(): Promise<CoverageD1Database> {
  const db = resolver ? await resolver() : null;
  if (!db || typeof db !== 'object' || typeof (db as CoverageD1Database).prepare !== 'function')
    throw new Error('COVERAGE_D1_BINDING_UNAVAILABLE');
  return db as CoverageD1Database;
}
export const READ_COVERAGE_ROLLOUT = `SELECT start_slot FROM coverage_slo_d1_rollout
  WHERE cadence_seconds = ? AND policy_id = ? AND enabled = 1 AND retention_ready = 1`;
export const INSERT_COVERAGE_TARGET = `INSERT INTO coverage_slo_d1_targets
  (target_id, asset, chain_id, policy_id, objective_bps, enrolled_at_ms) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(target_id) DO NOTHING`;
export const READ_COVERAGE_TARGET = `SELECT target_id, asset, chain_id, policy_id, objective_bps, enrolled_at_ms
  FROM coverage_slo_d1_targets WHERE target_id = ?`;
export const READ_COVERAGE_SAMPLE = `SELECT slot FROM coverage_slo_d1_samples
  WHERE target_id = ? AND cadence_seconds = ? AND slot = ?`;
export const INSERT_COVERAGE_SAMPLE = `INSERT INTO coverage_slo_d1_samples
  (target_id, cadence_seconds, slot, status, signed_ready, reasons_json, proof_json, recorded_at_ms)
  VALUES (?, ?, ?, ?, ?, ?, NULLIF(?, ''), ?)
  ON CONFLICT(target_id, cadence_seconds, slot) DO NOTHING`;
export const DELETE_EXPIRED_COVERAGE_SAMPLES = `DELETE FROM coverage_slo_d1_samples
  WHERE rowid IN (SELECT rowid FROM coverage_slo_d1_samples
    WHERE cadence_seconds = ? AND recorded_at_ms < ?
    ORDER BY recorded_at_ms LIMIT 500)`;
export const READ_COVERAGE_COUNTS = `SELECT t.target_id, t.asset, t.chain_id,
  t.policy_id, t.objective_bps, t.enrolled_at_ms, count(s.slot) AS observed,
  coalesce(sum(s.status = 'PASS'), 0) AS data_ready,
  coalesce(sum(s.signed_ready), 0) AS signed_ready,
  coalesce(sum(s.status = 'UNAVAILABLE'), 0) AS unavailable
  FROM coverage_slo_d1_targets AS t
  LEFT JOIN coverage_slo_d1_samples AS s
    ON s.target_id = t.target_id AND s.cadence_seconds = ? AND s.slot >= ? AND s.slot < ?
    AND s.slot * 1000 >= t.enrolled_at_ms
  WHERE t.target_id = ? GROUP BY t.target_id`;
export const READ_COVERAGE_LATEST = `SELECT slot, status, signed_ready, reasons_json,
  json_extract(proof_json, '$.report.evaluation.providers') AS providers_json
  FROM coverage_slo_d1_samples
  WHERE target_id = ? AND cadence_seconds = ? AND slot >= ? AND slot <= ?
  ORDER BY slot DESC LIMIT 1`;
export const READ_COVERAGE_HISTORY = `SELECT target_id, slot, status, signed_ready
  FROM coverage_slo_d1_samples
  WHERE target_id IN (SELECT value FROM json_each(?))
    AND cadence_seconds = ? AND slot >= ? AND slot < ?
  ORDER BY target_id, slot`;

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function label(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 160 &&
    /^[A-Za-z0-9:._-]+$/.test(value)
  );
}
function cadence(value: number): asserts value is 900 | 1800 {
  if (value !== 900 && value !== 1800) throw new Error('COVERAGE_SLOT_CADENCE_INVALID');
}
export async function withCoverageDeadline<T>(
  work: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const deadline = AbortSignal.timeout(20_000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  if (combined.aborted) throw new Error('COVERAGE_D1_DEADLINE');
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('COVERAGE_D1_DEADLINE'));
    combined.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    combined.removeEventListener('abort', onAbort);
  }
}
export async function readCoverageRollout(
  db: CoverageD1Database,
  cadenceSeconds: number,
  policyId: string,
  signal?: AbortSignal
): Promise<number> {
  cadence(cadenceSeconds);
  if (!label(policyId)) throw new Error('COVERAGE_POLICY_INVALID');
  const row = await withCoverageDeadline(
    () =>
      db
        .prepare(READ_COVERAGE_ROLLOUT)
        .bind(cadenceSeconds, policyId)
        .first<{ start_slot: unknown }>(),
    signal
  );
  if (!row || !integer(row.start_slot) || row.start_slot % cadenceSeconds !== 0)
    throw new Error('COVERAGE_D1_ROLLOUT_UNAVAILABLE');
  return row.start_slot;
}
export interface CoverageD1Target {
  id: string;
  asset: string;
  chainId: number;
  policyId: string;
  objectiveBps: number;
}
export async function enrollCoverageTarget(
  db: CoverageD1Database,
  target: CoverageD1Target,
  signal?: AbortSignal
): Promise<void> {
  if (
    !label(target.id) ||
    !label(target.asset) ||
    !label(target.policyId) ||
    !integer(target.chainId) ||
    target.chainId === 0 ||
    !integer(target.objectiveBps) ||
    target.objectiveBps < 1 ||
    target.objectiveBps >= 10000
  )
    throw new Error('COVERAGE_D1_TARGET_INVALID');
  const result = await withCoverageDeadline(
    () =>
      db
        .prepare(INSERT_COVERAGE_TARGET)
        .bind(
          target.id,
          target.asset,
          target.chainId,
          target.policyId,
          target.objectiveBps,
          Date.now()
        )
        .run(),
    signal
  );
  if (result.success !== true) throw new Error('COVERAGE_D1_ENROLLMENT_FAILED');
  const row = await withCoverageDeadline(
    () => db.prepare(READ_COVERAGE_TARGET).bind(target.id).first<Record<string, unknown>>(),
    signal
  );
  if (
    !row ||
    row.target_id !== target.id ||
    row.asset !== target.asset ||
    row.chain_id !== target.chainId ||
    row.policy_id !== target.policyId ||
    row.objective_bps !== target.objectiveBps ||
    !integer(row.enrolled_at_ms)
  )
    throw new Error('COVERAGE_D1_TARGET_MISMATCH');
}
export async function hasCoverageSample(
  db: CoverageD1Database,
  id: string,
  slot: number,
  cadenceSeconds: number,
  signal?: AbortSignal
): Promise<boolean> {
  cadence(cadenceSeconds);
  if (!label(id) || !integer(slot) || slot % cadenceSeconds)
    throw new Error('COVERAGE_SLOT_INVALID');
  return !!(await withCoverageDeadline(
    () => db.prepare(READ_COVERAGE_SAMPLE).bind(id, cadenceSeconds, slot).first(),
    signal
  ));
}
export async function insertCoverageSample(
  db: CoverageD1Database,
  sample: {
    targetId: string;
    slot: number;
    status: string;
    signedReady: boolean;
    reasons: string[];
    proof: unknown;
  },
  cadenceSeconds: number,
  signal?: AbortSignal
): Promise<boolean> {
  cadence(cadenceSeconds);
  const reasons = JSON.stringify(sample.reasons);
  const proof = sample.proof == null ? '' : JSON.stringify(sample.proof);
  if (
    !label(sample.targetId) ||
    !label(sample.status) ||
    !integer(sample.slot) ||
    sample.slot % cadenceSeconds ||
    sample.reasons.length > 64 ||
    sample.reasons.some((r) => typeof r !== 'string' || r.length > 160) ||
    reasons.length > 8192 ||
    typeof proof !== 'string' ||
    new TextEncoder().encode(proof).length > 131072 ||
    (sample.signedReady && sample.status !== 'PASS')
  )
    throw new Error('COVERAGE_D1_SAMPLE_INVALID');
  const result = await withCoverageDeadline(
    () =>
      db
        .prepare(INSERT_COVERAGE_SAMPLE)
        .bind(
          sample.targetId,
          cadenceSeconds,
          sample.slot,
          sample.status,
          sample.signedReady ? 1 : 0,
          reasons,
          proof,
          Date.now()
        )
        .run(),
    signal
  );
  if (result.success !== true || (result.meta?.changes !== 0 && result.meta?.changes !== 1))
    throw new Error('COVERAGE_D1_PERSISTENCE_FAILED');
  return result.meta?.changes === 1;
}
// A full batch may leave an unbounded backlog. Stop collection until a later
// scheduled invocation has drained it, mirroring the legacy retention gate.
export async function trimCoverageSamples(
  db: CoverageD1Database,
  cadenceSeconds: number,
  nowMs: number,
  signal?: AbortSignal
): Promise<number> {
  cadence(cadenceSeconds);
  if (!integer(nowMs)) throw new Error('COVERAGE_D1_RETENTION_INVALID');
  const cutoff = Math.max(0, nowMs - 90 * 86_400_000);
  const result = await withCoverageDeadline(
    () => db.prepare(DELETE_EXPIRED_COVERAGE_SAMPLES).bind(cadenceSeconds, cutoff).run(),
    signal
  );
  const deleted = result.meta?.changes;
  if (result.success !== true || !integer(deleted) || deleted > 500)
    throw new Error('COVERAGE_D1_RETENTION_FAILED');
  if (deleted === 500) throw new Error('COVERAGE_D1_RETENTION_BACKLOG');
  return deleted;
}
export interface CoverageD1Summary {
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
    providers?: unknown;
  } | null;
}
export async function readCoverageSummaries(
  db: CoverageD1Database,
  targets: readonly CoverageD1Target[],
  cadenceSeconds: number,
  startSlot: number,
  windowHours: 24 | 168 | 672,
  nowMs: number,
  signal?: AbortSignal
): Promise<CoverageD1Summary[]> {
  cadence(cadenceSeconds);
  if (
    targets.length > 5 ||
    ![24, 168, 672].includes(windowHours) ||
    !integer(startSlot) ||
    startSlot % cadenceSeconds ||
    !integer(nowMs)
  )
    throw new Error('COVERAGE_D1_SUMMARY_INVALID');
  const current = Math.floor(nowMs / (cadenceSeconds * 1000)) * cadenceSeconds;
  const start = Math.max(startSlot, current - windowHours * 3600);
  const summaries: CoverageD1Summary[] = [];
  for (const target of targets) {
    if (!label(target.id) || !label(target.asset) || !label(target.policyId))
      throw new Error('COVERAGE_D1_TARGET_INVALID');
    const counts = await withCoverageDeadline(
      () =>
        db
          .prepare(READ_COVERAGE_COUNTS)
          .bind(cadenceSeconds, start, current, target.id)
          .first<Record<string, unknown>>(),
      signal
    );
    const latest = await withCoverageDeadline(
      () =>
        db
          .prepare(READ_COVERAGE_LATEST)
          .bind(target.id, cadenceSeconds, startSlot, current)
          .first<Record<string, unknown>>(),
      signal
    );
    if (
      !counts ||
      counts.target_id !== target.id ||
      counts.asset !== target.asset ||
      counts.chain_id !== target.chainId ||
      counts.policy_id !== target.policyId ||
      counts.objective_bps !== target.objectiveBps ||
      !integer(counts.enrolled_at_ms) ||
      !integer(counts.observed) ||
      !integer(counts.data_ready) ||
      !integer(counts.signed_ready) ||
      !integer(counts.unavailable) ||
      counts.observed >
        Math.max(
          0,
          Math.floor(
            (current -
              Math.max(
                start,
                Math.ceil(counts.enrolled_at_ms / (cadenceSeconds * 1000)) * cadenceSeconds
              )) /
              cadenceSeconds
          )
        ) ||
      counts.data_ready > counts.observed ||
      counts.signed_ready > counts.data_ready ||
      counts.unavailable + counts.data_ready > counts.observed
    )
      throw new Error('COVERAGE_D1_COUNTS_INVALID');
    const enrolledSlot =
      Math.ceil(counts.enrolled_at_ms / (cadenceSeconds * 1000)) * cadenceSeconds;
    const expected = Math.max(
      0,
      Math.floor((current - Math.max(start, enrolledSlot)) / cadenceSeconds)
    );
    let parsedLatest: CoverageD1Summary['latest'] = null;
    if (latest) {
      if (
        !integer(latest.slot) ||
        latest.slot % cadenceSeconds ||
        latest.slot < startSlot ||
        latest.slot > current ||
        !label(latest.status) ||
        (latest.signed_ready !== 0 && latest.signed_ready !== 1) ||
        typeof latest.reasons_json !== 'string'
      )
        throw new Error('COVERAGE_D1_LATEST_INVALID');
      const reasons: unknown = JSON.parse(latest.reasons_json);
      if (!Array.isArray(reasons) || reasons.some((r) => typeof r !== 'string'))
        throw new Error('COVERAGE_D1_LATEST_INVALID');
      parsedLatest = {
        slot: latest.slot,
        status: latest.status,
        signedReady: latest.signed_ready === 1,
        reasons,
        ...(typeof latest.providers_json === 'string'
          ? { providers: JSON.parse(latest.providers_json) as unknown }
          : {}),
      };
    }
    summaries.push({
      id: target.id,
      asset: target.asset,
      chain_id: target.chainId,
      policy_id: target.policyId,
      objective_bps: target.objectiveBps,
      expected,
      observed: counts.observed,
      data_ready: counts.data_ready,
      signed_ready: counts.signed_ready,
      unavailable: counts.unavailable,
      missing: expected - counts.observed,
      latest: parsedLatest,
    });
  }
  return summaries;
}
export async function readCoverageHistory(
  db: CoverageD1Database,
  ids: readonly string[],
  cadenceSeconds: number,
  from: number,
  before: number,
  signal?: AbortSignal
): Promise<{ target_id: string; slot: number; status: string; signed_ready: number }[]> {
  cadence(cadenceSeconds);
  if (
    !ids.length ||
    ids.length > 5 ||
    new Set(ids).size !== ids.length ||
    !ids.every(label) ||
    !Number.isSafeInteger(from) ||
    !integer(before) ||
    before - from > 3 * cadenceSeconds ||
    from > before
  )
    throw new Error('COVERAGE_D1_HISTORY_INVALID');
  const result = await withCoverageDeadline(
    () =>
      db
        .prepare(READ_COVERAGE_HISTORY)
        .bind(JSON.stringify(ids), cadenceSeconds, Math.max(0, from), before)
        .all<Record<string, unknown>>(),
    signal
  );
  if (
    result.success !== true ||
    !Array.isArray(result.results) ||
    result.results.length > ids.length * 3
  )
    throw new Error('COVERAGE_D1_HISTORY_INVALID');
  return result.results.map((row) => {
    if (
      !label(row.target_id) ||
      !ids.includes(row.target_id) ||
      !integer(row.slot) ||
      row.slot < Math.max(0, from) ||
      row.slot >= before ||
      row.slot % cadenceSeconds ||
      !label(row.status) ||
      (row.signed_ready !== 0 && row.signed_ready !== 1)
    )
      throw new Error('COVERAGE_D1_HISTORY_INVALID');
    return {
      target_id: row.target_id,
      slot: row.slot,
      status: row.status,
      signed_ready: row.signed_ready,
    };
  });
}
