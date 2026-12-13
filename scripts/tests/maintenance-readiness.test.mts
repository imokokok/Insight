import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildMaintenancePlanReport,
  renderMaintenancePlan,
} from '../maintenance/maintenance-plan.mjs';
import { assessSlotContinuity, buildWatchdogReport } from '../maintenance/watchdog.mjs';
import {
  BACKFILL_LIMITS as PG_BACKFILL_LIMITS,
  BACKFILL_TABLE_SPECS as PG_BACKFILL_TABLE_SPECS,
  assertBackfillCanRead as assertPgBackfillCanRead,
  assertCursorPageAdvances as assertPgCursorPageAdvances,
  buildPgPageSql,
  createBackfillBudget as createPgBackfillBudget,
  mapPgBackfillRow,
  parsePgBackfillArgs,
  parsePgPageOutput,
  recordBackfillPage as recordPgBackfillPage,
} from '../turso/backfill-from-supabase-pg.ts';
import {
  BACKFILL_LIMITS as REST_BACKFILL_LIMITS,
  BACKFILL_TABLE_SPECS as REST_BACKFILL_TABLE_SPECS,
  assertBackfillCanRead as assertRestBackfillCanRead,
  assertCursorPageAdvances as assertRestCursorPageAdvances,
  buildSupabasePageUrl,
  createBackfillBudget as createRestBackfillBudget,
  fetchSupabasePage,
  mapSupabaseBackfillRow,
  parseBackfillArgs,
  recordBackfillPage as recordRestBackfillPage,
} from '../turso/backfill-from-supabase.ts';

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
  assert.equal(report.retentionReference.length, 18);
  assert.equal(
    report.retentionReference.find((entry) => entry.table === 'public.coverage_slo_samples')
      ?.retentionDays,
    90
  );
  assert.equal(
    report.retentionReference.find((entry) => entry.table === 'public.coverage_slo_samples_30m')
      ?.retentionDays,
    90
  );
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

test('coverage workflow documents scheduled_for as the slot input', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/coverage-slo.yml', import.meta.url),
    'utf8'
  );
  assert.match(
    workflow,
    /scheduled_for:\n\s+description: '[^']*calculate the coverage sample slot'/
  );
  assert.doesNotMatch(workflow, /scheduled_for:[\s\S]{0,100}audit only/i);
});

test('coverage backfills accept only 120-720 hours and cap page sizes', () => {
  assert.equal(parseBackfillArgs(['--lookback-hours=120', '--page-size=1']).lookbackHours, 120);
  assert.equal(parseBackfillArgs(['--lookback-hours=720', '--page-size=500']).pageSize, 500);
  assert.throws(() => parseBackfillArgs(['--lookback-hours=119']), /120 to 720/);
  assert.throws(() => parseBackfillArgs(['--lookback-hours=721']), /120 to 720/);
  assert.throws(() => parseBackfillArgs(['--page-size=501']), /1 to 500/);

  assert.equal(parsePgBackfillArgs(['--lookback-hours=120', '--page-size=1']).lookbackHours, 120);
  assert.equal(parsePgBackfillArgs(['--lookback-hours=720', '--page-size=500']).pageSize, 500);
  assert.throws(() => parsePgBackfillArgs(['--lookback-hours=119']), /120 to 720/);
  assert.throws(() => parsePgBackfillArgs(['--lookback-hours=721']), /120 to 720/);
  assert.throws(() => parsePgBackfillArgs(['--page-size=501']), /1 to 500/);
});

test('append-only history backfills preserve source IDs for retry-safe writes', () => {
  const restFeedHealth = REST_BACKFILL_TABLE_SPECS.find(
    (spec) => spec.table === 'feed_health_snapshots'
  );
  const restReputation = REST_BACKFILL_TABLE_SPECS.find(
    (spec) => spec.table === 'reputation_history'
  );
  const pgFeedHealth = PG_BACKFILL_TABLE_SPECS.find(
    (spec) => spec.table === 'feed_health_snapshots'
  );

  assert.ok(restFeedHealth);
  assert.ok(restReputation);
  assert.ok(pgFeedHealth);
  for (const spec of [restFeedHealth, restReputation, pgFeedHealth]) {
    assert.equal(spec.sourceIdColumn, 'id');
    assert.deepEqual(spec.conflictKeys, ['source_id']);
  }

  assert.deepEqual(
    mapSupabaseBackfillRow({ id: 'supabase-row-1', symbol: 'ETH' }, restFeedHealth),
    { symbol: 'ETH', source_id: 'supabase-row-1' }
  );
  assert.deepEqual(
    mapSupabaseBackfillRow({ id: 'supabase-row-2', provider: 'oracle-a' }, restReputation),
    { provider: 'oracle-a', source_id: 'supabase-row-2' }
  );
  assert.deepEqual(mapPgBackfillRow({ id: 123, symbol: 'ETH' }, pgFeedHealth), {
    symbol: 'ETH',
    source_id: '123',
  });
  assert.throws(() => mapSupabaseBackfillRow({ id: null }, restFeedHealth), {
    message: 'BACKFILL_SOURCE_IDENTITY_INVALID',
  });
  assert.throws(() => mapPgBackfillRow({ id: Number.MAX_SAFE_INTEGER + 1 }, pgFeedHealth), {
    message: 'BACKFILL_SOURCE_IDENTITY_INVALID',
  });
});

test('REST and Postgres coverage pages use bounded composite keyset queries', () => {
  const restSpec = REST_BACKFILL_TABLE_SPECS.find(
    (spec) => spec.table === 'coverage_slo_samples_30m'
  );
  const pgSpec = PG_BACKFILL_TABLE_SPECS.find((spec) => spec.table === 'coverage_slo_samples_30m');
  assert.ok(restSpec);
  assert.ok(pgSpec);
  const cutoff = new Date('2026-12-01T00:00:00.000Z');
  const cursor = ['ETH:1.policy*', 1_794_301_200] as const;

  const url = buildSupabasePageUrl('https://example.invalid', restSpec, 500, cutoff, cursor);
  assert.equal(url.searchParams.get('limit'), '500');
  assert.equal(url.searchParams.get('order'), 'target_id.asc,slot.asc');
  assert.match(url.searchParams.get('slot') ?? '', /^gte\./);
  assert.equal(
    url.searchParams.get('or'),
    '(target_id.gt."ETH:1.policy*",and(target_id.eq."ETH:1.policy*",slot.gt.1794301200))'
  );
  assert.ok(url.search.includes('%22'), 'reserved cursor values are quoted in the URL');
  assert.match(url.searchParams.get('or') ?? '', /slot\.gt\.1794301200/);
  assert.equal(url.searchParams.has('offset'), false);

  const quoteBackslashCursor = ['ETH:"1:\\policy', 1_794_301_200] as const;
  const quoteBackslashUrl = buildSupabasePageUrl(
    'https://example.invalid',
    restSpec,
    500,
    cutoff,
    quoteBackslashCursor
  );
  const escapedPostgrestValue = '"ETH:\\"1:\\\\policy"';
  assert.equal(
    quoteBackslashUrl.searchParams.get('or'),
    '(target_id.gt.' +
      escapedPostgrestValue +
      ',and(target_id.eq.' +
      escapedPostgrestValue +
      ',slot.gt.1794301200))'
  );
  assert.ok(quoteBackslashUrl.search.includes('%5C'), 'backslashes are encoded in the URL');

  const sql = buildPgPageSql(pgSpec, cutoff, cursor, 500);
  assert.match(sql, /WHERE[\s\S]*"slot" >=/);
  assert.match(sql, /ORDER BY t\."target_id" ASC, t\."slot" ASC/);
  assert.match(sql, /"target_id" = 'ETH:1\.policy\*' AND t\."slot" > 1794301200/);
  assert.match(sql, /LIMIT 500/);
  assert.doesNotMatch(sql, /OFFSET/i);

  const dailyPgSpec = PG_BACKFILL_TABLE_SPECS.find((spec) => spec.table === 'daily_reports');
  assert.ok(dailyPgSpec);
  const middayCutoff = new Date('2026-12-01T12:00:00.000Z');
  assert.match(
    buildPgPageSql(dailyPgSpec, middayCutoff, null, 10),
    /"report_date" >= '2026-12-02'/
  );
});

test('backfill page parsers and budgets fail closed at byte and row bounds', async () => {
  const restSpec = REST_BACKFILL_TABLE_SPECS.find(
    (spec) => spec.table === 'coverage_slo_samples_30m'
  );
  assert.ok(restSpec);
  await assert.rejects(
    fetchSupabasePage(
      'https://example.invalid',
      'offline-test-key',
      restSpec,
      new Date('2026-12-01T00:00:00.000Z'),
      null,
      1,
      4,
      async () => new Response('12345', { headers: { 'content-length': '5' } })
    ),
    /BACKFILL_PAGE_BYTES_EXCEEDED/
  );

  const oversizedInnerPayload = JSON.stringify([
    { payload: JSON.stringify([{ data: 'x'.repeat(2_097_153) }]) },
  ]);
  assert.throws(
    () => parsePgPageOutput(oversizedInnerPayload, 1, 8 * 1024 * 1024),
    /BACKFILL_PAGE_BYTES_EXCEEDED/
  );
  assert.throws(
    () => parsePgPageOutput(JSON.stringify([{ payload: JSON.stringify([{}, {}]) }]), 1),
    /BACKFILL_PAGE_SHAPE_INVALID/
  );
  assert.throws(
    () => parsePgPageOutput(JSON.stringify([{ payload: '[]' }, { payload: '[]' }]), 1),
    /BACKFILL_CLI_OUTPUT_SHAPE_INVALID/
  );

  const restRows = createRestBackfillBudget(0);
  restRows.rows = REST_BACKFILL_LIMITS.maxTotalRows - 1;
  assert.throws(
    () => recordRestBackfillPage(restRows, { rows: [{}, {}], bytes: 1 }, 1),
    /BACKFILL_ROW_LIMIT_EXCEEDED/
  );
  const restBytes = createRestBackfillBudget(0);
  restBytes.bytes = REST_BACKFILL_LIMITS.maxTotalBytes - 1;
  assert.throws(
    () => recordRestBackfillPage(restBytes, { rows: [], bytes: 2 }, 1),
    /BACKFILL_BYTE_LIMIT_EXCEEDED/
  );
  const pgRows = createPgBackfillBudget(0);
  pgRows.rows = PG_BACKFILL_LIMITS.maxTotalRows - 1;
  assert.throws(
    () => recordPgBackfillPage(pgRows, { rows: [{}, {}], bytes: 1 }, 1),
    /BACKFILL_ROW_LIMIT_EXCEEDED/
  );
  const pgBytes = createPgBackfillBudget(0);
  pgBytes.bytes = PG_BACKFILL_LIMITS.maxTotalBytes - 1;
  assert.throws(
    () => recordPgBackfillPage(pgBytes, { rows: [], bytes: 2 }, 1),
    /BACKFILL_BYTE_LIMIT_EXCEEDED/
  );
  assert.throws(
    () =>
      assertRestBackfillCanRead(
        { startedAt: 0, rows: 0, bytes: 0, pages: 0 },
        REST_BACKFILL_LIMITS.maxRunMs
      ),
    /BACKFILL_RUNTIME_LIMIT_EXCEEDED/
  );
  assert.throws(
    () =>
      assertPgBackfillCanRead(
        { startedAt: 0, rows: 0, bytes: 0, pages: PG_BACKFILL_LIMITS.maxPageRequests },
        1
      ),
    /BACKFILL_PAGE_LIMIT_EXCEEDED/
  );
});

test('backfill keyset cursors reject duplicate rows and repeated page boundaries', () => {
  const columns = ['target_id', 'slot'];
  const repeated = { target_id: 'ETH:1:policy', slot: 1_794_301_200 };
  assert.throws(
    () => assertRestCursorPageAdvances(['ETH:1:policy', 1_794_301_200], [repeated], columns),
    /BACKFILL_CURSOR_DID_NOT_ADVANCE/
  );
  assert.throws(
    () => assertRestCursorPageAdvances(null, [repeated, repeated], columns),
    /BACKFILL_DUPLICATE_CURSOR_KEY/
  );
  assert.throws(
    () => assertPgCursorPageAdvances(['ETH:1:policy', 1_794_301_200], [repeated], columns),
    /BACKFILL_CURSOR_DID_NOT_ADVANCE/
  );
  assert.throws(
    () => assertPgCursorPageAdvances(null, [repeated, repeated], columns),
    /BACKFILL_DUPLICATE_CURSOR_KEY/
  );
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
