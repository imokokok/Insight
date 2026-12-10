import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(
  new URL('../../../.github/workflows/collect.yml', import.meta.url),
  'utf8'
);
const w2Collector = readFileSync(
  new URL('../../../.github/workflows/snapshot-collect.yml', import.meta.url),
  'utf8'
);
const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');

test('snapshot collect accepts the Staging workflow-dispatch contract and skips Production work', () => {
  const triggerBlock = w2Collector.split('\nrun-name:')[0] ?? '';
  assert.match(triggerBlock, /^on:\s*\n\s+workflow_dispatch:/m);
  assert.doesNotMatch(triggerBlock, /^\s+schedule:/m);
  assert.match(w2Collector, /scheduled_for:[\s\S]*?required: true[\s\S]*?type: string/);
  assert.match(w2Collector, /staging_validation:[\s\S]*?type: boolean[\s\S]*?default: false/);
  assert.match(
    w2Collector,
    /turso_only_manual_validation:[\s\S]*?type: boolean[\s\S]*?default: false/
  );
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
