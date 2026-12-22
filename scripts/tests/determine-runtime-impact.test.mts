import assert from 'node:assert/strict';
import test from 'node:test';

import {
  requiresHeavyValidation,
  requiresRuntimeBuild,
  requiresToolingValidation,
} from '../determine-runtime-impact.mts';

test('skips the runtime build only for declared non-runtime paths', () => {
  assert.equal(
    requiresRuntimeBuild([
      'docs/research/release-notes.md',
      '.github/workflows/daily-report-cron.yml',
      '.github/cron-dist/collect-snapshot.mjs',
      'README.md',
    ]),
    false
  );
});

test('fails closed for a runtime path or an empty comparison', () => {
  assert.equal(requiresRuntimeBuild(['src/app/page.tsx']), true);
  assert.equal(requiresRuntimeBuild(['package.json']), true);
  assert.equal(requiresRuntimeBuild([]), true);
});

test('classifies maintenance CLI changes as non-runtime and keeps heavy validation enabled', () => {
  const maintenancePaths = [
    'scripts/maintenance/postgres-export.mts',
    'scripts/maintenance/postgres-fingerprint.mts',
    'scripts/maintenance/r2-object-backup.mts',
    'scripts/tests/maintenance-postgres-export.test.mts',
    'scripts/tests/maintenance-postgres-fingerprint.test.mts',
    'scripts/tests/maintenance-r2-object-backup.test.mts',
  ];

  assert.equal(requiresRuntimeBuild(maintenancePaths), false);
  assert.equal(requiresRuntimeBuild(['src/app/page.tsx']), true);
  assert.equal(requiresHeavyValidation(maintenancePaths), true);
  assert.equal(requiresHeavyValidation([]), true);
});

test('does not deploy the app for database migrations and release-classifier changes', () => {
  assert.equal(
    requiresRuntimeBuild([
      'supabase/migrations/0146_atomic_24h_product_usage_reservations.sql',
      'scripts/determine-runtime-impact.mts',
      'scripts/tests/determine-runtime-impact.test.mts',
      '.github/workflows/deploy-production.yml',
    ]),
    false
  );
  assert.equal(
    requiresRuntimeBuild([
      'supabase/migrations/0146_atomic_24h_product_usage_reservations.sql',
      'src/lib/api/services/positionLifecycleService.ts',
    ]),
    true
  );
});

test('routes worktree tooling through focused checks without an app deployment', () => {
  const paths = [
    'scripts/worktree.mjs',
    'scripts/worktreePush.mjs',
    'scripts/worktreePipeline.mts',
    'scripts/tests/worktree-pipeline.test.mts',
    'scripts/__tests__/worktreePush.test.mjs',
    'docs/operations/parallel-agent-worktrees.md',
  ];
  assert.equal(requiresRuntimeBuild(paths), false);
  assert.equal(requiresHeavyValidation(paths), false);
  assert.equal(requiresToolingValidation(paths), true);
});

test('keeps workflow edits on full validation and runs focused tooling checks', () => {
  assert.equal(
    requiresToolingValidation(['scripts/worktree.mjs', '.github/workflows/ci.yml']),
    true
  );
  assert.equal(requiresHeavyValidation(['scripts/worktree.mjs', '.github/workflows/ci.yml']), true);
  assert.equal(requiresToolingValidation(['src/app/page.tsx', 'scripts/worktree.mjs']), true);
  assert.equal(requiresToolingValidation(['docs/operations/parallel-agent-worktrees.md']), false);
  assert.equal(requiresHeavyValidation(['docs/operations/parallel-agent-worktrees.md']), false);
});
