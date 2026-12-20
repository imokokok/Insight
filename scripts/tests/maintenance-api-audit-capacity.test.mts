import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildApiAuditCapacityReport } from '../maintenance/api-audit-capacity.mjs';

const now = new Date('2026-12-09T00:00:00.000Z');

function measuredCapacityEnv(): NodeJS.ProcessEnv {
  return {
    P4_AUDIT_OBSERVED_AT: now.toISOString(),
    P4_AUDIT_EVIDENCE_SOURCE: 'synthetic API aggregate and isolated row-size fixture',
    P4_NEON_USAGE_OBSERVED_AT: now.toISOString(),
    P4_NEON_USAGE_EVIDENCE_SOURCE: 'synthetic provider usage fixture',
    P4_BACKUP_ARTIFACT_OBSERVED_AT: now.toISOString(),
    P4_BACKUP_EVIDENCE_SOURCE: 'synthetic compressed encrypted artifact fixture',
    P4_PROJECTION_OBSERVED_AT: now.toISOString(),
    P4_PROJECTION_EVIDENCE_SOURCE: 'synthetic bounded workload fixture',
    P4_COST_POLICY_OBSERVED_AT: now.toISOString(),
    P4_COST_POLICY_EVIDENCE_SOURCE: 'synthetic current-plan fixture',
    P4_API_AUDIT_EVENTS_90D: '100',
    P4_API_AUDIT_BYTES_PER_EVENT: '2',
    P4_NEON_BASE_STORAGE_BYTES: '100',
    P4_NEON_STORAGE_LIMIT_BYTES: '1000',
    P4_TURSO_BACKUP_GENERATION_BYTES: '10',
    P4_TURSO_BACKUP_RETENTION_GENERATIONS: '4',
    P4_NEON_GROWTH_RESERVE_BYTES: '10',
    P4_NEON_CU_MILLI_HOURS_USED: '10125',
    P4_NEON_CU_MILLI_HOURS_LIMIT: '100000',
    P4_NEON_CU_MILLI_HOURS_BASELINE_REMAINING: '20250',
    P4_API_AUDIT_WRITE_MILLI_CU_HOURS: '5125',
    P4_TURSO_BACKUP_WRITE_MILLI_CU_HOURS: '5500',
    P4_NEON_EGRESS_BYTES_USED: '10',
    P4_NEON_EGRESS_LIMIT_BYTES: '100',
    P4_NEON_EGRESS_BASELINE_REMAINING: '20',
    P4_API_AUDIT_READ_EGRESS_BYTES: '5',
    P4_TURSO_BACKUP_RESTORE_EGRESS_BYTES: '5',
    P4_NEON_BILLING_MODE: 'free',
    P4_TURSO_OVERAGES_ENABLED: 'false',
  };
}

test('capacity calculation includes audit events, growth reserve, and old plus new backup generations', () => {
  const report = buildApiAuditCapacityReport(measuredCapacityEnv(), now);
  assert.equal(report.status, 'within-budget');
  assert.equal(report.auditEvents90d, 100);
  assert.equal(report.projectedAuditStorageBytes, 200);
  assert.equal(report.retainedBackupGenerations, 5);
  assert.equal(report.projectedStorageBytes, 360);
  assert.equal(report.projectedCuMilliHours, 41000);
  assert.equal(report.cuMilliHoursLimit, 100000);
  assert.equal(report.projectedEgressBytes, 40);
});

test('missing or stale evidence remains unknown and never implies spare capacity', () => {
  const missing = buildApiAuditCapacityReport({}, now);
  assert.equal(missing.status, 'unknown');
  assert.equal(missing.projectedStorageBytes, null);

  const staleEnv = measuredCapacityEnv();
  staleEnv.P4_NEON_USAGE_OBSERVED_AT = '2026-12-07T00:00:00.000Z';
  const stale = buildApiAuditCapacityReport(staleEnv, now);
  assert.equal(stale.status, 'unknown');
  assert.match(stale.blockers.join(' '), /Neon storage, compute, and egress observation is stale/i);
});

test('fractional CU-hour inputs retain milli-hour precision at the plan boundary', () => {
  const env = measuredCapacityEnv();
  // 25.025 + 74.700 + 0.200 + 0.076 CU-hours = 100.001 CU-hours.
  env.P4_NEON_CU_MILLI_HOURS_USED = '25025';
  env.P4_NEON_CU_MILLI_HOURS_BASELINE_REMAINING = '74700';
  env.P4_API_AUDIT_WRITE_MILLI_CU_HOURS = '200';
  env.P4_TURSO_BACKUP_WRITE_MILLI_CU_HOURS = '76';
  const report = buildApiAuditCapacityReport(env, now);
  assert.equal(report.projectedCuMilliHours, 100001);
  assert.equal(report.cuMilliHoursLimit, 100000);
  assert.equal(report.status, 'over-budget');
});

test('capacity blocks on peak rotation overrun and any unapproved paid-usage path', () => {
  const overStorageEnv = measuredCapacityEnv();
  overStorageEnv.P4_NEON_STORAGE_LIMIT_BYTES = '300';
  const overStorage = buildApiAuditCapacityReport(overStorageEnv, now);
  assert.equal(overStorage.status, 'over-budget');
  assert.ok(
    overStorage.blockers.some((blocker) =>
      /exceeds the verified no-cost plan budget/i.test(blocker)
    )
  );

  const paidPathEnv = measuredCapacityEnv();
  paidPathEnv.P4_TURSO_OVERAGES_ENABLED = 'true';
  const paidPath = buildApiAuditCapacityReport(paidPathEnv, now);
  assert.equal(paidPath.status, 'unknown');
  assert.match(paidPath.blockers.join(' '), /Turso overages are not verified disabled/i);
});
