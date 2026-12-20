import { ARCHIVE_PROTOCOL_LIMITS } from './archiveProtocol.mts';
import { ARCHIVE_UPLOAD_LIMITS } from './archiveUploadCore.mts';

export type MeasuredValue = Readonly<{
  kind: 'observed';
  value: number;
  sampledAtUtc: string;
  source: string;
  sampleWindow: string;
}>;

export type ArchiveBudgetEvidence = Readonly<{
  limits: {
    tursoStorageBytes: MeasuredValue | null;
    tursoMonthlyRowsWritten: MeasuredValue | null;
    supabaseMonthlyEgressBytes: MeasuredValue | null;
    neonStorageBytes: MeasuredValue | null;
    neonMonthlyCuHours: MeasuredValue | null;
    neonMonthlyEgressBytes: MeasuredValue | null;
  };
  current: {
    tursoNonArchiveBytes: MeasuredValue | null;
    tursoRowsWrittenThisMonth: MeasuredValue | null;
    supabaseEgressBytesThisMonth: MeasuredValue | null;
    plannedSupabaseBackupExportEgressBytes: MeasuredValue | null;
    neonNonArchiveBytes: MeasuredValue | null;
    neonArchiveBytesRetained: MeasuredValue | null;
    neonCuHoursThisMonth: MeasuredValue | null;
    plannedNeonIncrementalCuHoursForArchiveAndAudit: MeasuredValue | null;
    neonEgressBytesThisMonth: MeasuredValue | null;
    plannedNeonIncrementalEgressBytesForArchiveAndAudit: MeasuredValue | null;
  };
  archive: {
    tursoArchiveBytesRetained: MeasuredValue | null;
    tursoIncomingEncryptedBytes: MeasuredValue | null;
    tursoIncomingChunkCount: MeasuredValue | null;
    neonIncomingTursoArchiveBytes: MeasuredValue | null;
  };
  audit: {
    eventCount90d: MeasuredValue | null;
    measuredRelationBytesPerEvent: MeasuredValue | null;
  };
  declaredReserves: {
    tursoGrowthBytes: number;
    neonSettlementGrowthBytes: number;
  };
}>;

export type ResourceCheck = Readonly<{
  used: number | null;
  limit: number | null;
  headroom: number | null;
  status: 'pass' | 'fail' | 'blocked';
}>;

export type ArchiveBudgetReport = Readonly<{
  status: 'pass' | 'fail' | 'blocked';
  missingEvidence: readonly string[];
  derived: {
    tursoArchivePeakBytes: number | null;
    tursoBillableRowsWrittenObserved: number | null;
    tursoBillableRowsWrittenPeak: number | null;
    tursoArchiveRowOperationsEstimate: number | null;
    supabaseEgressPeakBytes: number | null;
    neonStoragePeakBytes: number | null;
    neonCuHoursPeak: number | null;
    neonEgressPeakBytes: number | null;
    audit90dBytes: number | null;
  };
  checks: {
    tursoStorage: ResourceCheck;
    tursoMonthlyWrites: ResourceCheck;
    supabaseMonthlyEgress: ResourceCheck;
    neonStorage: ResourceCheck;
    neonMonthlyCu: ResourceCheck;
    neonMonthlyEgress: ResourceCheck;
  };
}>;

const MEASURED_PATHS = [
  'limits.tursoStorageBytes',
  'limits.tursoMonthlyRowsWritten',
  'limits.supabaseMonthlyEgressBytes',
  'limits.neonStorageBytes',
  'limits.neonMonthlyCuHours',
  'limits.neonMonthlyEgressBytes',
  'current.tursoNonArchiveBytes',
  'current.tursoRowsWrittenThisMonth',
  'current.supabaseEgressBytesThisMonth',
  'current.plannedSupabaseBackupExportEgressBytes',
  'current.neonNonArchiveBytes',
  'current.neonArchiveBytesRetained',
  'current.neonCuHoursThisMonth',
  'current.plannedNeonIncrementalCuHoursForArchiveAndAudit',
  'current.neonEgressBytesThisMonth',
  'current.plannedNeonIncrementalEgressBytesForArchiveAndAudit',
  'archive.tursoArchiveBytesRetained',
  'archive.tursoIncomingEncryptedBytes',
  'archive.tursoIncomingChunkCount',
  'archive.neonIncomingTursoArchiveBytes',
  'audit.eventCount90d',
  'audit.measuredRelationBytesPerEvent',
] as const;
export const RESOURCE_BUDGET_EVIDENCE_LIMITS = Object.freeze({
  maxMeasurementAgeMs: 24 * 60 * 60 * 1_000,
  maxSampleWindowMs: 90 * 24 * 60 * 60 * 1_000,
});
const INTEGER_PATHS = new Set<string>([
  'limits.tursoStorageBytes',
  'limits.tursoMonthlyRowsWritten',
  'limits.supabaseMonthlyEgressBytes',
  'limits.neonStorageBytes',
  'limits.neonMonthlyEgressBytes',
  'current.tursoNonArchiveBytes',
  'current.tursoRowsWrittenThisMonth',
  'current.supabaseEgressBytesThisMonth',
  'current.plannedSupabaseBackupExportEgressBytes',
  'current.neonNonArchiveBytes',
  'current.neonArchiveBytesRetained',
  'current.neonEgressBytesThisMonth',
  'current.plannedNeonIncrementalEgressBytesForArchiveAndAudit',
  'archive.tursoArchiveBytesRetained',
  'archive.tursoIncomingEncryptedBytes',
  'archive.tursoIncomingChunkCount',
  'archive.neonIncomingTursoArchiveBytes',
  'audit.eventCount90d',
]);

/**
 * Apply measured resource inputs to explicit peak-capacity formulas. Unknown
 * measurements block the report; estimates must not be supplied as observed
 * values. P4 row mutations are reported separately as a code-derived
 * application-level estimate; no mapping to the provider-billed rows-written
 * metric is assumed.
 */
export function evaluateArchiveBudget(evidence: ArchiveBudgetEvidence): ArchiveBudgetReport {
  const evaluatedAtUtc = new Date().toISOString();
  const missingEvidence: string[] = MEASURED_PATHS.filter((path) => {
    const value = getPath(evidence, path);
    return (
      !isMeasuredValue(value, evaluatedAtUtc) ||
      (INTEGER_PATHS.has(path) && !Number.isSafeInteger(value.value))
    );
  });
  const reservesValid =
    isNonnegativeSafeInteger(evidence.declaredReserves.tursoGrowthBytes) &&
    isNonnegativeSafeInteger(evidence.declaredReserves.neonSettlementGrowthBytes);
  if (!reservesValid) missingEvidence.push('declaredReserves.nonnegative-integer-policy-values');

  const m = (path: (typeof MEASURED_PATHS)[number]): number | null => {
    const value = getPath(evidence, path);
    return isMeasuredValue(value, evaluatedAtUtc) &&
      (!INTEGER_PATHS.has(path) || Number.isSafeInteger(value.value))
      ? value.value
      : null;
  };
  const sum = (...values: Array<number | null>): number | null =>
    values.every((value): value is number => value !== null) ? safeSum(values) : null;
  const product = (left: number | null, right: number | null): number | null => {
    if (left === null || right === null) return null;
    const result = Math.ceil(left * right);
    return Number.isSafeInteger(result) ? result : null;
  };
  const tursoArchivePeakBytes = sum(
    m('current.tursoNonArchiveBytes'),
    m('archive.tursoArchiveBytesRetained'),
    m('archive.tursoIncomingEncryptedBytes'),
    reservesValid ? evidence.declaredReserves.tursoGrowthBytes : null
  );
  const incomingTursoChunkCount = m('archive.tursoIncomingChunkCount');
  const incomingTursoBatchCount =
    incomingTursoChunkCount === null || incomingTursoChunkCount > ARCHIVE_PROTOCOL_LIMITS.maxChunks
      ? null
      : Math.ceil(incomingTursoChunkCount / ARCHIVE_UPLOAD_LIMITS.batchChunks);
  const tursoArchiveRowOperationsEstimate =
    incomingTursoChunkCount === null || incomingTursoBatchCount === null
      ? null
      : sum(
          incomingTursoChunkCount,
          1, // generation insert
          1, // worker-fence update
          incomingTursoBatchCount, // checkpoint updates
          incomingTursoBatchCount + 1, // per-batch and final health updates
          1 // staging-manifest update
        );
  const tursoBillableRowsWrittenObserved = m('current.tursoRowsWrittenThisMonth');
  // Application-level row mutations have no validated conversion to the
  // provider's billable rows-written metric, so the projected billable total
  // remains unknown and the quota check stays blocked.
  const tursoBillableRowsWrittenPeak = null;
  const supabaseEgressPeakBytes = sum(
    m('current.supabaseEgressBytesThisMonth'),
    m('current.plannedSupabaseBackupExportEgressBytes')
  );
  const audit90dBytes = product(m('audit.eventCount90d'), m('audit.measuredRelationBytesPerEvent'));
  const neonStoragePeakBytes = sum(
    m('current.neonNonArchiveBytes'),
    m('current.neonArchiveBytesRetained'),
    m('archive.neonIncomingTursoArchiveBytes'),
    audit90dBytes,
    reservesValid ? evidence.declaredReserves.neonSettlementGrowthBytes : null
  );
  const neonCuHoursPeak = sum(
    m('current.neonCuHoursThisMonth'),
    m('current.plannedNeonIncrementalCuHoursForArchiveAndAudit')
  );
  const neonEgressPeakBytes = sum(
    m('current.neonEgressBytesThisMonth'),
    m('current.plannedNeonIncrementalEgressBytesForArchiveAndAudit')
  );

  const checks = {
    tursoStorage: makeCheck(tursoArchivePeakBytes, m('limits.tursoStorageBytes')),
    tursoMonthlyWrites: makeCheck(
      tursoBillableRowsWrittenPeak,
      m('limits.tursoMonthlyRowsWritten')
    ),
    supabaseMonthlyEgress: makeCheck(
      supabaseEgressPeakBytes,
      m('limits.supabaseMonthlyEgressBytes')
    ),
    neonStorage: makeCheck(neonStoragePeakBytes, m('limits.neonStorageBytes')),
    neonMonthlyCu: makeCheck(neonCuHoursPeak, m('limits.neonMonthlyCuHours')),
    neonMonthlyEgress: makeCheck(neonEgressPeakBytes, m('limits.neonMonthlyEgressBytes')),
  };
  const statuses = Object.values(checks).map((check) => check.status);
  const status = statuses.includes('fail')
    ? 'fail'
    : missingEvidence.length > 0 || statuses.includes('blocked')
      ? 'blocked'
      : 'pass';

  return Object.freeze({
    status,
    missingEvidence: Object.freeze(missingEvidence),
    derived: Object.freeze({
      tursoArchivePeakBytes,
      tursoBillableRowsWrittenObserved,
      tursoBillableRowsWrittenPeak,
      tursoArchiveRowOperationsEstimate,
      supabaseEgressPeakBytes,
      neonStoragePeakBytes,
      neonCuHoursPeak,
      neonEgressPeakBytes,
      audit90dBytes,
    }),
    checks: Object.freeze(checks),
  });
}

function makeCheck(used: number | null, limit: number | null): ResourceCheck {
  if (used === null || limit === null) {
    return Object.freeze({ used, limit, headroom: null, status: 'blocked' });
  }
  const headroom = limit - used;
  return Object.freeze({ used, limit, headroom, status: headroom >= 0 ? 'pass' : 'fail' });
}

function isMeasuredValue(value: unknown, evaluatedAtUtc: string): value is MeasuredValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    typeof record.sampledAtUtc !== 'string' ||
    !isCanonicalIsoTimestamp(record.sampledAtUtc) ||
    !isCanonicalIsoTimestamp(evaluatedAtUtc)
  ) {
    return false;
  }
  const sampledAtMs = Date.parse(record.sampledAtUtc);
  const evaluatedAtMs = Date.parse(evaluatedAtUtc);
  const sampleWindow = parseSampleWindow(record.sampleWindow, record.sampledAtUtc);
  const source = typeof record.source === 'string' ? record.source.trim() : '';
  return (
    Object.keys(record).length === 5 &&
    record.kind === 'observed' &&
    isNonnegativeFinite(record.value) &&
    record.value <= Number.MAX_SAFE_INTEGER &&
    sampledAtMs <= evaluatedAtMs &&
    evaluatedAtMs - sampledAtMs <= RESOURCE_BUDGET_EVIDENCE_LIMITS.maxMeasurementAgeMs &&
    typeof record.source === 'string' &&
    source.length > 0 &&
    source.length <= 256 &&
    !/\b(?:estimate|estimated|forecast|synthetic|mock|fixture|test)\b/i.test(source) &&
    sampleWindow !== null &&
    sampleWindow.startMs <= sampleWindow.endMs &&
    sampleWindow.endMs <= sampledAtMs &&
    sampleWindow.endMs - sampleWindow.startMs <= RESOURCE_BUDGET_EVIDENCE_LIMITS.maxSampleWindowMs
  );
}

function parseSampleWindow(
  value: unknown,
  sampledAtUtc: string
): { startMs: number; endMs: number } | null {
  if (typeof value !== 'string') return null;
  const parts = value.split('/');
  if (
    parts.length !== 2 ||
    !isCanonicalIsoTimestamp(parts[0]!) ||
    !isCanonicalIsoTimestamp(parts[1]!)
  ) {
    return null;
  }
  const startMs = Date.parse(parts[0]!);
  const endMs = Date.parse(parts[1]!);
  if (endMs > Date.parse(sampledAtUtc)) return null;
  return { startMs, endMs };
}

function isNonnegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isNonnegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function safeSum(values: number[]): number | null {
  const total = values.reduce((sum, value) => sum + value, 0);
  return Number.isFinite(total) && total <= Number.MAX_SAFE_INTEGER ? total : null;
}

function isCanonicalIsoTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
}

function getPath(value: unknown, path: string): unknown {
  let cursor: unknown = value;
  for (const segment of path.split('.')) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}
