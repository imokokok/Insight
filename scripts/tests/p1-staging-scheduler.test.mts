import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const workflowsDir = join(root, '.github', 'workflows');
const snapshotPath = join(workflowsDir, 'snapshot-collect.yml');
const retiredWorkflowPath = join(workflowsDir, 'p1-staging-scheduler.yml');
const snapshotWorkflow = readFileSync(snapshotPath, 'utf8');
const cronDispatcher = readFileSync(
  join(root, 'scripts', 'staging', 'p1-staging-w2-dispatch.mts'),
  'utf8'
);

function workflowSources(): Array<{ file: string; source: string }> {
  return readdirSync(workflowsDir)
    .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))
    .map((file) => ({
      file,
      source: readFileSync(join(workflowsDir, file), 'utf8'),
    }));
}

function isNativeW2Schedule(source: string): boolean {
  if (!/^\s+schedule:/m.test(source)) return false;

  const hasW2WindowVariable = /P1_STAGING_W2_(?:START|END)_AT/.test(source);
  const hasW2DispatchInputs =
    /inputs\[staging_validation\]\s*=\s*true/.test(source) &&
    /inputs\[turso_only_manual_validation\]\s*=\s*true/.test(source);
  const hasW2RunName = /run-name:\s*[^\n]*\b(?:P1\s+)?Staging\s+W2\b/i.test(source);

  return hasW2WindowVariable || hasW2DispatchInputs || hasW2RunName;
}

test('W2 schedule detection ignores unrelated manual snapshot dispatches and catches renamed W2 clocks', () => {
  const unrelatedManualSnapshotDispatch = `
name: Manual staging snapshot probe
on:
  workflow_dispatch:
run-name: One-off staging snapshot
jobs:
  dispatch:
    steps:
      - run: gh api repos/imokokok/Insight/actions/workflows/snapshot-collect.yml/dispatches
        -F inputs[staging_validation]=true
`;
  assert.equal(isNativeW2Schedule(unrelatedManualSnapshotDispatch), false);

  const renamedW2Schedule = `
name: Snapshot clock v2
on:
  schedule:
    - cron: '7 * * * *'
run-name: P1 Staging W2 / slot
vars: P1_STAGING_W2_START_AT
steps:
  - run: gh api repos/imokokok/Insight/actions/workflows/snapshot-collect.yml/dispatches
    -F inputs[staging_validation]=true
    -F inputs[turso_only_manual_validation]=true
`;
  assert.equal(isNativeW2Schedule(renamedW2Schedule), true);
});

test('the retired native W2 schedule remains absent from repository workflows', () => {
  assert.equal(existsSync(retiredWorkflowPath), false);

  const scheduledW2Workflows = workflowSources()
    .filter(({ source }) => isNativeW2Schedule(source))
    .map(({ file }) => file);
  assert.deepEqual(
    scheduledW2Workflows,
    [],
    'no GitHub Actions schedule may own a W2 Staging clock'
  );

  const triggerBlock = snapshotWorkflow.split('\nrun-name:')[0] ?? '';
  assert.match(triggerBlock, /^on:\s*\n\s+workflow_dispatch:/m);
  assert.doesNotMatch(triggerBlock, /^\s+schedule:/m);
});

test('the Staging pg_cron dispatcher is explicitly activated and bounded to one 24-hour window', () => {
  assert.match(
    cronDispatcher,
    /CREATE OR REPLACE FUNCTION p1_staging_w2\.activate[\s\S]*?SELECT cron\.schedule\(\s*'p1-staging-w2-dispatch',\s*'7,37 \* \* \* \*'/
  );
  assert.match(cronDispatcher, /'staging_validation', 'true'/);
  assert.match(cronDispatcher, /'turso_only_manual_validation', 'true'/);
  assert.match(cronDispatcher, /'scheduled_for'/);
  assert.match(cronDispatcher, /p_end_at[\s\S]*?interval '24 hours'/);
});
