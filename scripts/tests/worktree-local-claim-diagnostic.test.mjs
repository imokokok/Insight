import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildLocalClaimDiagnostic, parsePorcelainStatus } from '../worktreeLocalDiagnostic.mjs';

const claim = {
  slug: 'example-task',
  createdAt: '2026-12-14T01:00:00.000Z',
  updatedAt: '2026-12-14T02:00:00.000Z',
  paths: ['src/a.ts', 'scripts/b.mts', 'docs/notes.md'],
};

test('parses local porcelain status paths including renamed source and destination', () => {
  const status = Buffer.from(' M src/a.ts\0?? scripts/new file.mts\0R  src/new.ts\0src/old.ts\0');

  assert.deepEqual(parsePorcelainStatus(status), [
    'scripts/new file.mts',
    'src/a.ts',
    'src/new.ts',
    'src/old.ts',
  ]);
});

test('partitions declared and dirty paths and hashes only the sorted path names', () => {
  const result = buildLocalClaimDiagnostic({
    claim,
    worktree: '/worktrees/example-task',
    head: 'a'.repeat(40),
    branch: 'wt/fix-example-task',
    dirtyPaths: ['src/a.ts', 'assets/unclaimed.json'],
    observedAt: '2026-12-14T03:00:00.000Z',
  });

  assert.equal(result.mode, 'local-only');
  assert.equal(result.declaredPathCount, 3);
  assert.equal(result.dirtyPathCount, 2);
  assert.equal(result.claimedDirtyCount, 1);
  assert.equal(result.claimedCleanCount, 2);
  assert.equal(result.dirtyUnclaimedCount, 1);
  assert.deepEqual(result.claimedDirtyPaths, ['src/a.ts']);
  assert.deepEqual(result.claimedCleanPaths, ['docs/notes.md', 'scripts/b.mts']);
  assert.deepEqual(result.dirtyUnclaimedPaths, ['assets/unclaimed.json']);
  assert.equal(result.dirtyPathSetSha256.length, 64);
  assert.match(result.dirtyPathSetSha256Scope, /pathnames only/i);
  assert.match(result.historicalProvenance, /not available/i);
  assert.equal(
    buildLocalClaimDiagnostic({
      claim,
      worktree: '/worktrees/example-task',
      head: 'a'.repeat(40),
      branch: 'wt/fix-example-task',
      dirtyPaths: ['assets/unclaimed.json', 'src/a.ts'],
      observedAt: '2026-12-14T03:00:00.000Z',
    }).dirtyPathSetSha256,
    result.dirtyPathSetSha256
  );
});

test('rejects malformed status records and unsafe or duplicate claim paths', () => {
  assert.throws(() => parsePorcelainStatus(Buffer.from('invalid\0')), /invalid porcelain/i);
  assert.throws(() => parsePorcelainStatus(Buffer.from('R  renamed.ts\0')), /no original path/i);
  assert.throws(
    () =>
      buildLocalClaimDiagnostic({
        claim: { ...claim, paths: ['src/a.ts', '../outside'] },
        worktree: '/worktrees/example-task',
        head: 'a'.repeat(40),
        branch: 'wt/fix-example-task',
        dirtyPaths: [],
        observedAt: '2026-12-14T03:00:00.000Z',
      }),
    /invalid relative path/i
  );
  assert.throws(
    () =>
      buildLocalClaimDiagnostic({
        claim: { ...claim, paths: ['src/a.ts', 'scripts/\0invalid.mjs'] },
        worktree: '/worktrees/example-task',
        head: 'a'.repeat(40),
        branch: 'wt/fix-example-task',
        dirtyPaths: [],
        observedAt: '2026-12-14T03:00:00.000Z',
      }),
    /invalid relative path/i
  );
  assert.throws(
    () =>
      buildLocalClaimDiagnostic({
        claim: { ...claim, paths: ['src/a.ts', 'src/a.ts'] },
        worktree: '/worktrees/example-task',
        head: 'a'.repeat(40),
        branch: 'wt/fix-example-task',
        dirtyPaths: [],
        observedAt: '2026-12-14T03:00:00.000Z',
      }),
    /duplicate paths/i
  );
});
