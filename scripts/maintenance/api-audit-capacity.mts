const MAX_OBSERVATION_AGE_MS = 26 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const MAX_BACKUP_GENERATIONS = 52;

export interface ApiAuditCapacityReport {
  status: 'unknown' | 'over-budget' | 'within-budget';
  observation: {
    auditAt: string | null;
    auditSource: string | null;
    neonAt: string | null;
    neonSource: string | null;
    backupAt: string | null;
    backupSource: string | null;
    projectionAt: string | null;
    projectionSource: string | null;
    costPolicyAt: string | null;
    costPolicySource: string | null;
  };
  retainedBackupGenerations: number | null;
  auditEvents90d: number | null;
  measuredBytesPerEvent: number | null;
  projectedAuditStorageBytes: number | null;
  projectedStorageBytes: number | null;
  storageLimitBytes: number | null;
  projectedCuMilliHours: number | null;
  cuMilliHoursLimit: number | null;
  projectedEgressBytes: number | null;
  egressLimitBytes: number | null;
  blockers: string[];
}

function safeInteger(value: string | undefined, allowZero = false): number | undefined {
  if (value === undefined || value.trim() === '' || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && (allowZero ? parsed >= 0 : parsed > 0)
    ? parsed
    : undefined;
}

function freshObservation(
  env: NodeJS.ProcessEnv,
  observedAtName: string,
  sourceName: string,
  nowMs: number,
  label: string,
  blockers: string[]
): { at: string | null; source: string | null; fresh: boolean } {
  const at = env[observedAtName]?.trim() || null;
  const source = env[sourceName]?.trim() || null;
  const time = at ? Date.parse(at) : NaN;
  let fresh = true;
  if (!source) {
    blockers.push(`${label} evidence source is missing.`);
    fresh = false;
  }
  if (!at || !Number.isFinite(time)) {
    blockers.push(`${label} observation timestamp is missing or invalid.`);
    fresh = false;
  } else if (time > nowMs + MAX_FUTURE_SKEW_MS || nowMs - time > MAX_OBSERVATION_AGE_MS) {
    blockers.push(`${label} observation is stale or too far in the future.`);
    fresh = false;
  }
  return { at, source, fresh };
}

function checkedSum(values: Array<number | undefined>): number | undefined {
  if (values.some((value) => value === undefined)) return undefined;
  let total = 0;
  for (const value of values) {
    total += value as number;
    if (!Number.isSafeInteger(total)) return undefined;
  }
  return total;
}

export function buildApiAuditCapacityReport(
  env: NodeJS.ProcessEnv,
  now = new Date()
): ApiAuditCapacityReport {
  const blockers: string[] = [];
  const nowMs = now.getTime();
  const audit = freshObservation(
    env,
    'P4_AUDIT_OBSERVED_AT',
    'P4_AUDIT_EVIDENCE_SOURCE',
    nowMs,
    'API audit volume and row-size',
    blockers
  );
  const neon = freshObservation(
    env,
    'P4_NEON_USAGE_OBSERVED_AT',
    'P4_NEON_USAGE_EVIDENCE_SOURCE',
    nowMs,
    'Neon storage, compute, and egress',
    blockers
  );
  const backup = freshObservation(
    env,
    'P4_BACKUP_ARTIFACT_OBSERVED_AT',
    'P4_BACKUP_EVIDENCE_SOURCE',
    nowMs,
    'Turso backup artifact size',
    blockers
  );
  const projection = freshObservation(
    env,
    'P4_PROJECTION_OBSERVED_AT',
    'P4_PROJECTION_EVIDENCE_SOURCE',
    nowMs,
    'incremental resource projection',
    blockers
  );
  const costPolicy = freshObservation(
    env,
    'P4_COST_POLICY_OBSERVED_AT',
    'P4_COST_POLICY_EVIDENCE_SOURCE',
    nowMs,
    'no-new-paid-resource policy',
    blockers
  );

  const events = safeInteger(env.P4_API_AUDIT_EVENTS_90D, true);
  const bytesPerEvent = safeInteger(env.P4_API_AUDIT_BYTES_PER_EVENT);
  const baseStorage = safeInteger(env.P4_NEON_BASE_STORAGE_BYTES, true);
  const storageLimit = safeInteger(env.P4_NEON_STORAGE_LIMIT_BYTES);
  const generationBytes = safeInteger(env.P4_TURSO_BACKUP_GENERATION_BYTES);
  const retainedGenerations = safeInteger(env.P4_TURSO_BACKUP_RETENTION_GENERATIONS);
  const growthReserve = safeInteger(env.P4_NEON_GROWTH_RESERVE_BYTES);
  // CU inputs are integer milli-CU-hours (1 CU-hour = 1,000 milli-CU-hours).
  // BASELINE_REMAINING is the forecast baseline consumption for the rest of this billing month.
  const cuUsed = safeInteger(env.P4_NEON_CU_MILLI_HOURS_USED, true);
  const cuLimit = safeInteger(env.P4_NEON_CU_MILLI_HOURS_LIMIT);
  const cuBaselineRemaining = safeInteger(env.P4_NEON_CU_MILLI_HOURS_BASELINE_REMAINING, true);
  const auditWriteCu = safeInteger(env.P4_API_AUDIT_WRITE_MILLI_CU_HOURS, true);
  const backupWriteCu = safeInteger(env.P4_TURSO_BACKUP_WRITE_MILLI_CU_HOURS, true);
  const egressUsed = safeInteger(env.P4_NEON_EGRESS_BYTES_USED, true);
  const egressLimit = safeInteger(env.P4_NEON_EGRESS_LIMIT_BYTES);
  const egressBaselineRemaining = safeInteger(env.P4_NEON_EGRESS_BASELINE_REMAINING, true);
  const auditReadEgress = safeInteger(env.P4_API_AUDIT_READ_EGRESS_BYTES, true);
  const restoreEgress = safeInteger(env.P4_TURSO_BACKUP_RESTORE_EGRESS_BYTES, true);

  const requiredValues: Array<[string, number | undefined]> = [
    ['P4_API_AUDIT_EVENTS_90D', events],
    ['P4_API_AUDIT_BYTES_PER_EVENT', bytesPerEvent],
    ['P4_NEON_BASE_STORAGE_BYTES', baseStorage],
    ['P4_NEON_STORAGE_LIMIT_BYTES', storageLimit],
    ['P4_TURSO_BACKUP_GENERATION_BYTES', generationBytes],
    ['P4_TURSO_BACKUP_RETENTION_GENERATIONS', retainedGenerations],
    ['P4_NEON_GROWTH_RESERVE_BYTES', growthReserve],
    ['P4_NEON_CU_MILLI_HOURS_USED', cuUsed],
    ['P4_NEON_CU_MILLI_HOURS_LIMIT', cuLimit],
    ['P4_NEON_CU_MILLI_HOURS_BASELINE_REMAINING', cuBaselineRemaining],
    ['P4_API_AUDIT_WRITE_MILLI_CU_HOURS', auditWriteCu],
    ['P4_TURSO_BACKUP_WRITE_MILLI_CU_HOURS', backupWriteCu],
    ['P4_NEON_EGRESS_BYTES_USED', egressUsed],
    ['P4_NEON_EGRESS_LIMIT_BYTES', egressLimit],
    ['P4_NEON_EGRESS_BASELINE_REMAINING', egressBaselineRemaining],
    ['P4_API_AUDIT_READ_EGRESS_BYTES', auditReadEgress],
    ['P4_TURSO_BACKUP_RESTORE_EGRESS_BYTES', restoreEgress],
  ];
  for (const [name, value] of requiredValues) {
    if (value === undefined)
      blockers.push(`${name} is missing, invalid, or outside the safe integer range.`);
  }
  if (retainedGenerations !== undefined && retainedGenerations > MAX_BACKUP_GENERATIONS) {
    blockers.push(
      `P4_TURSO_BACKUP_RETENTION_GENERATIONS exceeds hard limit ${MAX_BACKUP_GENERATIONS}.`
    );
  }
  if (env.P4_NEON_BILLING_MODE !== 'free') {
    blockers.push(
      'Neon billing mode is not verified as free; new paid resources are not approved.'
    );
  }
  if (env.P4_TURSO_OVERAGES_ENABLED !== 'false') {
    blockers.push('Turso overages are not verified disabled; new paid usage is not approved.');
  }
  if (costPolicy.fresh && (!env.P4_NEON_BILLING_MODE || !env.P4_TURSO_OVERAGES_ENABLED)) {
    blockers.push('No-cost billing policy evidence is incomplete.');
  }

  const projectedAuditStorageBytes =
    events !== undefined && bytesPerEvent !== undefined ? events * bytesPerEvent : undefined;
  const projectedStorageBytes = checkedSum([
    baseStorage,
    generationBytes !== undefined && retainedGenerations !== undefined
      ? generationBytes * (retainedGenerations + 1)
      : undefined,
    projectedAuditStorageBytes,
    growthReserve,
  ]);
  const projectedCuMilliHours = checkedSum([
    cuUsed,
    cuBaselineRemaining,
    auditWriteCu,
    backupWriteCu,
  ]);
  const projectedEgressBytes = checkedSum([
    egressUsed,
    egressBaselineRemaining,
    auditReadEgress,
    restoreEgress,
  ]);

  if (
    projectedAuditStorageBytes !== undefined &&
    !Number.isSafeInteger(projectedAuditStorageBytes)
  ) {
    blockers.push('Projected API audit storage exceeds the safe integer range.');
  }
  if (
    generationBytes !== undefined &&
    retainedGenerations !== undefined &&
    !Number.isSafeInteger(generationBytes * (retainedGenerations + 1))
  ) {
    blockers.push('Peak backup rotation storage exceeds the safe integer range.');
  }
  if (projectedStorageBytes === undefined)
    blockers.push('Projected Neon storage cannot be calculated safely.');
  if (projectedCuMilliHours === undefined)
    blockers.push('Projected Neon milli-CU-hours cannot be calculated safely.');
  if (projectedEgressBytes === undefined)
    blockers.push('Projected Neon egress cannot be calculated safely.');

  const fresh = audit.fresh && neon.fresh && backup.fresh && projection.fresh && costPolicy.fresh;
  const complete =
    requiredValues.every(([, value]) => value !== undefined) &&
    retainedGenerations !== undefined &&
    retainedGenerations <= MAX_BACKUP_GENERATIONS &&
    projectedAuditStorageBytes !== undefined &&
    Number.isSafeInteger(projectedAuditStorageBytes) &&
    projectedStorageBytes !== undefined &&
    projectedCuMilliHours !== undefined &&
    projectedEgressBytes !== undefined;
  if (
    !fresh ||
    !complete ||
    env.P4_NEON_BILLING_MODE !== 'free' ||
    env.P4_TURSO_OVERAGES_ENABLED !== 'false'
  ) {
    // Unknown is fail-closed: incomplete or stale inputs never imply spare capacity.
  } else if (
    projectedStorageBytes > (storageLimit as number) ||
    projectedCuMilliHours > (cuLimit as number) ||
    projectedEgressBytes > (egressLimit as number)
  ) {
    blockers.push(
      'Projected storage, CU-hours, or egress exceeds the verified no-cost plan budget.'
    );
  }

  const status =
    !fresh ||
    !complete ||
    env.P4_NEON_BILLING_MODE !== 'free' ||
    env.P4_TURSO_OVERAGES_ENABLED !== 'false'
      ? 'unknown'
      : blockers.length > 0
        ? 'over-budget'
        : 'within-budget';

  return {
    status,
    observation: {
      auditAt: audit.at,
      auditSource: audit.source,
      neonAt: neon.at,
      neonSource: neon.source,
      backupAt: backup.at,
      backupSource: backup.source,
      projectionAt: projection.at,
      projectionSource: projection.source,
      costPolicyAt: costPolicy.at,
      costPolicySource: costPolicy.source,
    },
    retainedBackupGenerations:
      retainedGenerations !== undefined && retainedGenerations <= MAX_BACKUP_GENERATIONS
        ? retainedGenerations + 1
        : null,
    auditEvents90d: events ?? null,
    measuredBytesPerEvent: bytesPerEvent ?? null,
    projectedAuditStorageBytes:
      projectedAuditStorageBytes !== undefined && Number.isSafeInteger(projectedAuditStorageBytes)
        ? projectedAuditStorageBytes
        : null,
    projectedStorageBytes: projectedStorageBytes ?? null,
    storageLimitBytes: storageLimit ?? null,
    projectedCuMilliHours: projectedCuMilliHours ?? null,
    cuMilliHoursLimit: cuLimit ?? null,
    projectedEgressBytes: projectedEgressBytes ?? null,
    egressLimitBytes: egressLimit ?? null,
    blockers,
  };
}
