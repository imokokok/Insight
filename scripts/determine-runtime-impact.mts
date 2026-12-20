import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const NON_RUNTIME_PATHS = new Set([
  'AGENTS.md',
  'CODEOWNERS',
  'LICENSE',
  'README.md',
  '.editorconfig',
  '.gitignore',
  'scripts/determine-runtime-impact.mts',
  'scripts/worktree.mjs',
  'scripts/worktreePush.mjs',
  'scripts/worktreePipeline.mts',
  'scripts/tests/worktree-pipeline.test.mts',
  'scripts/tests/determine-runtime-impact.test.mts',
  'scripts/__tests__/worktreePush.test.mjs',
]);
const WORKTREE_TOOLING_PATHS = new Set([
  'scripts/worktree.mjs',
  'scripts/worktreePush.mjs',
  'scripts/worktreePipeline.mts',
  'scripts/determine-runtime-impact.mts',
  'scripts/tests/worktree-pipeline.test.mts',
  'scripts/tests/determine-runtime-impact.test.mts',
  'scripts/__tests__/worktreePush.test.mjs',
]);
const SHA = /^[0-9a-f]{40}$/;

function isNonRuntimePath(path: string) {
  return (
    path.startsWith('.github/') ||
    path.startsWith('docs/') ||
    path.startsWith('scripts/tests/') ||
    path.startsWith('scripts/maintenance/') ||
    path.startsWith('supabase/migrations/') ||
    NON_RUNTIME_PATHS.has(path)
  );
}

export function requiresRuntimeBuild(changedPaths: readonly string[]) {
  // An empty diff is unexpected for a dispatched run. Fail closed so a
  // comparison failure can never silently suppress verification or release.
  return changedPaths.length === 0 || changedPaths.some((path) => !isNonRuntimePath(path));
}

function isDocumentationOnlyPath(path: string) {
  return path === 'README.md' || (path.startsWith('docs/') && /\.mdx?$/i.test(path));
}

export function requiresHeavyValidation(changedPaths: readonly string[]) {
  // Skip the expensive application suites for docs-only and the explicitly
  // tested worktree-tooling surface. Workflow, migration, fixture, and app
  // source changes remain on the full validation path.
  return (
    changedPaths.length === 0 ||
    changedPaths.some((path) => !isDocumentationOnlyPath(path) && !WORKTREE_TOOLING_PATHS.has(path))
  );
}

export function requiresToolingValidation(changedPaths: readonly string[]) {
  return changedPaths.some((path) => WORKTREE_TOOLING_PATHS.has(path));
}

export function changedPathsSince(baseSha: string, headSha: string) {
  if (!SHA.test(baseSha) || !SHA.test(headSha)) {
    throw new Error('Runtime-impact comparison requires full Git commit SHAs');
  }
  return execFileSync('git', ['diff', '--name-only', '-z', baseSha, headSha], {
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
}

function writeOutput(runtime: boolean, heavy: boolean, tooling: boolean) {
  const value = `runtime=${runtime}\nheavy=${heavy}\ntooling=${tooling}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, value);
  console.log(`Runtime build required: ${runtime}`);
  console.log(`Heavy validation required: ${heavy}`);
  console.log(`Tooling validation required: ${tooling}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const baseSha = process.env.CHANGE_BASE_SHA;
  const headSha = process.env.GITHUB_SHA;
  if (!baseSha || !headSha || !SHA.test(baseSha) || !SHA.test(headSha)) {
    writeOutput(true, true, false);
  } else {
    const changedPaths = changedPathsSince(baseSha, headSha);
    writeOutput(
      requiresRuntimeBuild(changedPaths),
      requiresHeavyValidation(changedPaths),
      requiresToolingValidation(changedPaths)
    );
  }
}
