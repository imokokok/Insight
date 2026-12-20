import assert from 'node:assert/strict';
import test from 'node:test';

import {
  evaluateArchiveBudget,
  type ArchiveBudgetEvidence,
  type MeasuredValue,
} from '../../p4-archive/resourceBudget.mts';

const SAMPLED_AT = new Date().toISOString();
const WINDOW_START = new Date(Date.parse(SAMPLED_AT) - 24 * 60 * 60 * 1_000).toISOString();

function measured(value: number, source: string): MeasuredValue {
  return {
    kind: 'observed',
    value,
    sampledAtUtc: SAMPLED_AT,
    source,
    sampleWindow: WINDOW_START + '/' + SAMPLED_AT,
  };
}

function completeEvidence(): ArchiveBudgetEvidence {
  return {
    limits: {
      tursoStorageBytes: measured(5_000_000_000, 'Turso plan limit'),
      tursoMonthlyRowsWritten: measured(10_000_000, 'Turso plan limit'),
      supabaseMonthlyEgressBytes: measured(5_000_000_000, 'Supabase plan limit'),
      neonStorageBytes: measured(1_073_741_824, 'Neon project limit'),
      neonMonthlyCuHours: measured(100, 'Neon plan limit'),
      neonMonthlyEgressBytes: measured(5_000_000_000, 'Neon plan limit'),
    },
    current: {
      tursoNonArchiveBytes: measured(100_000_000, 'Turso non-archive relation bytes'),
      tursoRowsWrittenThisMonth: measured(1_000_000, 'Turso rows-written metric'),
      supabaseEgressBytesThisMonth: measured(2_000_000_000, 'Supabase egress usage'),
      plannedSupabaseBackupExportEgressBytes: measured(1_000_000_000, 'staging export measurement'),
      neonNonArchiveBytes: measured(300_000_000, 'Neon non-archive database bytes'),
      neonArchiveBytesRetained: measured(40_000_000, 'Neon archive table bytes'),
      neonCuHoursThisMonth: measured(50, 'Neon CU usage metric'),
      plannedNeonIncrementalCuHoursForArchiveAndAudit: measured(
        20,
        'bounded staging batch usage delta'
      ),
      neonEgressBytesThisMonth: measured(3_000_000_000, 'Neon egress usage metric'),
      plannedNeonIncrementalEgressBytesForArchiveAndAudit: measured(
        1_000_000_000,
        'readback and audit-read measurement'
      ),
    },
    archive: {
      tursoArchiveBytesRetained: measured(200_000_000, 'Turso archive tables'),
      tursoIncomingEncryptedBytes: measured(50_000_000, 'local encrypted artifact'),
      tursoIncomingChunkCount: measured(2_560, 'local encrypted manifest'),
      neonIncomingTursoArchiveBytes: measured(50_000_000, 'local encrypted artifact'),
    },
    audit: {
      eventCount90d: measured(1_000_000, 'api_key_usage request count query'),
      measuredRelationBytesPerEvent: measured(400, 'pg_total_relation_size / row count'),
    },
    declaredReserves: {
      tursoGrowthBytes: 1_000_000_000,
      neonSettlementGrowthBytes: 100_000_000,
    },
  };
}

test('estimates archive row operations without treating them as billable rows_written', () => {
  const report = evaluateArchiveBudget(completeEvidence());
  assert.equal(report.status, 'blocked');
  assert.equal(report.derived.tursoArchivePeakBytes, 1_350_000_000);
  assert.equal(report.derived.tursoBillableRowsWrittenObserved, 1_000_000);
  assert.equal(report.derived.tursoBillableRowsWrittenPeak, null);
  assert.equal(report.derived.tursoArchiveRowOperationsEstimate, 2_884);
  assert.equal(report.checks.tursoMonthlyWrites.status, 'blocked');
  assert.equal(report.derived.supabaseEgressPeakBytes, 3_000_000_000);
  assert.equal(report.derived.audit90dBytes, 400_000_000);
  assert.equal(report.derived.neonStoragePeakBytes, 890_000_000);
  assert.equal(report.derived.neonCuHoursPeak, 70);
  assert.equal(report.derived.neonEgressPeakBytes, 4_000_000_000);
  assert.equal(report.checks.neonStorage.headroom, 183_741_824);
});

test('missing actual request and row-size evidence blocks an otherwise plausible capacity report', () => {
  const evidence = completeEvidence();
  const report = evaluateArchiveBudget({
    ...evidence,
    audit: { ...evidence.audit, eventCount90d: null },
  });
  assert.equal(report.status, 'blocked');
  assert.equal(report.derived.neonStoragePeakBytes, null);
  assert.equal(report.checks.neonStorage.status, 'blocked');
  assert.ok(report.missingEvidence.includes('audit.eventCount90d'));
});

test('reports a measured monthly compute overage as fail', () => {
  const evidence = completeEvidence();
  const report = evaluateArchiveBudget({
    ...evidence,
    current: {
      ...evidence.current,
      neonCuHoursThisMonth: measured(90, 'Neon CU usage metric'),
    },
  });
  assert.equal(report.status, 'fail');
  assert.equal(report.checks.neonMonthlyCu.used, 110);
  assert.equal(report.checks.neonMonthlyCu.headroom, -10);
});

test('rejects estimates or measurements without source and time window provenance', () => {
  const evidence = completeEvidence();
  const report = evaluateArchiveBudget({
    ...evidence,
    current: {
      ...evidence.current,
      neonEgressBytesThisMonth: {
        value: 1,
        sampledAtUtc: SAMPLED_AT,
        source: '',
        sampleWindow: '',
      } as MeasuredValue,
    },
  });
  assert.equal(report.status, 'blocked');
  assert.ok(report.missingEvidence.includes('current.neonEgressBytesThisMonth'));
});

test('stale observations cannot produce a passing capacity report', () => {
  const evidence = completeEvidence();
  const staleSampledAt = new Date(Date.now() - 48 * 60 * 60 * 1_000).toISOString();
  const staleWindowStart = new Date(
    Date.parse(staleSampledAt) - 24 * 60 * 60 * 1_000
  ).toISOString();
  const report = evaluateArchiveBudget({
    ...evidence,
    current: {
      ...evidence.current,
      neonEgressBytesThisMonth: {
        ...measured(1_000_000, 'Neon egress usage metric'),
        sampledAtUtc: staleSampledAt,
        sampleWindow: staleWindowStart + '/' + staleSampledAt,
      },
    },
  });
  assert.equal(report.status, 'blocked');
  assert.ok(report.missingEvidence.includes('current.neonEgressBytesThisMonth'));
});

test('future or malformed sample windows block the capacity report', () => {
  const evidence = completeEvidence();
  const future = new Date(Date.now() + 60_000).toISOString();
  const report = evaluateArchiveBudget({
    ...evidence,
    archive: {
      ...evidence.archive,
      tursoArchiveBytesRetained: {
        ...measured(1, 'Turso archive tables'),
        sampleWindow: WINDOW_START + '/' + future,
      },
    },
  });
  assert.equal(report.status, 'blocked');
  assert.ok(report.missingEvidence.includes('archive.tursoArchiveBytesRetained'));
});

test('sample windows longer than 90 days cannot pass', () => {
  const evidence = completeEvidence();
  const tooOld = new Date(Date.parse(SAMPLED_AT) - 91 * 24 * 60 * 60 * 1_000).toISOString();
  const report = evaluateArchiveBudget({
    ...evidence,
    audit: {
      ...evidence.audit,
      eventCount90d: {
        ...measured(1_000_000, 'api_key_usage request count query'),
        sampleWindow: tooOld + '/' + SAMPLED_AT,
      },
    },
  });
  assert.equal(report.status, 'blocked');
  assert.ok(report.missingEvidence.includes('audit.eventCount90d'));
});

test('estimated, forecast, and synthetic source labels cannot be marked as observed evidence', () => {
  const evidence = completeEvidence();
  const report = evaluateArchiveBudget({
    ...evidence,
    audit: {
      ...evidence.audit,
      measuredRelationBytesPerEvent: measured(400, 'estimated relation size'),
    },
  });
  assert.equal(report.status, 'blocked');
  assert.ok(report.missingEvidence.includes('audit.measuredRelationBytesPerEvent'));
});
