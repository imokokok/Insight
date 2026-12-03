import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { mergeLatestBase, unfinishedMerge } from '../worktreePipeline.mts';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commit(cwd: string, message: string) {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-m', message);
}

function setupRepository(root: string) {
  const repository = join(root, 'repository');
  mkdirSync(repository);
  git(repository, 'init', '--initial-branch=main');
  git(repository, 'config', 'user.name', 'Test Author');
  git(repository, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repository, 'base.txt'), 'base\n');
  commit(repository, 'base');
  git(repository, 'switch', '-c', 'wt/feature');
  git(repository, 'branch', 'origin-main', 'main');
  writeFileSync(join(repository, 'task.txt'), 'task\n');
  commit(repository, 'task work');
  git(repository, 'switch', 'main');
  writeFileSync(join(repository, 'base.txt'), 'base\nupdated\n');
  commit(repository, 'advance base');
  git(repository, 'branch', '-f', 'origin-main', 'main');
  git(repository, 'switch', 'wt/feature');
  return repository;
}

test('merges an advanced base into the task branch without rewriting task commits', () => {
  const root = mkdtempSync(join(tmpdir(), 'insight-worktree-base-sync-'));
  try {
    const repository = setupRepository(root);
    assert.equal(unfinishedMerge(repository), null);
    const taskCommit = git(repository, 'rev-parse', 'HEAD');
    const result = mergeLatestBase(repository, 'origin-main');

    assert.deepEqual(result, { status: 'merged', behind: 1 });
    assert.equal(
      git(repository, 'merge-base', 'HEAD', 'main'),
      git(repository, 'rev-parse', 'main')
    );
    assert.equal(git(repository, 'rev-parse', 'HEAD^1'), taskCommit);
    assert.equal(git(repository, 'rev-parse', 'HEAD^2'), git(repository, 'rev-parse', 'main'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('does not create a merge commit when the task branch is current', () => {
  const root = mkdtempSync(join(tmpdir(), 'insight-worktree-base-current-'));
  try {
    const repository = setupRepository(root);
    git(repository, 'merge', '--no-edit', 'origin-main');
    const head = git(repository, 'rev-parse', 'HEAD');

    assert.deepEqual(mergeLatestBase(repository, 'origin-main'), { status: 'current' });
    assert.equal(git(repository, 'rev-parse', 'HEAD'), head);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reports incoming file conflicts without resetting task work', () => {
  const root = mkdtempSync(join(tmpdir(), 'insight-worktree-base-conflict-'));
  try {
    const repository = setupRepository(root);
    writeFileSync(join(repository, 'base.txt'), 'task changed base\n');
    commit(repository, 'task touches base file');
    git(repository, 'switch', 'main');
    writeFileSync(join(repository, 'base.txt'), 'base changed upstream\n');
    commit(repository, 'upstream touches base file');
    git(repository, 'branch', '-f', 'origin-main', 'main');
    git(repository, 'switch', 'wt/feature');
    const taskCommit = git(repository, 'rev-parse', 'HEAD');

    const result = mergeLatestBase(repository, 'origin-main');
    assert.equal(result.status, 'blocked');
    if (result.status !== 'blocked') assert.fail('expected a blocked merge result');
    assert.deepEqual(result.conflictedPaths, ['base.txt']);
    assert.equal(git(repository, 'rev-parse', 'HEAD'), taskCommit);
    assert.match(git(repository, 'status', '--porcelain'), /UU base\.txt/);
    assert.deepEqual(unfinishedMerge(repository)?.conflictedPaths, ['base.txt']);
    const retry = mergeLatestBase(repository, 'origin-main');
    assert.equal(retry.status, 'blocked');
    if (retry.status !== 'blocked') assert.fail('expected an unfinished merge to remain blocked');
    assert.deepEqual(retry.conflictedPaths, ['base.txt']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
