import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(
  new URL('../../../.github/workflows/collect.yml', import.meta.url),
  'utf8'
);
const w2Scheduler = readFileSync(
  new URL('../../../.github/workflows/p1-staging-scheduler.yml', import.meta.url),
  'utf8'
);
const w2Collector = readFileSync(
  new URL('../../../.github/workflows/snapshot-collect.yml', import.meta.url),
  'utf8'
);
const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');

test('W2 uses a least-privilege job token and preserves the Staging dispatch contract', () => {
  assert.match(w2Scheduler, /^permissions:\s*\{\s*\}\s*$/m);
  assert.match(
    w2Scheduler,
    /if: \$\{\{ github\.ref_name == 'main' && \(vars\.P1_STAGING_W2_START_AT != '' \|\| vars\.P1_STAGING_W2_END_AT != ''\) \}\}/
  );
  const permissionBlock = w2Scheduler.match(
    /dispatch-staging:[\s\S]*?\n    permissions:\n((?:      [a-z_-]+: [a-z]+\n)+)    steps:/
  )?.[1];
  assert.ok(permissionBlock, 'W2 dispatch job must declare permissions directly before steps');
  assert.deepEqual(
    permissionBlock
      .trim()
      .split('\n')
      .map((line) => line.trim()),
    ['actions: write', 'contents: read']
  );
  assert.match(w2Scheduler, /GH_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/);
  assert.doesNotMatch(
    w2Scheduler,
    /p1_staging_github_workflow_dispatch_token|secrets\.[A-Z0-9_]*(?:PAT|TOKEN)/i
  );
  assert.match(w2Scheduler, /actions\/workflows\/snapshot-collect\.yml\/dispatches/);
  assert.match(w2Scheduler, /-f ref=main/);
  assert.match(w2Scheduler, /inputs\[scheduled_for\]=\$\{P1_SCHEDULED_FOR\}/);
  assert.match(w2Scheduler, /inputs\[staging_validation\]=true/);
  assert.match(w2Scheduler, /inputs\[turso_only_manual_validation\]=true/);

  assert.match(w2Collector, /scheduled_for:[\s\S]*?required: true[\s\S]*?type: string/);
  assert.match(w2Collector, /collect-staging:[\s\S]*?inputs\.staging_validation/);
  assert.match(w2Collector, /environment:\s*\n\s+name: Staging/);
  assert.match(
    w2Collector,
    /^  collect:\n    if: \$\{\{[^\n]*!\(github\.event_name == 'workflow_dispatch' && inputs\.staging_validation\)[^\n]*\}\}/m
  );
});

test('collect workflow defaults to Staging and Production requires both activation gates', () => {
  assert.match(
    workflow,
    /target:[\s\S]*?type: choice[\s\S]*?options:[\s\S]*?- staging[\s\S]*?- production[\s\S]*?default: staging/
  );
  assert.match(workflow, /collect-staging:[\s\S]*?if: \$\{\{ inputs\.target == 'staging' \}\}/);
  assert.match(workflow, /environment:[\s\S]*?name: Staging/);
  assert.match(workflow, /activate_production:[\s\S]*?type: boolean[\s\S]*?default: false/);
  assert.match(
    workflow,
    /if: \$\{\{[^\n]*inputs\.activate_production == true[^\n]*vars\.P1_COLLECT_PRODUCTION_ACTIVATED == 'true'[^\n]*\}\}/
  );
  assert.match(
    workflow,
    /collect-production:[\s\S]*?inputs\.target == 'production'[\s\S]*?inputs\.activate_production == true[\s\S]*?vars\.P1_COLLECT_PRODUCTION_ACTIVATED == 'true'/
  );
});

test('checked-in Wrangler config declares both required Crons with all dispatch disabled', () => {
  assert.match(wrangler, /"crons"\s*:\s*\[\s*"\*\/30 \* \* \* \*"\s*,\s*"7 \* \* \* \*"\s*\]/);
  assert.match(wrangler, /"SCHEDULER_MODE"\s*:\s*"dry-run"/);
  assert.match(wrangler, /"STAGING_COLLECTION_ENABLED"\s*:\s*"false"/);
  assert.match(wrangler, /"PRODUCTION_COLLECTION_ENABLED"\s*:\s*"false"/);
  assert.match(wrangler, /"T2_ROUTING_ENABLED"\s*:\s*"false"/);
});
