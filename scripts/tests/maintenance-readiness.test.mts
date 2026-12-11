import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  buildMaintenancePlanReport,
  renderMaintenancePlan,
} from '../maintenance/maintenance-plan.mjs';
import { assessSlotContinuity, buildWatchdogReport } from '../maintenance/watchdog.mjs';

function readWorkflowJob(workflow: string, name: string): string {
  const jobsHeading = workflow.indexOf('\njobs:\n');
  assert.notEqual(jobsHeading, -1, 'workflow should define jobs');
  const jobs = workflow.slice(jobsHeading + '\njobs:\n'.length);
  const heading = new RegExp(`^  ${name}:\\n`, 'm');
  const match = heading.exec(jobs);
  assert.ok(match, `workflow should define the ${name} job`);
  const bodyStart = match.index + match[0].length;
  const body = jobs.slice(bodyStart);
  const nextJob = /^  [a-zA-Z0-9_-]+:\s*$/m.exec(body);
  return nextJob ? body.slice(0, nextJob.index) : body;
}

test('maintenance plan cannot report ready without live source and restore evidence', () => {
  const report = buildMaintenancePlanReport({}, new Date('2026-12-06T00:00:00.000Z'));
  assert.equal(report.status, 'blocked');
  assert.match(report.blockers.join('\n'), /report-only/i);
  assert.match(report.blockers.join('\n'), /SUPABASE_NEW_DATABASE_URL/);
  assert.match(report.blockers.join('\n'), /NEON_API_AUDIT_DATABASE_URL/);
  assert.match(report.sourceCounts, /unknown/);
  assert.match(report.targetCounts, /unknown/);
  assert.match(report.hashes, /not measured/);
  assert.equal(report.backupScopes.length, 4);
  assert.equal(report.storageTargets.length, 5);
  assert.match(
    report.storageTargets.find((target) => target.kind === 'minimal-per-request-audit-events')
      ?.retentionBasis ?? '',
    /proposed only/i
  );
  assert.match(report.blockers.join('\n'), /legacy raw api_key_usage schema has no confirmed TTL/i);
  assert.equal(report.apiAuditCapacity.status, 'unknown');
  assert.equal(report.retentionReference.length, 17);
  assert.ok(report.retentionReference.every((entry) => entry.liveMapping === 'unverified'));
  assert.ok(
    report.retentionReference
      .filter((entry) => entry.retentionDays !== null)
      .every((entry) => entry.pendingDeleteCount.startsWith('unknown:'))
  );
  assert.ok(
    report.retentionReference
      .filter((entry) => entry.retentionDays === null)
      .every((entry) => entry.pendingDeleteCount.startsWith('not applicable:'))
  );
  const markdown = renderMaintenancePlan(report, 'markdown');
  assert.match(markdown, /Planned backup objects/);
  assert.match(markdown, /Neon API audit capacity/);
  assert.match(markdown, /Evidence sources/);
  assert.match(markdown, /Retention reference \(not a live table inventory\)/);
  assert.match(markdown, />=10000 \(truncated\)/);
});

test('maintenance plan stays blocked even when every credential name is present', () => {
  const env = Object.fromEntries(
    [
      'SUPABASE_NEW_DATABASE_URL',
      'NEON_DATABASE_URL',
      'NEON_API_AUDIT_DATABASE_URL',
      'NEON_TURSO_ARCHIVE_DATABASE_URL',
      'TURSO_OPS_DATABASE_URL',
      'TURSO_OPS_AUTH_TOKEN',
      'TURSO_BACKUP_WRITE_AUTH_TOKEN',
      'BACKUP_ENCRYPTION_KEY_B64',
    ].map((name) => [name, 'present-but-not-verified'])
  ) as NodeJS.ProcessEnv;
  const report = buildMaintenancePlanReport(env);
  assert.equal(report.status, 'blocked');
  assert.match(report.blockers.join('\n'), /source and restored-target row counts are unknown/i);
  assert.match(report.blockers.join('\n'), /SHA-256 are unknown/i);
});

test('maintenance plan reads boolean presence flags without receiving credential values', () => {
  const names = [
    'SUPABASE_NEW_DATABASE_URL',
    'NEON_DATABASE_URL',
    'NEON_API_AUDIT_DATABASE_URL',
    'NEON_TURSO_ARCHIVE_DATABASE_URL',
    'TURSO_OPS_DATABASE_URL',
    'TURSO_OPS_AUTH_TOKEN',
    'TURSO_BACKUP_WRITE_AUTH_TOKEN',
    'BACKUP_ENCRYPTION_KEY_B64',
  ];
  const env = Object.fromEntries(
    names.map((name) => [`MAINTENANCE_HAS_${name}`, 'true'])
  ) as NodeJS.ProcessEnv;
  const report = buildMaintenancePlanReport(env);
  assert.equal(
    report.blockers.some((blocker) =>
      blocker.startsWith('Missing required secrets or configuration:')
    ),
    false
  );
  assert.equal(report.status, 'blocked');
});

test('maintenance plan reports only names of configurations that are absent', () => {
  const report = buildMaintenancePlanReport({
    MAINTENANCE_HAS_SUPABASE_NEW_DATABASE_URL: 'true',
    MAINTENANCE_HAS_NEON_DATABASE_URL: 'false',
    MAINTENANCE_HAS_TURSO_OPS_DATABASE_URL: 'true',
    MAINTENANCE_HAS_TURSO_OPS_AUTH_TOKEN: 'true',
    MAINTENANCE_HAS_NEON_API_AUDIT_DATABASE_URL: 'true',
    MAINTENANCE_HAS_NEON_TURSO_ARCHIVE_DATABASE_URL: 'true',
    MAINTENANCE_HAS_TURSO_BACKUP_WRITE_AUTH_TOKEN: 'true',
    MAINTENANCE_HAS_BACKUP_ENCRYPTION_KEY_B64: 'true',
  });
  const missing = report.blockers.find((blocker) =>
    blocker.startsWith('Missing required secrets or configuration:')
  );
  assert.equal(missing, 'Missing required secrets or configuration: NEON_DATABASE_URL.');
});

test('maintenance workflow passes only credential-presence flags and sourced no-cost capacity snapshots', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/maintenance.yml', import.meta.url),
    'utf8'
  );

  assert.match(
    workflow,
    /MAINTENANCE_HAS_NEON_DATABASE_URL:[^\n]*secrets\.NEON_SETTLEMENT_DATABASE_URL != ''/
  );
  assert.match(
    workflow,
    /MAINTENANCE_HAS_NEON_API_AUDIT_DATABASE_URL:[^\n]*secrets\.NEON_API_AUDIT_DATABASE_URL != ''/
  );
  assert.match(workflow, /P4_AUDIT_EVIDENCE_SOURCE:[^\n]*vars\.P4_AUDIT_EVIDENCE_SOURCE/);
  assert.match(
    workflow,
    /P4_NEON_CU_MILLI_HOURS_BASELINE_REMAINING:[^\n]*vars\.P4_NEON_CU_MILLI_HOURS_BASELINE_REMAINING/
  );
  assert.match(workflow, /P4_TURSO_OVERAGES_ENABLED:[^\n]*vars\.P4_TURSO_OVERAGES_ENABLED/);
  assert.doesNotMatch(workflow, /R2_/);
});

test('P4 report workflows serialize runs, use read-only defaults, and bound every job', () => {
  const maintenance = readFileSync(
    new URL('../../.github/workflows/maintenance.yml', import.meta.url),
    'utf8'
  );
  const watchdog = readFileSync(
    new URL('../../.github/workflows/watchdog.yml', import.meta.url),
    'utf8'
  );

  for (const workflow of [maintenance, watchdog]) {
    assert.match(workflow, /^permissions:\n  contents: read$/m);
    assert.match(workflow, /^concurrency:\n  group: [^\n]+\n  cancel-in-progress: false$/m);
  }

  assert.match(readWorkflowJob(maintenance, 'readiness-report'), /^    timeout-minutes: 10$/m);
  assert.match(readWorkflowJob(watchdog, 'report'), /^    timeout-minutes: 10$/m);

  const issueJob = readWorkflowJob(watchdog, 'issue');
  assert.match(issueJob, /^    timeout-minutes: 5$/m);
  assert.match(issueJob, /^    permissions:\n      issues: write$/m);
});

test('watchdog CLI requires report-only mode and emits a bounded local report', () => {
  const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
  const watchdogPath = fileURLToPath(new URL('../maintenance/watchdog.mts', import.meta.url));
  const environment = { PATH: process.env.PATH ?? '', TZ: 'UTC' };
  const cliArgs = ['--import', 'tsx', watchdogPath];

  const withoutReportMode = spawnSync(process.execPath, cliArgs, {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env: environment,
    timeout: 10_000,
  });
  assert.equal(withoutReportMode.status, 1, withoutReportMode.stderr);
  assert.match(withoutReportMode.stderr, /Pass --report-only/);
  assert.equal(withoutReportMode.stdout, '');

  const reportOnly = spawnSync(process.execPath, [...cliArgs, '--report-only'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env: environment,
    timeout: 10_000,
  });
  assert.equal(reportOnly.status, 2, reportOnly.stderr);
  const report = JSON.parse(reportOnly.stdout) as Awaited<ReturnType<typeof buildWatchdogReport>>;
  assert.equal(report.status, 'blocked');
  assert.equal(report.slotContinuity.status, 'unknown');
  assert.ok(
    report.resourceBounds.some((bound) =>
      /No full-table counts, pagination scans, writes/i.test(bound)
    )
  );
});

test('slot watchdog reports a complete aligned window as healthy', () => {
  const intervalMs = 30 * 60 * 1000;
  const nowMs = intervalMs * 2_000;
  const lastDueSlot = Math.floor(nowMs / intervalMs) * intervalMs - intervalMs;
  const firstExpectedSlot = lastDueSlot - 48 * 60 * 60 * 1000;
  const slots: number[] = [];
  for (let slot = lastDueSlot; slot >= firstExpectedSlot; slot -= intervalMs) slots.push(slot);

  const report = assessSlotContinuity(slots, nowMs, intervalMs);
  assert.equal(report.status, 'healthy');
  assert.equal(report.missingSlots?.length, 0);
  assert.equal(report.expectedSlots, 97);
});

test('slot watchdog reports a missing slot as degraded and caps its sample', () => {
  const intervalMs = 30 * 60 * 1000;
  const nowMs = intervalMs * 2_000;
  const lastDueSlot = Math.floor(nowMs / intervalMs) * intervalMs - intervalMs;
  const firstExpectedSlot = lastDueSlot - 48 * 60 * 60 * 1000;
  const slots: number[] = [];
  for (let slot = lastDueSlot; slot >= firstExpectedSlot; slot -= intervalMs) {
    if (slot !== lastDueSlot - intervalMs * 5) slots.push(slot);
  }

  const report = assessSlotContinuity(slots, nowMs, intervalMs);
  assert.equal(report.status, 'degraded');
  assert.deepEqual(report.missingSlots, [lastDueSlot - intervalMs * 5]);
  assert.equal(
    assessSlotContinuity(
      Array.from({ length: 1001 }, (_, index) => index),
      nowMs,
      60_000
    ).status,
    'unknown'
  );
});

test('watchdog returns unknown quota and slot state when fresh snapshots and slot credentials are absent', async () => {
  const report = await buildWatchdogReport({}, new Date('2026-12-06T00:00:00.000Z'));
  assert.equal(report.status, 'blocked');
  assert.equal(report.slotContinuity.status, 'unknown');
  assert.ok(
    report.quotas.some((metric) => metric.provider === 'Supabase' && metric.status === 'unknown')
  );
  assert.ok(
    report.quotas.some((metric) => metric.provider === 'Turso' && metric.status === 'unknown')
  );
  assert.ok(report.quotas.every((metric) => metric.status !== 'observed'));
});

test('watchdog accepts fresh manually supplied snapshots without provider API credentials', async () => {
  const now = new Date('2026-12-06T00:00:00.000Z');
  const report = await buildWatchdogReport(
    {
      TURSO_ROWS_READ: '12',
      TURSO_ROWS_READ_LIMIT: '100',
      TURSO_ROWS_READ_OBSERVED_AT: now.toISOString(),
      SUPABASE_EGRESS_BYTES: '200',
      SUPABASE_EGRESS_BYTES_LIMIT: '1000',
      SUPABASE_EGRESS_BYTES_OBSERVED_AT: now.toISOString(),
      NEON_COMPUTE_UNIT_SECONDS: '15',
      NEON_COMPUTE_UNIT_SECONDS_LIMIT: '60',
      NEON_COMPUTE_UNIT_SECONDS_OBSERVED_AT: now.toISOString(),
      CLOUDFLARE_WORKER_REQUESTS: '20',
      CLOUDFLARE_WORKER_REQUESTS_LIMIT: '1000',
      CLOUDFLARE_WORKER_REQUESTS_OBSERVED_AT: now.toISOString(),
      CLOUDFLARE_DO_REQUESTS: '30',
      CLOUDFLARE_DO_REQUESTS_OBSERVED_AT: now.toISOString(),
    },
    now
  );
  const metric = report.quotas.find(
    (entry) => entry.provider === 'Turso' && entry.metric === 'rows read this billing period'
  );

  assert.deepEqual(
    {
      status: metric?.status,
      value: metric?.value,
      quota: metric?.quota,
      percent: metric?.percent,
    },
    { status: 'observed', value: 12, quota: 100, percent: 12 }
  );
  for (const provider of ['Supabase', 'Neon', 'Cloudflare Workers']) {
    assert.equal(
      report.quotas.find((entry) => entry.provider === provider)?.status,
      'observed',
      `${provider} snapshot should not need an API credential in the report job`
    );
  }
  assert.equal(
    report.quotas.find(
      (entry) =>
        entry.provider === 'Cloudflare Durable Objects' && entry.metric === 'requests this UTC day'
    )?.status,
    'unknown',
    'a snapshot with a missing quota denominator must remain unknown'
  );
  assert.equal(report.status, 'blocked');
});
