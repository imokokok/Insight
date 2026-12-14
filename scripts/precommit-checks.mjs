#!/usr/bin/env node
// Pre-commit check planner.
//
// Runs the local static checks in parallel, and skips the generated-artifact
// checks whose inputs were not touched by the staged change. The authoritative
// full run stays in CI (`npm run validate:ci` still executes every check), so a
// path-scoped skip only removes redundant local work, never coverage.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const scripts = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')
).scripts;

const staged = stagedPaths();
const canonicalNodeVersion = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '.node-version'),
  'utf8'
).trim();
const canonicalCronBuilder =
  process.platform === 'linux' &&
  process.arch === 'x64' &&
  process.versions.node === canonicalNodeVersion;

const checks = [];

// Type checking. CI keeps the authoritative `tsc --noEmit` run; tsgo is the
// same compiler implemented natively, so it reports the same diagnostics
// about an order of magnitude faster. A commit that stages no code and no
// tsconfig cannot introduce a type error, so it is skipped there.
if (
  staged.length === 0 ||
  touches(
    staged,
    /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/,
    /^tsconfig[^/]*\.json$/,
    /\/(?:tsconfig|jsconfig)[^/]*\.json$/,
    /^package\.json$/
  )
) {
  checks.push('typecheck:fast');
}

// Workflow security only reads .github/workflows; the mainline governance
// check reads protocol/, the workflow directory, the published coverage-trust
// document and its own helper under scripts/lib.
if (
  staged.length === 0 ||
  touches(
    staged,
    /^\.github\/workflows\//,
    /^protocol\//,
    /^public\/\.well-known\//,
    /^cloudflare\.config\.ts$/,
    /^scripts\/lib\//
  )
) {
  checks.push('workflow:check', 'protocol:check');
}

// Every db:check:* generator embeds its SQL as a literal and only compares it
// with the committed file under supabase/migrations (verified: the generators
// import node builtins only), so nothing outside those two directories can
// change the outcome.
if (staged.length === 0 || touches(staged, /^scripts\/migrations\//, /^supabase\/migrations\//)) {
  checks.push(...Object.keys(scripts).filter((name) => name.startsWith('db:check:')));
}

// Cron bundles are built from scripts/*.ts, which import from src/**.
if (
  staged.length === 0 ||
  touches(staged, /^(src|scripts)\//, /^\.github\/cron-dist\//, /^(package|tsconfig)\.json$/)
) {
  const prebuildMarker = expectedStaleCronPrebuildMarker();
  if (prebuildMarker !== null) {
    if (!prebuildMarker.valid) {
      console.error(
        `precommit: publish-build-ref failed predicates: ${prebuildMarker.failedPredicates.join(', ')}`
      );
      process.exit(1);
    }
    console.warn(
      'precommit: publish-build-ref skipped build:cron:check only; expected blocker: checked-in cron bundles remain stale until the source-bound rebuild artifact is integrated. This prebuild ref cannot be merged.'
    );
  } else if (canonicalCronBuilder) {
    checks.push('build:cron:check');
  } else {
    console.warn(
      `precommit: skipping local build:cron:check on ${process.platform}/${process.arch} Node ${process.versions.node}; ` +
        `canonical bundles require ubuntu-24.04 x64 with Node ${canonicalNodeVersion}. ` +
        'Required GitHub CI validate:generated remains enforced on Ubuntu.'
    );
  }
}

function expectedStaleCronPrebuildMarker() {
  const result = spawnSync('git', ['config', '--get', 'insight.prebuild-build-ref'], {
    encoding: 'utf8',
  });
  if (result.status !== 0) return null;
  const match = result.stdout
    .trim()
    .match(/^stale-cron-bundles-expected-v1:([a-z0-9._-]+):([a-f0-9]{64})$/);
  if (!match) return { valid: false, failedPredicates: ['marker-format'] };
  try {
    const slug = match[1];
    const commonDir = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8' }
    ).trim();
    const claim = JSON.parse(
      readFileSync(join(commonDir, 'insight-tasks', `${slug}.json`), 'utf8')
    );
    const currentPath = realpathSync(process.cwd());
    const claimPath = realpathSync(claim.worktree);
    const branch = execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim();
    const paths = [...staged].sort();
    const claimPaths = new Set(Array.isArray(claim.paths) ? claim.paths : []);
    const sourcePaths = new Set(
      Array.isArray(claim.integrationProvenance?.sourcePaths)
        ? claim.integrationProvenance.sourcePaths
        : []
    );
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const tree = execFileSync('git', ['write-tree'], { encoding: 'utf8' }).trim();
    const digest = createHash('sha256')
      .update(JSON.stringify({ head, paths, tree }))
      .digest('hex');
    const failedPredicates = [];
    if (claim.slug !== slug) failedPredicates.push('claim-slug');
    if (claim.branch !== branch) failedPredicates.push('claim-branch');
    if (claimPath !== currentPath) failedPredicates.push('claim-worktree');

    if (claim.integrationProvenance) {
      if (paths.length === 0) failedPredicates.push('staged-nonempty');
      if (!paths.every((path) => claimPaths.has(path))) failedPredicates.push('claim-paths');
      if (!paths.every((path) => sourcePaths.has(path))) failedPredicates.push('source-paths');
    } else if (
      JSON.stringify(paths) !== JSON.stringify([...claimPaths].sort())
    ) {
      failedPredicates.push('claim-paths-exact');
    }

    if (touches(paths, /^\.github\/cron-dist\//)) failedPredicates.push('generated-paths');
    if (!touches(paths, /^(src|scripts)\//)) failedPredicates.push('source-present');
    if (!/^[a-f0-9]{40,64}$/.test(head)) failedPredicates.push('head');
    if (!/^[a-f0-9]{40,64}$/.test(tree)) failedPredicates.push('write-tree');
    if (digest !== match[2]) failedPredicates.push('digest');
    return {
      valid: failedPredicates.length === 0,
      failedPredicates,
    };
  } catch {
    return { valid: false, failedPredicates: ['claim-or-snapshot-readable'] };
  }
}

// The MCP catalog is derived from src/mcp/tools only (verified: no parent
// imports), then formatted with the repository Prettier config.
if (
  staged.length === 0 ||
  touches(
    staged,
    /^src\/mcp\//,
    /^public\/\.well-known\/mcp\//,
    /^scripts\/generate-mcp-catalog\./,
    /^\.prettierrc/
  )
) {
  checks.push('generate:mcp-catalog:check');
}

const runner = join(dirname(fileURLToPath(import.meta.url)), 'run-checks-parallel.mjs');
if (checks.length === 0) {
  // Docs/markdown-only commits match no check above; nothing to verify locally.
  console.log('precommit: no local checks match the staged paths; CI still runs the full suite');
  process.exit(0);
}
const result = spawnSync(process.execPath, [runner, ...checks], { stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status ?? 1);

function stagedPaths() {
  try {
    const output = execFileSync(
      'git',
      ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMRD'],
      {
        encoding: 'utf8',
      }
    );
    return output.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

function touches(paths, ...patterns) {
  return paths.some((path) => patterns.some((pattern) => pattern.test(path)));
}
