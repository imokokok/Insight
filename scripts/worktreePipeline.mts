import { execFileSync, spawnSync } from 'node:child_process';

export type BaseSyncResult =
  | { status: 'current' }
  | { status: 'merged'; behind: number }
  | { status: 'blocked'; behind: number; conflictedPaths: string[]; output: string };

export type PendingMerge = { conflictedPaths: string[]; output: string };

export function unfinishedMerge(worktreePath: string): PendingMerge | null {
  const mergeHead = spawnSync('git', ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], {
    cwd: worktreePath,
    encoding: 'utf8',
  });
  if (mergeHead.error) throw mergeHead.error;
  if (mergeHead.status !== 0) return null;
  return {
    conflictedPaths: conflictedPaths(worktreePath),
    output: execFileSync('git', ['status', '--short'], {
      cwd: worktreePath,
      encoding: 'utf8',
    }).trim(),
  };
}

export function mergeLatestBase(worktreePath: string, baseRef: string): BaseSyncResult {
  const behindOutput = execFileSync('git', ['rev-list', '--count', `HEAD..${baseRef}`], {
    cwd: worktreePath,
    encoding: 'utf8',
  }).trim();
  const behind = Number(behindOutput);
  if (!Number.isSafeInteger(behind) || behind < 0) {
    throw new Error(`Git returned an invalid behind count for ${baseRef}: ${behindOutput}`);
  }
  if (behind === 0) return { status: 'current' };
  const pending = unfinishedMerge(worktreePath);
  if (pending) return { status: 'blocked', behind, ...pending };

  const result = spawnSync('git', ['merge', '--no-edit', '--no-stat', baseRef], {
    cwd: worktreePath,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status === 0) return { status: 'merged', behind };

  const conflicted = conflictedPaths(worktreePath);
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
  return { status: 'blocked', behind, conflictedPaths: conflicted, output };
}

function conflictedPaths(worktreePath: string) {
  return execFileSync('git', ['diff', '--name-only', '--diff-filter=U', '-z'], {
    cwd: worktreePath,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
}
