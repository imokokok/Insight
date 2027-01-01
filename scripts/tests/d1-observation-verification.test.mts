import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  formatVerificationReport,
  parseStartDate,
  TARGET_WORKFLOW_ID,
  verifyRunMetadata,
} from '../maintenance/verify-d1-observation.mts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workflowPath = resolve(root, '.github/workflows/d1-price-records-observation.yml');
const verifierPath = resolve(root, 'scripts/maintenance/verify-d1-observation.mts');
const workflow = readFileSync(workflowPath, 'utf8');
const verifierSource = readFileSync(verifierPath, 'utf8');
// The retired workflow no longer carries a schedule (P2 closed 2027-01-01).
// The verifier logic below is still unit-tested against a fixed schedule shape,
// but it is no longer parsed out of the checked-in workflow file.
const schedule = { cron: '17 13 * * *', minute: 17, hour: 13 };
const EXPECTED_WORKFLOW_ID = TARGET_WORKFLOW_ID;

function verify(metadata: unknown, startDate = '2026-12-01') {
  return verifyRunMetadata(metadata, startDate, schedule);
}

function makeRuns(startDate: string): Array<Record<string, unknown>> {
  const start = Date.parse(startDate + 'T13:17:00.000Z');
  return Array.from({ length: 7 }, (_, index) => ({
    databaseId: 9000 + index,
    event: 'schedule',
    repository: { full_name: 'imokokok/Insight' },
    workflow_id: EXPECTED_WORKFLOW_ID,
    headBranch: 'main',
    path: '.github/workflows/d1-price-records-observation.yml@refs/heads/main',
    status: 'completed',
    conclusion: 'success',
    createdAt: new Date(start + index * 24 * 60 * 60 * 1000).toISOString(),
  }));
}

test('the retired workflow keeps manual dispatch and no longer carries a schedule (P2 closed 2027-01-01)', () => {
  // P2 is superseded by the D1 hourly cutover and the fixed-slot GitHub cron
  // was unreachable. The verifier below is retained as a historical record; the
  // workflow itself must no longer carry a scheduled trigger.
  assert.match(workflow, /^  workflow_dispatch: \{\}$/m);
  assert.doesNotMatch(workflow, /^  schedule:\s*$/m);
  assert.doesNotMatch(workflow, /^    - cron:/m);
});

test('passes exactly seven consecutive successful schedule slots', () => {
  const runs = makeRuns('2026-12-01');
  runs[0].createdAt = '2026-12-01T21:17:32+08:00';

  const result = verify({ workflow_runs: runs });
  assert.equal(result.passed, true);
  assert.equal(result.successfulDays, 7);
  assert.equal(result.expectedDays, 7);
  assert.equal(result.firstSlot, '2026-12-01 13:17 UTC');
  assert.equal(result.lastSlot, '2026-12-07 13:17 UTC');
  assert.deepEqual(result.missingSlots, []);
  assert.match(formatVerificationReport(result), /Days: 7\/7 successful/);
  assert.match(formatVerificationReport(result), /schedule-continuity verification: PASS/);
});

test('manual runs do not fill a missing scheduled slot', () => {
  const runs = makeRuns('2026-12-01');
  runs[1].event = 'workflow_dispatch';

  const result = verify(runs);
  assert.equal(result.passed, false);
  assert.equal(result.ignored.manual, 1);
  assert.equal(result.successfulDays, 6);
  assert.deepEqual(result.missingSlots, ['2026-12-02 13:17 UTC']);
});

test('off-time schedule runs are excluded even when they land on an expected date', () => {
  const runs = makeRuns('2026-12-01');
  runs[2].createdAt = '2026-12-03T15:17:00.000Z';

  const result = verify(runs);
  assert.equal(result.passed, false);
  assert.equal(result.ignored.offTime, 1);
  assert.equal(result.successfulDays, 6);
  assert.deepEqual(result.missingSlots, ['2026-12-03 13:17 UTC']);
});

test('reports failed, cancelled, and missing slots separately', () => {
  const runs = makeRuns('2026-12-01');
  runs[1].conclusion = 'failure';
  runs[1].databaseId = 9001;
  runs[3].conclusion = 'cancelled';
  runs.splice(6, 1);

  const result = verify(runs);
  assert.equal(result.passed, false);
  assert.equal(result.successfulDays, 4);
  assert.deepEqual(result.missingSlots, ['2026-12-07 13:17 UTC']);
  assert.equal(result.failedRuns.length, 1);
  assert.equal(result.failedRuns[0].runId, '9001');
  assert.equal(result.cancelledRuns.length, 1);
  const report = formatVerificationReport(result);
  assert.match(report, /Failed runs:/);
  assert.match(report, /Cancelled runs:/);
  assert.match(report, /2026-12-07 13:17 UTC/);
});

test('a failed duplicate attempt prevents a slot from being accepted', () => {
  const runs = makeRuns('2026-12-01');
  runs.push({
    databaseId: 9999,
    event: 'schedule',
    repository: { full_name: 'imokokok/Insight' },
    workflow_id: EXPECTED_WORKFLOW_ID,
    headBranch: 'main',
    path: '.github/workflows/d1-price-records-observation.yml@refs/heads/main',
    status: 'completed',
    conclusion: 'failure',
    createdAt: '2026-12-01T13:17:04Z',
  });

  const result = verify(runs);
  assert.equal(result.passed, false);
  assert.equal(result.slots[0].state, 'FAILED');
  assert.equal(result.successfulDays, 6);
  assert.equal(result.failedRuns.length, 1);
});

test('workflow_dispatch and off-time runs are reported as ignored while valid runs still pass', () => {
  const runs = makeRuns('2026-12-01');
  runs.push({
    databaseId: 9100,
    event: 'workflow_dispatch',
    repository: { full_name: 'imokokok/Insight' },
    workflow_id: EXPECTED_WORKFLOW_ID,
    headBranch: 'main',
    path: '.github/workflows/d1-price-records-observation.yml@refs/heads/main',
    status: 'completed',
    conclusion: 'success',
    createdAt: '2026-12-01T13:17:00Z',
  });
  runs.push({
    databaseId: 9101,
    event: 'schedule',
    repository: { full_name: 'imokokok/Insight' },
    workflow_id: EXPECTED_WORKFLOW_ID,
    headBranch: 'main',
    path: '.github/workflows/d1-price-records-observation.yml@refs/heads/main',
    status: 'completed',
    conclusion: 'success',
    createdAt: '2026-12-01T15:17:00Z',
  });

  const result = verify(runs);
  assert.equal(result.passed, true);
  assert.equal(result.ignored.manual, 1);
  assert.equal(result.ignored.offTime, 1);
});

test('uses a bounded UTC window to allow workflow scheduling delay', () => {
  const inside = makeRuns('2026-12-01');
  inside[0].createdAt = '2026-12-01T14:16:59Z';
  assert.equal(verify(inside).passed, true);

  const outside = makeRuns('2026-12-01');
  outside[0].createdAt = '2026-12-01T14:17:00Z';
  const result = verify(outside);
  assert.equal(result.passed, false);
  assert.equal(result.ignored.offTime, 1);
  assert.deepEqual(result.missingSlots, ['2026-12-01 13:17 UTC']);
});

test('rejects scheduled records from a different repository', () => {
  const runs = makeRuns('2026-12-01');
  for (const run of runs) run.repository = { full_name: 'someone-else/Insight' };

  const result = verify(runs);
  assert.equal(result.passed, false);
  assert.equal(result.ignored.wrongRepository, 7);
  assert.equal(result.successfulDays, 0);
  assert.equal(result.missingSlots.length, 7);
});

test('requires every run workflow_id to match the pinned CLI value', () => {
  const runs = makeRuns('2026-12-01');
  for (const run of runs) run.workflow_id = 67890;

  const result = verify(runs);
  assert.equal(result.passed, false);
  assert.equal(result.ignored.wrongWorkflowId, 7);
  assert.equal(result.successfulDays, 0);
});

test('requires the exact workflow path before counting a scheduled run', () => {
  const runs = makeRuns('2026-12-01');
  runs[0].path =
    'someone-else/Insight/.github/workflows/d1-price-records-observation.yml@refs/heads/main';
  runs[1].path = '.github/workflows/d1-price-records-observation.yml';
  delete runs[2].path;

  const result = verify(runs);
  assert.equal(result.passed, false);
  assert.equal(result.ignored.wrongWorkflow, 3);
  assert.deepEqual(result.missingSlots, [
    '2026-12-01 13:17 UTC',
    '2026-12-02 13:17 UTC',
    '2026-12-03 13:17 UTC',
  ]);
});

test('requires completed status even when conclusion says success', () => {
  const runs = makeRuns('2026-12-01');
  runs[0].status = 'in_progress';

  const result = verify(runs);
  assert.equal(result.passed, false);
  assert.equal(result.successfulDays, 6);
  assert.equal(result.otherNonSuccessRuns[0].status, 'in_progress');
});

test('rejects normalized impossible calendar dates in run timestamps', () => {
  const runs = makeRuns('2026-12-01');
  runs[0].createdAt = '2026-02-30T13:17:00Z';

  assert.throws(() => verify(runs), /invalid calendar date/);
});

test('rejects creation timestamps without an explicit UTC designator or offset', () => {
  const runs = makeRuns('2026-12-01');
  runs[0].createdAt = '2026-12-01T13:17:00';

  assert.throws(() => verify(runs), /must include Z or an explicit UTC offset/);
});

test('CLI reports exit codes for pass, unmet continuity, wrong ID, and invalid JSON', () => {
  const runCli = (input: string, workflowId = String(EXPECTED_WORKFLOW_ID)) =>
    spawnSync(
      process.execPath,
      [verifierPath, '--start-date', '2026-12-01', '--workflow-id', workflowId, '-'],
      {
        input,
        encoding: 'utf8',
        timeout: 5000,
        env: {},
      }
    );

  const passed = runCli(JSON.stringify(makeRuns('2026-12-01')));
  assert.equal(passed.status, 0);
  assert.match(passed.stdout, /schedule-continuity verification: PASS/);
  assert.match(passed.stdout, /does not establish rows_returned=0/);

  const wrongExpectedId = runCli(JSON.stringify(makeRuns('2026-12-01')), '12345');
  assert.equal(wrongExpectedId.status, 2);
  assert.match(wrongExpectedId.stderr, /must equal the pinned target workflow ID 446690746/);

  const incomplete = makeRuns('2026-12-01');
  incomplete[0].event = 'workflow_dispatch';
  const failed = runCli(JSON.stringify(incomplete));
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /schedule-continuity verification: FAIL/);

  const missingExpectedId = spawnSync(
    process.execPath,
    [verifierPath, '--start-date', '2026-12-01', '-'],
    { input: JSON.stringify(makeRuns('2026-12-01')), encoding: 'utf8', timeout: 5000, env: {} }
  );
  assert.equal(missingExpectedId.status, 2);
  assert.match(missingExpectedId.stderr, /--workflow-id is required/);

  const invalid = runCli('{');
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /D1 schedule-continuity verifier error/);
});

test('accepts only the exact success conclusion value', () => {
  const runs = makeRuns('2026-12-01');
  runs[0].conclusion = 'SUCCESS';

  const result = verify(runs);
  assert.equal(result.passed, false);
  assert.equal(result.successfulDays, 6);
  assert.equal(result.otherNonSuccessRuns.length, 1);
});

test('rejects malformed dates, metadata, and non-object rows', () => {
  assert.throws(() => parseStartDate('2026-02-30'), /valid calendar date/);
  assert.throws(() => parseStartDate('2026/12/01'), /YYYY-MM-DD/);
  assert.throws(() => verify({ workflow_runs: 'bad' }), /array/);
  assert.throws(() => verify([null]), /must be an object/);
});

test('verifier source has no network, secret-environment, or subprocess access', () => {
  assert.doesNotMatch(verifierSource, /\bfetch\s*\(/);
  assert.doesNotMatch(verifierSource, /\bprocess\.env\b/);
  assert.doesNotMatch(verifierSource, /\b(?:child_process|spawn|execFile)\b/);
});

test('run records on non-main branches and outside the pinned window are excluded', () => {
  const runs = makeRuns('2026-12-01');
  runs.push({
    databaseId: 9200,
    event: 'schedule',
    repository: { full_name: 'imokokok/Insight' },
    workflow_id: EXPECTED_WORKFLOW_ID,
    headBranch: 'release',
    path: '.github/workflows/d1-price-records-observation.yml@refs/heads/main',
    status: 'completed',
    conclusion: 'success',
    createdAt: '2026-12-01T13:17:00Z',
  });
  runs.push({
    databaseId: 9201,
    event: 'schedule',
    repository: { full_name: 'imokokok/Insight' },
    workflow_id: EXPECTED_WORKFLOW_ID,
    headBranch: 'main',
    path: '.github/workflows/d1-price-records-observation.yml@refs/heads/main',
    status: 'completed',
    conclusion: 'success',
    createdAt: '2026-12-08T13:17:00Z',
  });

  const result = verify(runs);
  assert.equal(result.passed, true);
  assert.equal(result.ignored.nonMainBranch, 1);
  assert.equal(result.ignored.outsideWindow, 1);
});
