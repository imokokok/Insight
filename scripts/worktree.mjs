#!/usr/bin/env node
// Parallel-agent workflow: one task = one branch = one worktree.
//
// Usage:
//   npm run wt -- create <slug> --paths "src/a.ts,scripts/b.mjs"
//                          [--type feat] [--base origin/main] [--session <id>] [--goal "..."]
//   npm run wt -- list
//   npm run wt -- status
//   npm run wt -- queue
//   npm run wt -- remove <slug> [--force] [--delete-branch]
//   npm run wt -- cleanup [--apply] [--stale-days 14] [--report-all] [--base <ref>]
//   npm run wt -- claim <slug> [--paths "..."] [--goal "..."]
//   npm run wt -- release <slug>
//   npm run wt -- handoff <slug> [--goal "..."] [--next "..."] [--verify "..."]
//   npm run wt -- resume <slug> [--base <ref>]
//   npm run wt -- dev
//   npm run wt -- e2e -- --project=chromium
//   npm run wt -- ship <slug> --message "feat: ..." [--session <id>] [--allow-rewrite]
//   npm run wt -- finish <slug>
//   npm run wt -- cache-cleanup [--apply] [--stale-days 14]
//
// Worktrees live outside the repository (default ~/Documents/insight-worktrees) so
// type-checkers and bundlers in the primary checkout never scan another task's
// source, and every task gets its own index, HEAD, .next, tsbuildinfo and eslint
// cache. Exact dependency sets share immutable, fingerprint-keyed installs.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildLocalClaimDiagnostic, parsePorcelainStatus } from './worktreeLocalDiagnostic.mjs';
import { mergeLatestBase, unfinishedMerge } from './worktreePipeline.mts';
import { pushBranch } from './worktreePush.mjs';

const TYPES = ['feat', 'fix', 'chore', 'docs', 'test', 'perf', 'ops', 'refactor'];
const VALUE_OPTIONS = [
  'type',
  'base',
  'session',
  'message',
  'm',
  'stale-days',
  'wait-minutes',
  'paths',
  'goal',
  'next',
  'verify',
  'gate-token',
  'marker-token',
  'lock-token',
  'gate-id',
  'marker-id',
  'lock-id',
];
const DEFAULT_BASE = process.env.INSIGHT_WT_BASE ?? 'origin/main';
const SKIP_DEPENDENCY_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'coverage',
  'test-results',
  'playwright-report',
  'output',
]);
const PORT_RANGE_START = 3300;
const PORT_RANGE_SIZE = 600;
const ENV_FILES = ['.env.local', '.env.vercel.local', '.env.x402-testnet'];
const NESTED_INSTALLS = (
  process.env.INSIGHT_WT_NESTED_INSTALLS ?? 'verifier/node_modules,sdk/node_modules'
)
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);
const BRANCH_PATTERN = /^wt\/[a-z]+-/;
const LOCK_TTL_MS = 10 * 60 * 1000;
const LOCK_WAIT_MS = 120 * 1000;
const CLAIM_STALE_MS = 6 * 60 * 60 * 1000;
// Declared before the CLI dispatch: cleanup/create/claim execute synchronously
// and would otherwise hit the temporal dead zone for these later globals.
let mergedPrCache = null;
const claimLandingCache = new Map();
const HANDOFF_STALE_MS = 60 * 60 * 1000;
const CI_STUCK_MS = 20 * 60 * 1000;
const NO_PROGRESS_MS = 60 * 60 * 1000;
const TASK_DIR = 'insight-tasks';
const DEPS_STATE_FILE = '.worktree-deps.json';
const PRIMARY_DEPS_BASELINE = 'primary-deps.json';
const WORKTREE_EXCLUDES = [
  'node_modules',
  '.worktree.local',
  '.worktree-deps.json',
  '.handoff.local',
  '.next/',
  '*.tsbuildinfo',
  '.eslintcache',
];

const args = process.argv.slice(2);
const command = args[0];

main().catch((error) => {
  console.error(`\nworktree: ${error.message}`);
  if (process.env.INSIGHT_WT_DEBUG) console.error(error.stack);
  process.exit(1);
});

async function main() {
  switch (command) {
    case 'create':
      return createWorktree();
    case 'list':
      return printList();
    case 'status':
      return printStatus();
    case 'diagnose-local':
      return diagnoseLocalClaim();
    case 'cost':
      return printCost();
    case 'cache-cleanup':
      return cleanupDependencyCache();
    case 'queue':
      return printQueue();
    case 'remove':
      return removeWorktree();
    case 'prune':
      return pruneWorktrees();
    case 'cleanup':
      return cleanupBranches();
    case 'claim':
      return updateClaim();
    case 'lock-recover':
      return recoverLockGate();
    case 'release':
      return releaseClaim();
    case 'deps':
      return manageDependencies();
    case 'services':
      return printServices();
    case 'check':
      return checkTask();
    case 'handoff':
      return writeHandoffCommand();
    case 'resume':
      return resumeTask();
    case 'dev':
      return runDevServer();
    case 'e2e':
      return runE2E();
    case 'ship':
      return shipWorktree();
    case 'finish':
      return finishWorktree();
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      return printHelp();
    default:
      throw new Error(`unknown command "${command}" (try --help)`);
  }
}

// --- commands --------------------------------------------------------------

async function createWorktree() {
  const slug = normalizeSlug(positional(1));
  const type = option('type') ?? 'feat';
  const base = option('base') ?? DEFAULT_BASE;
  const session = sessionId();
  const install = flag('install');
  const noDepsRequested = flag('no-deps') || (type === 'docs' && !install);
  const skipFetch = flag('no-fetch');
  const override = flag('override');
  const paths = splitPaths(option('paths'));
  const goal = option('goal') ?? '';

  if (!TYPES.includes(type)) throw new Error(`--type must be one of: ${TYPES.join(', ')}`);
  if (flag('no-deps') && install)
    throw new Error('--no-deps and --install cannot be used together');

  const primary = primaryWorktree();
  const root = worktreeRoot();
  const branch = branchName(type, slug, session === 'local' ? null : session);
  const worktreePath = worktreePathFor(primary, slug, session);

  if (skipFetch) assertPinnedSha(base, '--no-fetch');
  if (!skipFetch) {
    await fetchOrigin({ freshForMs: 10_000 });
  }
  mergedPrHeads();
  const reservation = await withLock('create-reserve', async () => {
    releaseLandedClaims();
    const existingClaim = readClaims().find((claim) => claim.slug === slug);
    if (
      existingClaim?.branch &&
      existingClaim.branch !== branch &&
      (existsSync(existingClaim.worktree ?? '') || branchExists(existingClaim.branch))
    ) {
      throw new Error(
        `task "${slug}" is already assigned to ${existingClaim.branch} (${existingClaim.session}); resume that task instead of creating a second worktree.`
      );
    }
    const declaredPaths = paths.length ? paths : (existingClaim?.paths ?? []);
    const priorEnv = readWorktreeEnv(worktreePath);
    const noDeps = !install && (noDepsRequested || priorEnv.INSIGHT_WT_DEPS === 'docs');
    if (noDeps && !isDocumentationOnlyPaths(declaredPaths)) {
      throw new Error(
        'docs-only worktrees can claim only documentation paths (docs/**, Markdown files, README, AGENTS, CHANGELOG, CONTRIBUTING or LICENSE).'
      );
    }
    const alreadyExists = listWorktrees().some((worktree) => worktree.path === worktreePath);
    if (declaredPaths.length === 0 && !alreadyExists) {
      throw new Error(
        `create requires --paths so parallel tasks can be checked before work starts. ` +
          `Example: --paths "src/auth/**,src/api/auth.ts".`
      );
    }
    const conflicts = findClaimConflicts(slug, declaredPaths);
    const unique = findUniqueClaimConflicts(slug, declaredPaths);
    if (unique.length > 0) {
      throw new Error(
        `task "${slug}" touches an artifact that must be edited serially:\n${unique
          .map((claim) => `  - ${claim.slug} (${claim.session}) claims ${claim.paths.join(', ')}`)
          .join(
            '\n'
          )}\nMerge that task first (or release its claim), then start this one. There is no override for unique artifacts.`
      );
    }
    if (conflicts.length > 0) {
      const detail = conflicts
        .map((claim) => `  - ${claim.slug} (${claim.session}) claims ${claim.paths.join(', ')}`)
        .join('\n');
      if (!override) {
        throw new Error(
          `task "${slug}" touches paths already claimed:\n${detail}\nPick another slug/paths, coordinate, or pass --override.`
        );
      }
      console.warn(`worktree: --override set; continuing despite claimed paths:\n${detail}`);
    }
    if (dependencyPathsIn(declaredPaths).length > 0 && !install) {
      throw new Error(
        `task "${slug}" declares a dependency manifest (${dependencyPathsIn(declaredPaths).join(', ')}).\n` +
          'Shared (symlinked) node_modules must never be mutated: re-run create with --install, ' +
          'or create first and run `npm run wt -- deps ' +
          slug +
          ' --isolate` before editing the manifest.'
      );
    }

    const ports =
      priorEnv.INSIGHT_WT_PORT && priorEnv.INSIGHT_E2E_PORT
        ? { dev: Number(priorEnv.INSIGHT_WT_PORT), e2e: Number(priorEnv.INSIGHT_E2E_PORT) }
        : await allocatePorts(slug, root, worktreePath);
    const baseCommit = resolveCommit(base);
    const state = ensureWorktree({ branch, worktreePath, baseCommit });
    try {
      writeWorktreeEnv(worktreePath, {
        name: slug,
        branch,
        base,
        session,
        dependencies: noDeps ? 'docs' : 'managed',
        devPort: ports.dev,
        e2ePort: ports.e2e,
      });
      writeClaim({ slug, branch, session, worktree: worktreePath, paths: declaredPaths, goal });
    } catch (error) {
      if (state.created) {
        try {
          git(['worktree', 'remove', '--force', worktreePath]);
        } catch {
          forceRemoveWorktree(worktreePath);
        }
        try {
          git(['branch', '-D', branch]);
        } catch {}
      }
      throw error;
    }
    return { baseCommit, state, ports, declaredPaths, noDeps };
  });

  const { baseCommit, state, ports, declaredPaths, noDeps } = reservation;
  try {
    recordPrimaryDepsBaseline(primary.path, slug);
    await setupWorktreeDependencies({
      primaryPath: primary.path,
      worktreePath,
      slug,
      install,
      noDeps,
    });
    writeDepsState(worktreePath, slug);
    if (!noDeps) linkEnvFiles(primary.path, worktreePath);
    excludeWorktreeArtifacts(worktreePath);
    installHooks(worktreePath);

    const prefix = commandPrefix();
    const devCommand = repoHasScript('wt:dev') ? 'npm run wt:dev' : `${prefix} dev`;
    const e2eCommand = repoHasScript('wt:e2e')
      ? 'npm run wt:e2e -- --project=chromium'
      : `${prefix} e2e -- --project=chromium`;
    console.log(`
Worktree ready${state.reused ? ' (reused existing branch)' : ''}
  path:     ${worktreePath}
  branch:   ${branch} (from ${base} @ ${baseCommit.slice(0, 8)})
  session:  ${session}
  deps:     ${dependencyState(worktreePath).label} (${formatSize(directorySizeKb(worktreePath))})
  ports:    dev=${ports.dev}  e2e=${ports.e2e}
  claim:    ${declaredPaths.join(', ')}

Work:
${
  noDeps
    ? `  cd ${shellQuote(worktreePath)}
  Review the claimed documentation files, then ship the task.
`
    : `  cd ${shellQuote(worktreePath)}
  ${devCommand}
  ${e2eCommand}
`
}

Handoff (write context before a long pause):
  ${prefix} handoff ${slug} --next "..."

Ship (commit + push + PR + auto-merge, returns immediately):
  ${prefix} ship ${slug} --message "feat: ..."

Wait for merge and clean up in the same session:
  ${prefix} ship ${slug} --message "feat: ..." --wait

Remove a finished task:
  ${prefix} remove ${slug} --delete-branch
`);
    return { worktreePath, branch, baseCommit };
  } catch (error) {
    if (state.created) {
      await withLock('create-rollback', async () => {
        // Never leave a half-built worktree behind when setup fails.
        try {
          git(['worktree', 'remove', '--force', worktreePath]);
        } catch {
          forceRemoveWorktree(worktreePath);
        }
        try {
          git(['branch', '-D', branch]);
        } catch {}
        removeClaim(slug);
      });
    }
    throw error;
  }
}

function printList() {
  const primary = primaryWorktree();
  const root = worktreeRoot();
  const rows = listWorktrees().map((worktree) => ({
    ...worktree,
    managed: worktree.path.startsWith(`${root}/`),
    dirty: countDirty(worktree.path),
    env: readWorktreeEnv(worktree.path),
  }));

  const header = ['NAME', 'BRANCH', 'SESSION', 'DIRTY', 'DEV', 'E2E', 'PATH'];
  const body = rows.map((row) => {
    const name = row.managed ? row.path.slice(root.length + 1) : '(external)';
    return [
      row.path === primary.path ? `${name} *` : name,
      row.branch,
      row.env.INSIGHT_WT_SESSION ?? '-',
      String(row.dirty),
      row.env.INSIGHT_WT_PORT ?? '-',
      row.env.INSIGHT_E2E_PORT ?? '-',
      row.path,
    ];
  });

  const widths = header.map((column, index) =>
    Math.max(column.length, ...body.map((row) => row[index].length))
  );
  const format = (row) => row.map((cell, index) => cell.padEnd(widths[index])).join('  ');
  console.log(format(header));
  console.log(widths.map((width) => '-'.repeat(width)).join('  '));
  body.forEach((row) => console.log(format(row)));
  console.log(`\n* primary checkout; managed worktrees live under ${root}`);
}

// `git worktree remove` can report success while a nested mount, a running
// process or a sandbox denial leaves the directory behind. Removing the
// registration and then printing "removed" hides a multi-GB orphan, so verify
// the directory is actually gone before deleting the branch or releasing rim.
function assertWorktreeDirectoryGone(worktreePath) {
  if (!existsSync(worktreePath)) return;
  const size = formatSize(directorySizeKb(worktreePath));
  throw new Error(
    `worktree directory still exists after removal: ${worktreePath} (${size}).\n` +
      'It is an orphan (git no longer tracks it), so the branch and claim were kept.\n' +
      `Inspect and delete it manually, then rerun: ${commandPrefix()} remove ${basename(worktreePath)}`
  );
}

async function removeWorktree() {
  const slug = normalizeSlug(positional(1));
  const force = flag('force');
  const deleteBranch = flag('delete-branch');

  return withLock('remove', async () => {
    const worktreePath = resolveWorktreePath(slug);
    const registered = listWorktrees().find((worktree) => worktree.path === worktreePath);

    if (!registered) {
      const env = readWorktreeEnv(worktreePath);
      if (existsSync(worktreePath)) {
        rmSync(worktreePath, { recursive: true, force: true });
        assertWorktreeDirectoryGone(worktreePath);
        console.log(`worktree: removed stale directory ${worktreePath}`);
      } else {
        console.log(`worktree: ${worktreePath} is already gone`);
      }
      if (deleteBranch) {
        const branch = env.INSIGHT_WT_BRANCH ?? `wt/${option('type') ?? 'feat'}-${slug}`;
        deleteAgentBranch(branch);
      }
      removeClaim(slug);
      return;
    }

    const dirty = countDirty(worktreePath);
    if (dirty > 0 && !force) {
      throw new Error(
        `${worktreePath} has ${dirty} uncommitted path(s); commit or discard them, or pass --force`
      );
    }

    const branch = git(['-C', worktreePath, 'branch', '--show-current']).trim();
    try {
      git(['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath]);
    } catch (error) {
      // `git worktree remove` can fail on hook sandboxes; --force may delete the
      // directory directly, but never when the caller did not ask for it.
      if (!force) throw error;
      forceRemoveWorktree(worktreePath);
    }

    // Never report success while a multi-GB directory is still on disk. Keep
    // the branch and claim so the task can be recovered.
    assertWorktreeDirectoryGone(worktreePath);
    if (deleteBranch && branch) deleteAgentBranch(branch);
    removeClaim(slug);

    console.log(`worktree: removed ${worktreePath}`);
  });
}

// Last-resort removal: delete the checkout, prune stale registrations, and only
// then let the caller delete the branch. Never touches the primary checkout.
function forceRemoveWorktree(worktreePath) {
  if (canonicalPath(worktreePath) === canonicalPath(primaryWorktree().path)) {
    throw new Error('refusing to remove the primary checkout');
  }
  rmSync(worktreePath, { recursive: true, force: true });
  try {
    git(['worktree', 'prune']);
  } catch {
    // prune is best effort
  }
}

function deleteAgentBranch(branch) {
  try {
    git(['branch', '-D', branch]);
    console.log(`worktree: deleted branch ${branch}`);
  } catch {
    console.warn(
      `worktree: branch ${branch} was not deleted (already gone or checked out elsewhere)`
    );
  }
}

function pruneWorktrees() {
  const output = git(['worktree', 'prune', '--verbose']).trim();
  console.log(output || 'worktree: nothing to prune');
}

async function cleanupBranches() {
  const apply = flag('apply');
  const reportAll = flag('report-all');
  const staleDays = Number(option('stale-days') ?? 14);
  const minAgeMs = staleDays * 24 * 60 * 60 * 1000;

  if (!skipFetchEnabled()) {
    await withNamedLock('git-fetch', 'fetch-origin', async () =>
      gitNetwork(['fetch', 'origin', '--prune'])
    );
  }
  mergedPrHeads();

  return withLock(`cleanup${apply ? '-apply' : '-dry'}`, async () => {
    const mergedPrs = fetchMergedPrHeads();
    const inUse = new Map(listWorktrees().map((worktree) => [worktree.branch, worktree.path]));
    const head = option('base') ?? DEFAULT_BASE;

    const all = readBranchRefs().filter((branch) => branch.ageMs >= minAgeMs);
    const agentBranches = all.filter((branch) => BRANCH_PATTERN.test(branch.name));

    console.log(
      `Agent branches older than ${staleDays} days (${apply ? 'apply' : 'dry run'}, base ${head}):`
    );
    if (agentBranches.length === 0) {
      console.log('  (none)');
    }
    let deleted = 0;
    for (const branch of agentBranches) {
      const worktree = inUse.get(branch.name) ?? null;
      const verdict = worktree
        ? { merged: false, reason: 'checked-out-in-worktree' }
        : classifyBranch(branch.name, head, mergedPrs);
      console.log(
        `  ${verdict.merged ? '·' : '!'} ${branch.name}  ${branch.date}  ${verdict.reason}${verdict.merged ? '' : ` (ahead ${verdict.ahead ?? '?'})`}`
      );
      if (verdict.merged && worktree) {
        console.log('    kept: branch is checked out in a worktree');
        continue;
      }
      if (worktree) continue;
      if (!verdict.merged) {
        console.log(
          '    kept: content differs from main and no merged PR was found; never deleted automatically'
        );
        continue;
      }
      if (apply) {
        git(['branch', '-D', branch.name]);
        console.log(`    deleted ${branch.name} (${verdict.reason})`);
        deleted += 1;
      }
    }

    // Hand-named branches (perf/*, feat/*, dependabot/*) are never auto-deleted.
    const handNamed = all
      .filter(
        (branch) => !BRANCH_PATTERN.test(branch.name) && !['main', 'master'].includes(branch.name)
      )
      .slice(0, reportAll ? undefined : 15);
    if (handNamed.length > 0) {
      console.log(`\nHand-named branches (report only, ${apply ? 'never deleted' : 'dry run'}):`);
      for (const branch of handNamed) {
        const verdict = classifyBranch(branch.name, head, mergedPrs);
        const hint = verdict.merged
          ? `safe: git branch -d ${branch.name}`
          : `verify: gh pr list --head ${branch.name} --state merged`;
        console.log(
          `  ${verdict.merged ? '·' : '!'} ${branch.name}  ${branch.date}  ${verdict.reason}  ${hint}`
        );
      }
      console.log('  These need a human decision; cleanup never deletes them.');
    }

    // Release claims whose work already landed, even when the worktree still
    // exists. A merged PR must not keep the paths locked until the claim ages
    // out; the worktree itself is removed separately.
    const landedClaims = readClaims()
      .map((claim) => ({ claim, reason: claimLandingReason(claim, mergedPrs) }))
      .filter(({ reason }) => reason);
    if (landedClaims.length > 0) {
      console.log('\nReclaimable task claims (work already on main):');
      for (const { claim, reason } of landedClaims) {
        console.log(
          `  ${claim.slug}  ${claim.session}  ${reason}  ${claim.paths?.join(', ') ?? '(no paths)'}`
        );
        if (existsSync(claim.worktree ?? '')) {
          console.log('    worktree still exists; run `npm run wt -- remove` to free disk');
        }
        if (apply) removeClaim(claim.slug);
      }
      if (apply) console.log('  released reclaimable claims');
      else console.log('  Run with --apply to release them.');
    }

    // A directory under the managed root that git does not list as a worktree is
    // an orphan left by a failed remove. It is invisible to every other report
    // and can hold a multi-GB node_modules.
    const root = worktreeRoot();
    const registered = new Set(listWorktrees().map((worktree) => realpathSync(worktree.path)));
    const prefix = `${basename(primaryWorktree().path)}-`;
    const orphans = [];
    if (existsSync(root)) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
        const candidate = join(root, entry.name);
        if (registered.has(realpathSync(candidate))) continue;
        orphans.push(candidate);
      }
    }
    if (orphans.length > 0) {
      console.log('\nOrphan directories (not registered as worktrees):');
      for (const orphan of orphans) {
        console.log(`  ! ${orphan}  ${formatSize(directorySizeKb(orphan))}`);
        if (apply) {
          rmSync(orphan, { recursive: true, force: true });
          if (existsSync(orphan)) {
            console.warn(
              `  ! could not fully remove ${orphan}; it still exists - inspect it manually`
            );
          } else {
            console.log('    removed');
          }
        }
      }
      if (!apply) console.log('  Run with --apply to delete them.');
    }

    if (!apply) console.log('\nRun with --apply to delete merged wt/* branches only.');
    else console.log(`\ncleanup: deleted ${deleted} agent branch(es)`);
  });
}

// A branch is safe to delete only when main provably holds its content:
//  1. its tip is an ancestor of main (merge/fast-forward), or
//  2. it has no unique commits, or
//  3. its tree is byte-identical to main, or
//  4. GitHub reports a merged PR for that head ref whose merge happened after
//     the branch tip (rebase merges rewrite SHAs, so ancestry cannot prove it).
// Anything else is reported as unmerged and never deleted.
function classifyBranch(name, head, mergedPrs) {
  if (isAncestorOf(name, head)) return { merged: true, reason: 'merged-into-main' };
  const ahead = commitsAhead(name, head);
  if (ahead === 0) return { merged: true, reason: 'no-unique-commits' };
  if (treesEqual(name, head)) return { merged: true, reason: 'content-identical-to-main' };
  const mergedAt = mergedPrs.get(name);
  if (mergedAt) {
    // A re-created branch reuses the same name. Its tip is newer than the old
    // PR's merge time, so a stale merged-PR entry must not delete new work.
    const tipEpoch = branchTipEpoch(name);
    if (Number.isFinite(tipEpoch) && tipEpoch <= Date.parse(mergedAt) + 5000) {
      return { merged: true, reason: 'pr-merged', ahead };
    }
  }
  return { merged: false, reason: 'unmerged', ahead };
}

function branchTipEpoch(name) {
  try {
    return Number(git(['log', '-1', '--format=%ct', name]).trim()) * 1000;
  } catch {
    return Number.NaN;
  }
}

function readBranchRefs() {
  return git([
    'for-each-ref',
    'refs/heads',
    '--format=%(refname:short)|%(committerdate:iso8601)|%(committerdate:unix)',
  ])
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, date, unix] = line.split('|');
      return { name, date, ageMs: Date.now() - Number(unix) * 1000 };
    });
}

function isAncestorOf(name, head) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', name, head], {
      cwd: primaryWorktree().path,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function commitsAhead(name, head) {
  try {
    return Number(git(['rev-list', '--count', `${head}..${name}`]).trim());
  } catch {
    return Number.NaN;
  }
}

function treesEqual(name, head) {
  try {
    execFileSync('git', ['diff', '--quiet', '--no-ext-diff', head, name], {
      cwd: primaryWorktree().path,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function fetchMergedPrHeads() {
  try {
    const json = ghExecFileSync(
      ['pr', 'list', '--state', 'merged', '--json', 'headRefName,mergedAt', '--limit', '300'],
      { cwd: primaryWorktree().path, encoding: 'utf8' }
    );
    return new Map(
      JSON.parse(json)
        .filter((pull) => pull.headRefName && pull.mergedAt)
        .map((pull) => [pull.headRefName, pull.mergedAt])
    );
  } catch {
    console.warn(
      'worktree: gh is unavailable; rebase-merged branches are detected by tree comparison only'
    );
    return new Map();
  }
}

async function updateClaim() {
  const slug = normalizeSlug(positional(1));
  return withLock('claim', async () => {
    const current = readClaims().find((claim) => claim.slug === slug);
    if (!current) throw new Error(`no claim for "${slug}"; run create first`);
    releaseLandedClaims({ excludeSlug: slug });
    const paths = option('paths') ? splitPaths(option('paths')) : (current.paths ?? []);
    const conflicts = findClaimConflicts(slug, paths);
    const unique = findUniqueClaimConflicts(slug, paths);
    if (unique.length > 0) {
      throw new Error(
        `paths include a serial artifact owned by another task:\n${unique
          .map((claim) => `  - ${claim.slug} (${claim.session}) ${claim.paths.join(', ')}`)
          .join('\n')}\nMerge that task first; unique artifacts cannot be overridden.`
      );
    }
    if (conflicts.length > 0 && !flag('override')) {
      throw new Error(
        `paths overlap other tasks:\n${conflicts
          .map((claim) => `  - ${claim.slug} (${claim.session}) ${claim.paths.join(', ')}`)
          .join('\n')}`
      );
    }
    if (dependencyPathsIn(paths).length > 0 && current.worktree) {
      assertDependencyIsolation(current.worktree, `claim ${slug}`, {
        allowSymlink: flag('shared-deps'),
      });
    }
    const claim = writeClaim({
      slug,
      branch: current.branch,
      session: current.session,
      worktree: current.worktree,
      paths,
      goal: option('goal') ?? current.goal,
    });
    console.log(`claim updated: ${claim.slug} -> ${claim.paths.join(', ') || '(no paths)'}`);
  });
}

async function releaseClaim() {
  const slug = normalizeSlug(positional(1));
  return withLock('release', async () => {
    removeClaim(slug);
    console.log(`claim released: ${slug}`);
  });
}

async function writeHandoffCommand() {
  const slug = normalizeSlug(positional(1));
  return withLock('handoff', async () => {
    const worktreePath = resolveWorktreePath(slug);
    if (!existsSync(worktreePath)) throw new Error(`no worktree for "${slug}"`);
    const env = readWorktreeEnv(worktreePath);
    const claim = readClaims().find((item) => item.slug === slug) ?? {};
    const files = git(['-C', worktreePath, 'status', '--porcelain'])
      .split('\n')
      .filter(Boolean)
      .slice(0, 20)
      .map((line) => line.slice(3))
      .join(', ');
    writeHandoff(worktreePath, {
      slug,
      branch: env.INSIGHT_WT_BRANCH ?? '',
      session: env.INSIGHT_WT_SESSION ?? sessionId(),
      goal: option('goal') ?? claim.goal ?? '',
      next: option('next') ?? '',
      verify: option('verify') ?? 'npm run typecheck:fast && npm run lint',
      status: flag('blocked') ? 'blocked' : 'in-progress',
      files,
    });
    console.log(`handoff written: ${handoffPath(worktreePath)}`);
    process.stdout.write(readFileSync(handoffPath(worktreePath), 'utf8'));
  });
}

function resumeTask() {
  const slug = normalizeSlug(positional(1));
  const worktreePath = resolveWorktreePath(slug);
  if (!existsSync(worktreePath)) throw new Error(`no worktree for "${slug}"`);
  const env = readWorktreeEnv(worktreePath);
  const claim = readClaims().find((item) => item.slug === slug) ?? {};
  const handoff = readHandoff(worktreePath) ?? {};
  const branch = env.INSIGHT_WT_BRANCH ?? claim.branch ?? '';
  const base = option('base') ?? env.INSIGHT_WT_BASE ?? DEFAULT_BASE;
  const dirty = git(['-C', worktreePath, 'status', '--porcelain']).split('\n').filter(Boolean);
  const ahead = branch ? commitsAhead(branch, base) : Number.NaN;
  const last = git(['-C', worktreePath, 'log', '--oneline', '-1']).trim();
  const deps = dependencyState(worktreePath);

  console.log(`
Task:      ${slug}
Path:      ${worktreePath}
Branch:    ${branch} (ahead of ${base} by ${Number.isNaN(ahead) ? '?' : ahead})
Session:   ${env.INSIGHT_WT_SESSION ?? claim.session ?? '-'}
Ports:     dev=${env.INSIGHT_WT_PORT ?? '-'}  e2e=${env.INSIGHT_E2E_PORT ?? '-'}
Deps:      ${deps.label}${deps.compatible ? '' : ` - ${deps.reason}`}
Goal:      ${handoff.goal || claim.goal || '(not recorded)'}
Status:    ${handoff.status ?? 'unknown'}
Next:      ${handoff.next || '(not recorded)'}
Verify:    ${handoff.verify || '(not recorded)'}
Last:      ${last}
Dirty:     ${dirty.length} path(s)${
    dirty.length
      ? `\n${dirty
          .slice(0, 10)
          .map((line) => `           ${line}`)
          .join('\n')}`
      : ''
  }
${
  deps.compatible
    ? ''
    : `\nWARNING: ${deps.label} - ${deps.reason}.\nRun \`${commandPrefix()} deps ${slug} --isolate\` before typecheck, lint or ship.\n`
}

Continue:
  cd ${shellQuote(worktreePath)}
  git status
  ${commandPrefix()} handoff ${slug} --next "..." --verify "..."
  ${commandPrefix()} ship ${slug} --message "..."
`);
}

function printStatus() {
  const root = worktreeRoot();
  const worktrees = listWorktrees().map((worktree) => ({
    ...worktree,
    env: readWorktreeEnv(worktree.path),
    handoff: readHandoff(worktree.path),
    dirty: countDirty(worktree.path),
    deps: dependencyReport(worktree.path),
    disk: directorySizeKb(worktree.path),
    base: worktreeBase(worktree.path),
    managed: worktree.path.startsWith(`${root}/`),
  }));
  const claims = readClaims();
  const prs = fetchOpenPrs();
  const prByBranch = new Map(prs.map((pull) => [pull.headRefName, pull]));
  const mergedPrs = mergedPrHeads();

  const rows = [];
  for (const worktree of worktrees.filter((item) => item.managed)) {
    const task =
      worktree.env.INSIGHT_WT_NAME ?? worktree.path.slice(root.length + 1) ?? '(unnamed)';
    const pull = prByBranch.get(worktree.branch) ?? null;
    const claim = claims.find((item) => item.slug === task) ?? null;
    const stage = taskStage({
      worktree,
      pull,
      mergedAt: mergedPrs.get(worktree.branch),
      handoff: worktree.handoff,
      dirty: worktree.dirty,
      task,
    });
    rows.push({
      task,
      branch: worktree.branch,
      session: worktree.env.INSIGHT_WT_SESSION ?? claim?.session ?? '-',
      dirty: worktree.dirty,
      port: worktree.env.INSIGHT_WT_PORT ?? '-',
      deps: worktree.deps.label,
      disk: formatSize(worktree.disk),
      pr: pull ? `#${pull.number}` : '-',
      ci: pull ? ciSummary(pull.statusCheckRollup) : '-',
      stage: `${stage.alert ? '!' : ''}${stage.stage}`,
      stuck: stage.startedAt ? ageLabel(new Date(stage.startedAt).toISOString()) : '-',
      next: stage.next,
      path: worktree.path,
    });
  }
  // Claims whose worktree disappeared (killed session, manual rm).
  for (const claim of claims.filter(
    (item) => !worktrees.some((worktree) => worktree.env.INSIGHT_WT_NAME === item.slug)
  )) {
    const stale = claimIsStale(claim);
    rows.push({
      task: claim.slug,
      branch: claim.branch,
      session: claim.session,
      dirty: '-',
      port: '-',
      deps: '-',
      disk: '-',
      pr: prByBranch.get(claim.branch) ? `#${prByBranch.get(claim.branch).number}` : '-',
      ci: '-',
      stage: stale ? '!claim-orphaned' : 'creating',
      stuck: ageLabel(claim.updatedAt),
      next: stale
        ? `npm run wt -- cleanup --apply   # or create ${claim.slug} to rebuild`
        : `npm run wt -- create ${claim.slug}   # finish setup`,
      path: claim.worktree || '(not created)',
    });
  }

  if (rows.length === 0) {
    console.log('status: no managed tasks');
    return;
  }
  const header = [
    'TASK',
    'BRANCH',
    'SESSION',
    'DIRTY',
    'PORT',
    'DEPS',
    'DISK',
    'PR',
    'CI',
    'STAGE',
    'STUCK',
    'NEXT',
    'PATH',
  ];
  const body = rows.map((row) => [
    row.task,
    row.branch,
    row.session,
    String(row.dirty),
    row.port,
    row.deps,
    row.disk,
    row.pr,
    row.ci,
    row.stage,
    row.stuck,
    row.next,
    row.path,
  ]);
  const widths = header.map((column, index) =>
    Math.max(column.length, ...body.map((row) => row[index].length))
  );
  const format = (row) => row.map((cell, index) => cell.padEnd(widths[index])).join('  ');
  console.log(format(header));
  console.log(widths.map((width) => '-'.repeat(width)).join('  '));
  body.forEach((row) => console.log(format(row)));
  console.log(`
STUCK = time spent in the current stage. A leading "!" means act now:
  working      dirty files, progress within the last hour
  stalled      dirty files, no file change for over an hour -> run NEXT
  not-shipped  clean, no PR yet -> ship it
  ci-pending   checks still running
  ci-stuck     checks have not settled for over 20 min -> inspect the run / rerun an infra flake
  ci-red       at least one check failed -> fix, commit, push
  conflict     PR is DIRTY -> rebase this branch in this worktree
  behind       strict checks require a fresh base -> rerun NEXT for this task only
  blocked      handoff says blocked -> read .handoff.local
  claim-orphaned / creating: no worktree is attached to the claim

DEPS = where node_modules comes from:
  shared            valid symlink to the primary checkout or a matching shared cache
  shared-mismatch!  shared tree does not match this branch -> deps <task> --isolate
  isolated          real install in this worktree (owned by this task)
  isolated-broken!  real install does not match the lockfile -> npm ci here
  missing!          no node_modules -> deps <task> --isolate
DISK = logical checkout size; shared symlinks are not counted twice. APFS clones may share physical blocks.
`);
}

function diagnoseLocalClaim() {
  if (args.length !== 2) {
    throw new Error('usage: diagnose-local <slug>');
  }
  const slug = normalizeSlug(args[1]);
  const claim = readClaims().find((candidate) => candidate.slug === slug);
  if (!claim) throw new Error(`no local claim found for "${slug}"`);
  if (typeof claim.worktree !== 'string' || claim.worktree.length === 0) {
    throw new Error(`claim "${slug}" has no recorded worktree path`);
  }

  const expectedPath = canonicalPath(claim.worktree);
  const managedRoot = worktreeRoot();
  const worktree = listWorktrees().find(
    (candidate) =>
      candidate.branch === claim.branch &&
      candidate.path === expectedPath &&
      candidate.path.startsWith(`${managedRoot}/`)
  );
  if (!worktree) {
    throw new Error(`claim "${slug}" does not match an attached managed local worktree`);
  }

  const gitOptions = {
    env: {
      ...process.env,
      GIT_NO_LAZY_FETCH: '1',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
    },
    maxBuffer: 4 * 1024 * 1024,
  };
  const head = execFileSync('git', ['-C', worktree.path, 'rev-parse', 'HEAD'], {
    ...gitOptions,
    encoding: 'utf8',
  }).trim();
  const branch = execFileSync('git', ['-C', worktree.path, 'branch', '--show-current'], {
    ...gitOptions,
    encoding: 'utf8',
  }).trim();
  const status = execFileSync(
    'git',
    ['-C', worktree.path, 'status', '--porcelain=v1', '-uall', '-z'],
    gitOptions
  );
  const report = buildLocalClaimDiagnostic({
    claim,
    worktree: worktree.path,
    head,
    branch,
    dirtyPaths: parsePorcelainStatus(status),
    observedAt: new Date().toISOString(),
  });
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

// Disk and dependency attribution: answer "how much space does parallel work
// use, and is anyone running an isolated install?" without walking the whole
// filesystem by hand. Shared symlinks are counted once (under the primary
// checkout), never once per consumer.
function printCost() {
  const root = worktreeRoot();
  const primaryPath = primaryWorktree().path;
  const rows = [];
  for (const worktree of listWorktrees()) {
    if (!worktree.path.startsWith(`${root}/`)) continue;
    const env = readWorktreeEnv(worktree.path);
    rows.push({
      task: env.INSIGHT_WT_NAME ?? worktree.path.slice(root.length + 1),
      path: worktree.path,
      deps: dependencyReport(worktree.path),
      size: directorySizeKb(worktree.path),
    });
  }

  const primaryModules = join(primaryPath, 'node_modules');
  const primarySize = directorySizeKb(primaryModules);
  const cachePath = join(taskDir(), 'deps-cache');
  const cacheRoot = canonicalPath(cachePath);
  const cacheSize = directorySizeKb(cacheRoot);
  const dependencyEntries = rows.flatMap((row) => [row.deps, ...row.deps.nested]);
  const primaryConsumers = new Set(
    dependencyEntries
      .filter((state) => state.mode === 'shared' && state.source === canonicalPath(primaryModules))
      .map((state) => state.task)
  );
  const cacheConsumers = new Set(
    dependencyEntries
      .filter((state) => state.mode === 'shared' && state.source?.startsWith(`${cacheRoot}/`))
      .map((state) => state.task)
  );
  const isolated = rows.flatMap((row) =>
    [row.deps, ...row.deps.nested]
      .filter((state) => state.mode === 'isolated')
      .map((state) => ({ task: row.task, directory: state.directory }))
  );
  const isolatedBytes = rows.reduce((total, row) => {
    const states = [row.deps, ...row.deps.nested];
    return (
      total +
      states.reduce((bytes, state) => {
        if (state.mode !== 'isolated') return bytes;
        return (
          bytes +
          directorySizeKb(
            join(
              row.path,
              state.directory === '.' ? 'node_modules' : `${state.directory}/node_modules`
            )
          )
        );
      }, 0)
    );
  }, 0);
  const worktreeBytes = rows.reduce((total, row) => total + row.size, 0);
  const primaryState = primaryDepsStatus(primaryPath);

  const header = ['TASK', 'DEPS', 'DISK', 'SOURCE'];
  const body = rows.map((row) => [
    row.task,
    row.deps.label,
    formatSize(row.size),
    [
      row.deps.mode === 'shared'
        ? `shared ${row.deps.source ?? '(unknown)'}`
        : row.deps.mode === 'docs-tools'
          ? `formatting tools ${row.deps.source ?? '(unknown)'}`
          : row.deps.mode === 'isolated'
            ? 'this worktree'
            : '(none)',
      row.deps.nested.length
        ? `nested ${row.deps.nested.map((state) => state.mode).join(',')}`
        : '',
    ]
      .filter(Boolean)
      .join('; '),
  ]);
  const widths = header.map((column, index) =>
    Math.max(column.length, ...body.map((row) => row[index].length))
  );
  const format = (row) => row.map((cell, index) => cell.padEnd(widths[index])).join('  ');
  console.log(format(header));
  console.log(widths.map((width) => '-'.repeat(width)).join('  '));
  body.forEach((row) => console.log(format(row)));

  console.log(`
Summary
  Primary deps:      ${formatSize(primarySize)} at ${primaryModules}
  Shared dep cache:  ${formatSize(cacheSize)} at ${cachePath}
  Primary status:    ${primaryState.changed ? `CHANGED - ${primaryState.detail}` : primaryState.detail}
  Task checkouts:    ${formatSize(worktreeBytes)} across ${rows.length} worktree(s)
  Isolated installs: ${formatSize(isolatedBytes)} across ${isolated.length} dependency tree(s)${
    isolated.length
      ? ` (${isolated.map((item) => `${item.task}:${item.directory}`).join(', ')})`
      : ''
  }
  Primary consumers: ${primaryConsumers.size} task(s)
  Cache consumers:   ${cacheConsumers.size} task(s) share lockfile-keyed dependency trees
  Total reported:    ${formatSize(primarySize + cacheSize + worktreeBytes)} (primary + cache + task checkouts)
  Note:             Copy-on-write workspace clones may use less physical space than their logical size.
`);
  if (primaryState.changed) {
    console.log(
      `  action: ${primaryState.detail}; inspect \`git -C ${primaryPath} status\` before trusting builds.\n`
    );
  }
}

async function cleanupDependencyCache() {
  const apply = flag('apply');
  const staleDays = Number(option('stale-days') ?? 14);
  if (!Number.isFinite(staleDays) || staleDays < 0) {
    throw new Error('--stale-days must be a non-negative number');
  }
  const cacheParent = join(taskDir(), 'deps-cache');
  if (!existsSync(cacheParent)) {
    console.log('dependency cache: empty');
    return;
  }
  const entries = readdirSync(cacheParent, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && /^(root|[a-f0-9]{8})-[a-f0-9]{16}$/.test(entry.name)
  );
  if (entries.length === 0) {
    console.log('dependency cache: no complete cache entries');
    return;
  }

  console.log(
    `Dependency cache cleanup (${apply ? 'apply' : 'dry run'}, unused for ${staleDays}+ days):`
  );
  for (const entry of entries) {
    const cacheRoot = join(cacheParent, entry.name);
    await withNamedLock(`deps-${entry.name}`, 'dependency-cache-cleanup', async () => {
      const cacheModules = join(cacheRoot, 'node_modules');
      const linkedBy = cacheLinkedWorktrees(cacheModules);
      let createdAt = null;
      try {
        createdAt = Date.parse(
          JSON.parse(readFileSync(join(cacheRoot, '.worktree-deps-cache.json'), 'utf8')).createdAt
        );
      } catch {
        try {
          createdAt = statSync(cacheRoot).mtimeMs;
        } catch {
          createdAt = null;
        }
      }
      const ageMs = createdAt === null ? null : Date.now() - createdAt;
      if (linkedBy.length > 0) {
        console.log(`  kept ${entry.name}: used by ${linkedBy.join(', ')}`);
        return;
      }
      if (!Number.isFinite(ageMs) || ageMs < staleDays * 24 * 60 * 60 * 1000) {
        console.log(`  kept ${entry.name}: recently used or age is unknown`);
        return;
      }
      console.log(
        `  ${apply ? 'removed' : 'eligible'} ${entry.name} (${formatSize(directorySizeKb(cacheRoot))})`
      );
      if (apply) rmSync(cacheRoot, { recursive: true, force: true });
    });
  }
  if (!apply) console.log('Run with --apply to remove eligible unreferenced entries.');
}

function cacheLinkedWorktrees(cacheModules) {
  const expected = canonicalPath(cacheModules);
  return listWorktrees()
    .filter((worktree) =>
      sharedNodeModulesDirs(worktree.path).some((relativeDir) => {
        try {
          return realpathSync(join(worktree.path, relativeDir, 'node_modules')) === expected;
        } catch {
          return false;
        }
      })
    )
    .map((worktree) => readWorktreeEnv(worktree.path).INSIGHT_WT_NAME ?? basename(worktree.path));
}

// Classify a task by the step it is stuck on and how long it has been there.
// Timestamps come from the PR/check/handoff, so "stuck" is observable without
// reading the agent's chat log.
function taskStage({ worktree, pull, mergedAt, handoff, dirty, task }) {
  if (!pull && mergedAt) {
    return {
      stage: 'merged-cleanup',
      startedAt: parseTime(mergedAt),
      next: `${commandPrefix()} finish ${task}`,
      alert: false,
    };
  }
  if (handoff?.status === 'blocked') {
    return {
      stage: 'blocked',
      startedAt: parseTime(handoff.updatedAt),
      next: handoff.next || 'read .handoff.local',
      alert: true,
    };
  }
  if (pull) {
    if (pull.state === 'MERGED') {
      return {
        stage: 'merged',
        startedAt: parseTime(pull.updatedAt),
        next: 'cleanup',
        alert: false,
      };
    }
    if (pull.mergeStateStatus === 'DIRTY') {
      return {
        stage: 'conflict',
        startedAt: parseTime(pull.updatedAt),
        next: `rebase this branch: git -C ${worktree.path} rebase ${worktree.base}`,
        alert: true,
      };
    }
    if (pull.mergeStateStatus === 'BEHIND' && requiresUpToDate()) {
      const ship = shipCommandFor(task, pull.title);
      return {
        stage: 'behind',
        startedAt: parseTime(pull.updatedAt),
        next:
          dirty === 0
            ? `${ship}   # sync latest main and refresh checks`
            : `review the ${dirty} local change(s), then run ${ship} to sync latest main and refresh checks`,
        alert: true,
      };
    }
    const ci = ciDetail(pull.statusCheckRollup);
    if (ci.failed) {
      return {
        stage: 'ci-red',
        startedAt: ci.at ?? parseTime(pull.updatedAt),
        next: 'fix failing checks in this worktree, commit, push',
        alert: true,
      };
    }
    if (ci.pending) {
      const startedAt = ci.at ?? parseTime(pull.createdAt);
      const stuck = startedAt && Date.now() - startedAt > CI_STUCK_MS;
      return {
        stage: stuck ? 'ci-stuck' : 'ci-pending',
        startedAt,
        next: stuck
          ? 'CI has not settled for 20+ min: inspect the run, rerun infrastructure failures'
          : 'wait for CI (auto-merge is enabled)',
        alert: Boolean(stuck),
      };
    }
    return {
      stage: 'ready',
      startedAt: parseTime(pull.updatedAt),
      next: 'auto-merge takes it',
      alert: false,
    };
  }
  if (dirty > 0) {
    const startedAt = newestActivity(worktree.path);
    const stalled = startedAt && Date.now() - startedAt > NO_PROGRESS_MS;
    return {
      stage: stalled ? 'stalled' : 'working',
      startedAt,
      next: stalled
        ? `resume and finish: ${commandPrefix()} resume ${task}`
        : `record a handoff: ${commandPrefix()} handoff ${task} --next "..."`,
      alert: Boolean(stalled),
    };
  }
  return {
    stage: 'not-shipped',
    startedAt: lastCommitTime(worktree.path),
    next: `${commandPrefix()} ship ${task} --message "..."`,
    alert: false,
  };
}

function shipCommandFor(task, message) {
  return `${commandPrefix()} ship ${task} --message ${shellQuote(message || `chore: ${task}`)}`;
}

function parseTime(value) {
  const time = Date.parse(value ?? '');
  return Number.isNaN(time) ? null : time;
}

function newestActivity(worktreePath) {
  const times = [];
  const commit = lastCommitTime(worktreePath);
  if (commit) times.push(commit);
  try {
    const status = execFileSync('git', ['-C', worktreePath, 'status', '--porcelain'], {
      encoding: 'utf8',
    });
    for (const line of status.split('\n').filter(Boolean).slice(0, 30)) {
      const file = line
        .slice(3)
        .trim()
        .replace(/^.* -> /, '');
      try {
        times.push(statSync(join(worktreePath, file)).mtimeMs);
      } catch {
        // deleted files have no mtime
      }
    }
  } catch {
    // not a git worktree
  }
  return times.length ? Math.max(...times) : null;
}

function lastCommitTime(worktreePath) {
  try {
    const iso = execFileSync('git', ['-C', worktreePath, 'log', '-1', '--format=%cI'], {
      encoding: 'utf8',
    }).trim();
    return parseTime(iso);
  } catch {
    return null;
  }
}

function ciDetail(rollup) {
  if (!Array.isArray(rollup)) return { failed: false, pending: false, at: null };
  const failed = new Set(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'STARTUP_FAILURE']);
  const outstanding = new Set([
    'PENDING',
    'IN_PROGRESS',
    'QUEUED',
    'EXPECTED',
    'WAITING',
    'REQUESTED',
  ]);
  let sawFailure = false;
  let sawPending = false;
  let earliestFailure = null;
  let earliestPending = null;
  for (const check of rollup) {
    const conclusion = String(check.conclusion ?? '').toUpperCase();
    const state = String(check.state ?? '').toUpperCase();
    const status = String(check.status ?? '').toUpperCase();
    if (failed.has(conclusion) || failed.has(state)) {
      sawFailure = true;
      earliestFailure = earliest(earliestFailure, parseTime(check.completedAt ?? check.startedAt));
    } else if (outstanding.has(state) || outstanding.has(status)) {
      sawPending = true;
      earliestPending = earliest(earliestPending, parseTime(check.startedAt ?? check.createdAt));
    }
  }
  if (sawFailure) return { failed: true, pending: false, at: earliestFailure };
  return { failed: false, pending: sawPending, at: earliestPending };
}

function earliest(current, candidate) {
  if (candidate === null) return current;
  if (current === null) return candidate;
  return Math.min(current, candidate);
}

// Pre-flight collision report: same check ship runs, without committing,
// pushing, or touching GitHub beyond reading PR metadata.
function checkTask() {
  const slug = normalizeSlug(positional(1));
  const worktreePath = resolveWorktreePath(slug);
  if (!existsSync(worktreePath)) throw new Error(`no worktree for "${slug}"`);
  const branch = readWorktreeEnv(worktreePath).INSIGHT_WT_BRANCH ?? branchName('feat', slug, null);
  const claim = readClaims().find((item) => item.slug === slug);
  const docsOnly = isNoDependencyDocumentationTask(worktreePath, claim);
  if (!docsOnly) {
    assertDependencyCompatibility(worktreePath, slug, `check ${slug}`, {
      changedPaths: changedFiles(worktreePath),
    });
  }
  const hazards = detectMergeHazards(worktreePath, branch, slug);
  if (hazards.length === 0) {
    console.log(`check: no merge hazards for "${slug}"`);
    return;
  }
  console.log(`check: ${hazards.length} merge hazard(s) for "${slug}"`);
  for (const hazard of hazards) console.log(`  - [${hazard.kind}] ${hazard.message}`);
  process.exitCode = 1;
}

function printQueue() {
  const root = worktreeRoot();
  const taskByBranch = new Map(
    listWorktrees()
      .filter((worktree) => worktree.path.startsWith(`${root}/`))
      .map((worktree) => [
        worktree.branch,
        readWorktreeEnv(worktree.path).INSIGHT_WT_NAME ?? basename(worktree.path),
      ])
  );
  const prs = fetchOpenPrs().sort(
    (left, right) => Date.parse(left.createdAt ?? 0) - Date.parse(right.createdAt ?? 0)
  );
  if (prs.length === 0) {
    console.log('queue: no open PRs');
    return;
  }
  console.log(
    'Open PRs by creation time (oldest first; this view does not control merge order or block pushes):'
  );
  prs.forEach((pull, index) => {
    const ci = ciSummary(pull.statusCheckRollup);
    const task = taskByBranch.get(pull.headRefName);
    const action =
      pull.mergeStateStatus === 'BEHIND'
        ? task
          ? `run ${shipCommandFor(task, pull.title)} to sync this task and refresh checks`
          : 'update this PR branch and refresh required checks'
        : pull.mergeStateStatus === 'DIRTY'
          ? 'resolve conflict inside its own worktree'
          : ci.startsWith('fail')
            ? 'fix failing checks'
            : pull.isDraft
              ? 'mark ready for review'
              : 'auto-merge takes it';
    console.log(
      `  ${index + 1}. #${pull.number} ${pull.headRefName} [${pull.mergeStateStatus ?? 'UNKNOWN'}] ci=${ci} -> ${action}`
    );
  });
}

function fetchOpenPrs({ required = false } = {}) {
  try {
    const json = ghExecFileSync(
      [
        'pr',
        'list',
        '--state',
        'open',
        '--json',
        'number,headRefName,title,url,mergeStateStatus,statusCheckRollup,createdAt,updatedAt,isDraft,files,state',
        '--limit',
        '100',
      ],
      { cwd: primaryWorktree().path, encoding: 'utf8' }
    );
    return JSON.parse(json);
  } catch {
    if (required) throw new Error('cannot list open PRs; refusing to bypass collision checks');
    console.warn('worktree: gh is unavailable; PR columns show "-"');
    return [];
  }
}

function ciSummary(rollup) {
  if (!Array.isArray(rollup)) return '-';
  let failed = 0;
  let pending = 0;
  for (const check of rollup) {
    const conclusion = check.conclusion ?? '';
    if (
      ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(
        conclusion
      )
    ) {
      failed += 1;
    } else if (check.status && check.status !== 'COMPLETED') {
      pending += 1;
    }
  }
  if (failed > 0) return `fail:${failed}`;
  if (pending > 0) return `pending:${pending}`;
  return 'ok';
}

function ageLabel(iso) {
  const time = Date.parse(iso ?? '');
  if (Number.isNaN(time)) return '-';
  const minutes = Math.round((Date.now() - time) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

async function runDevServer() {
  const env = readWorktreeEnv(repoRoot());
  if (!env.INSIGHT_WT_PORT) throw new Error('not a managed worktree (missing .worktree.local)');
  if (!(await isPortFree(Number(env.INSIGHT_WT_PORT)))) {
    throw new Error(
      `dev port ${env.INSIGHT_WT_PORT} is already listening; refusing to attach to another worktree's server.\n` +
        'Inspect owners with: npm run wt -- services'
    );
  }
  const next = join(repoRoot(), 'node_modules', '.bin', 'next');
  const result = spawnSync(
    next,
    ['dev', '--hostname', '127.0.0.1', '--port', env.INSIGHT_WT_PORT],
    {
      stdio: 'inherit',
      cwd: repoRoot(),
      env: { ...process.env, PORT: env.INSIGHT_WT_PORT },
    }
  );
  process.exit(result.status ?? 1);
}

function runE2E() {
  const env = readWorktreeEnv(repoRoot());
  if (!env.INSIGHT_E2E_PORT) throw new Error('not a managed worktree (missing .worktree.local)');
  if (!portIsFree(Number(env.INSIGHT_E2E_PORT))) {
    throw new Error(
      `e2e port ${env.INSIGHT_E2E_PORT} is already listening; refusing to reuse another worktree's server.\n` +
        'Inspect owners with: npm run wt -- services'
    );
  }
  const playwright = join(repoRoot(), 'node_modules', '.bin', 'playwright');
  const result = spawnSync(playwright, ['test', ...args.slice(1)], {
    stdio: 'inherit',
    cwd: repoRoot(),
    env: {
      ...process.env,
      PLAYWRIGHT_PORT: env.INSIGHT_E2E_PORT,
      INSIGHT_E2E_PORT: env.INSIGHT_E2E_PORT,
    },
  });
  process.exit(result.status ?? 1);
}

async function shipWorktree() {
  const slug = normalizeSlug(positional(1));
  const message = option('message') ?? option('m');
  if (!message) throw new Error('--message "feat: ..." is required for ship');

  const worktreePath = resolveWorktreePath(slug);
  if (!existsSync(worktreePath)) throw new Error(`no worktree for "${slug}"; run create first`);
  let base = option('base') ?? worktreeBase(worktreePath);
  const branch = readWorktreeEnv(worktreePath).INSIGHT_WT_BRANCH ?? branchName('feat', slug, null);
  if (skipFetchEnabled()) assertPinnedSha(base, '--no-fetch');
  return withNamedLock(`ship-${hash32(branch)}`, `ship ${slug}`, async () => {
    const claim = readClaims().find((item) => item.slug === slug);
    if (!existsSync(worktreePath)) {
      console.log(`worktree: ${worktreePath} is already gone; another session finished the task`);
      return;
    }
    if (!existsSync(join(worktreePath, '.husky', '_'))) installHooks(worktreePath);
    if (!skipFetchEnabled()) {
      await withNamedLock('git-fetch', 'fetch-origin', async () =>
        gitNetwork(['fetch', 'origin', '--prune'])
      );
    }

    base =
      option('base') ?? (skipFetchEnabled() || !/^[0-9a-f]{40}$/.test(base) ? base : DEFAULT_BASE);
    const pendingMerge = unfinishedMerge(worktreePath);
    if (pendingMerge) {
      const conflictList =
        pendingMerge.conflictedPaths.length > 0
          ? pendingMerge.conflictedPaths.map((path) => `  - ${path}`).join('\n')
          : `  ${pendingMerge.output || 'merge is still in progress'}`;
      const next = `resolve conflicts, run git merge --continue, then rerun ship ${slug}`;
      writeHandoff(worktreePath, {
        slug,
        goal: claim?.goal ?? message,
        next,
        verify: `git -C ${shellQuote(worktreePath)} status --short`,
        branch,
        status: 'blocked',
        files: pendingMerge.conflictedPaths.join(', '),
      });
      throw new Error(
        `an earlier base merge is still in progress; no files were staged or committed.\n` +
          `${conflictList}\n` +
          `Resolve and stage the conflicts, run git -C ${shellQuote(worktreePath)} merge --continue, then rerun ${commandPrefix()} ship ${slug}.`
      );
    }
    setWorktreeBase(worktreePath, base);
    assertChangesDeclared(worktreePath, slug, claim);
    const docsOnly = isNoDependencyDocumentationTask(worktreePath, claim);
    if (docsOnly && !existsSync(join(worktreePath, 'node_modules'))) {
      throw new Error(
        `docs-only task ${slug} was created without dependencies. Run ${commandPrefix()} deps ${slug} --isolate before ship so the commit and format hooks can run.`
      );
    }
    assertDependencyIsolation(worktreePath, `ship ${slug}`);
    if (!docsOnly) {
      assertDependencyCompatibility(worktreePath, slug, `ship ${slug}`, {
        changedPaths: changedFiles(worktreePath),
      });
    }
    assertCommitIdentity(worktreePath);
    commitWorktree(worktreePath, message);

    const baseSync = mergeLatestBase(worktreePath, base);
    if (baseSync.status === 'blocked') {
      const conflictList =
        baseSync.conflictedPaths.length > 0
          ? baseSync.conflictedPaths.map((path) => `  - ${path}`).join('\n')
          : `  ${baseSync.output || 'git merge could not complete'}`;
      const next = `resolve conflicts with ${base}, run git merge --continue, then rerun ship ${slug}`;
      writeHandoff(worktreePath, {
        slug,
        goal: claim?.goal ?? message,
        next,
        verify: `git -C ${shellQuote(worktreePath)} status --short`,
        branch,
        status: 'blocked',
        files: baseSync.conflictedPaths.join(', '),
      });
      throw new Error(
        `could not sync the latest base ${base}; the task commit and merge state are preserved.\n` +
          `${conflictList}\n` +
          `Resolve and stage the conflicts, run git -C ${shellQuote(worktreePath)} merge --continue, then rerun ${commandPrefix()} ship ${slug}.`
      );
    }
    if (baseSync.status === 'merged') {
      console.log(`worktree: merged ${baseSync.behind} new base commit(s) from ${base}`);
    }
    assertChangesDeclared(worktreePath, slug, claim);

    pushBranch(worktreePath, branch, { allowRewrite: flag('allow-rewrite') });
    const pr = ensurePullRequest(branch, message);
    if (pr.state === 'CLOSED') {
      throw new Error(
        `PR for ${branch} is closed without merging; reopen or replace it before shipping`
      );
    }

    // Only serialize the fresh cross-PR collision check and auto-merge gate.
    // Local checks, push hooks, network push, and CI wait run outside this lock.
    if (!skipFetchEnabled()) {
      await withNamedLock('git-fetch', 'fetch-origin', async () =>
        gitNetwork(['fetch', 'origin', '--prune'])
      );
    }
    mergedPrHeads();
    const hazards =
      pr.state === 'MERGED'
        ? []
        : await withLock('ship-gate', async () => {
            const found = detectMergeHazards(worktreePath, branch, slug);
            if (found.length === 0) enableAutoMerge(pr, worktreePath, base);
            return found;
          });

    if (hazards.length > 0) {
      const next = hazards.map((hazard) => hazard.message).join(' / ');
      writeHandoff(worktreePath, {
        slug,
        goal: claim?.goal ?? message,
        next,
        verify: `npm run wt -- status`,
        branch,
        pr: pr.url ?? '',
        status: 'blocked',
      });
      throw new Error(
        `refusing to enable auto-merge; this task collides with another open task.\n` +
          `${hazards.map((hazard) => `  - [${hazard.kind}] ${hazard.message}`).join('\n')}\n` +
          `PR: ${pr.url ?? '(unknown)'}\nHandoff: ${join(worktreePath, '.handoff.local')}\n` +
          `Merge the blocking task first, then rerun ${shipCommandFor(slug, message)} to sync this task branch with the latest base.`
      );
    }

    if (flag('no-wait') || (!flag('wait') && option('wait-minutes') === null)) {
      console.log(
        `worktree: PR ${pr.url ?? `#${pr.number}`} ${pr.state === 'MERGED' ? 'is already merged.' : 'is open with auto-merge enabled.'} ` +
          `The task worktree and path claim stay reserved until cleanup. Run: ${commandPrefix()} finish ${slug}`
      );
      return pr;
    }

    const outcome = await waitForMerge(branch);
    if (outcome.status !== 'merged') {
      const next = {
        dirty: `resolve the merge conflict, then rebase ONLY this branch: git -C ${shellQuote(worktreePath)} rebase ${base}`,
        'ci-red':
          'CI failed. Run the checks inside this worktree, fix, commit, push; the PR stays open.',
        behind: `PR stayed BEHIND main. Rerun ${shipCommandFor(slug, message)} to sync the latest base in this worktree and refresh checks.`,
        closed: 'The PR was closed without merging. Reopen it or create a new PR from this branch.',
        timeout: 'The PR did not merge in time. Check CI and the merge queue, then rerun ship.',
      }[outcome.status];
      writeHandoff(worktreePath, {
        slug,
        goal: claim?.goal ?? message,
        next,
        verify: `npm run wt -- status`,
        branch,
        pr: pr?.url ?? '',
        status: 'blocked',
      });
      throw new Error(
        `PR was not merged (${outcome.status}); worktree retained with handoff at ${join(worktreePath, '.handoff.local')}.\n` +
          `Next: ${next}\nThe rerun syncs only this task branch; resolve any resulting conflicts in this worktree.`
      );
    }

    await withLock('ship-cleanup', async () => {
      if (countDirty(worktreePath) > 0) {
        throw new Error(
          `PR merged, but ${worktreePath} now has uncommitted changes. They were kept; inspect and run ${commandPrefix()} finish ${slug} after preserving them.`
        );
      }
      // Remove the worktree first: git refuses to delete a branch that is checked out.
      try {
        git(['worktree', 'remove', worktreePath]);
      } catch {
        throw new Error(`PR merged, but the worktree could not be safely removed: ${worktreePath}`);
      }
      assertWorktreeDirectoryGone(worktreePath);
      try {
        git(['branch', '-D', branch]);
      } catch {
        // already gone
      }
      removeClaim(slug);
    });
    try {
      gitNetwork(['push', 'origin', '--delete', branch]);
    } catch {
      // GitHub may already have deleted the head branch.
    }

    const merged = outcome.pr;
    const mergeCommit =
      typeof merged.mergeCommit === 'string' ? merged.mergeCommit : (merged.mergeCommit?.oid ?? '');
    console.log(`worktree: merged ${mergeCommit} and cleaned up ${worktreePath}`);
    return merged;
  });
}

async function finishWorktree() {
  const slug = normalizeSlug(positional(1));
  const worktreePath = resolveWorktreePath(slug);
  const claim = readClaims().find((item) => item.slug === slug);
  const branch = claim?.branch ?? readWorktreeEnv(worktreePath).INSIGHT_WT_BRANCH;
  if (!branch) throw new Error(`no task branch recorded for "${slug}"`);

  const pr = JSON.parse(
    ghExecFileSync(['pr', 'view', branch, '--json', 'number,state,mergedAt,mergeCommit'], {
      encoding: 'utf8',
      cwd: primaryWorktree().path,
    })
  );
  if (pr.state !== 'MERGED' || !pr.mergedAt) {
    throw new Error(`PR for ${branch} is not merged yet; the worktree and claim remain reserved`);
  }

  await withLock('finish', async () => {
    if (existsSync(worktreePath)) {
      if (countDirty(worktreePath) > 0) {
        throw new Error(`${worktreePath} has uncommitted changes; preserve them before finishing`);
      }
      git(['worktree', 'remove', worktreePath]);
      assertWorktreeDirectoryGone(worktreePath);
    }
    try {
      git(['branch', '-D', branch]);
    } catch {
      // The branch may already be gone.
    }
    removeClaim(slug);
  });
  try {
    gitNetwork(['push', 'origin', '--delete', branch]);
  } catch {
    // GitHub may have deleted the head branch after merge.
  }
  console.log(`worktree: finished merged task ${slug} (PR #${pr.number})`);
}

// --- workflow helpers ------------------------------------------------------

function ensureWorktree({ branch, worktreePath, baseCommit }) {
  const registered = listWorktrees().find((worktree) => worktree.path === worktreePath);
  if (registered) {
    if (registered.branch !== branch) {
      throw new Error(`${worktreePath} is checked out on ${registered.branch}, expected ${branch}`);
    }
    return { reused: true, created: false };
  }

  if (existsSync(worktreePath)) {
    throw new Error(`${worktreePath} exists but is not a registered worktree; remove it first`);
  }

  const branchWorktree = listWorktrees().find((worktree) => worktree.branch === branch);
  if (branchWorktree) {
    throw new Error(`branch ${branch} is already checked out at ${branchWorktree.path}`);
  }

  mkdirSync(worktreeRoot(), { recursive: true });
  if (branchExists(branch)) {
    console.warn(`worktree: reusing existing branch ${branch} (no worktree was attached)`);
    git(['worktree', 'add', worktreePath, branch]);
  } else {
    git(['worktree', 'add', '--no-track', '-b', branch, worktreePath, baseCommit]);
  }
  try {
    git(['branch', '--unset-upstream', branch]);
  } catch {
    // no upstream configured
  }
  return { reused: false, created: true };
}

function commitWorktree(worktreePath, message) {
  const dirty = countDirty(worktreePath);
  if (dirty === 0) {
    console.log('worktree: nothing to commit');
    return;
  }
  run('git', ['add', '-A'], { cwd: worktreePath });
  run('git', ['commit', '-m', message], { cwd: worktreePath });
}

function assertCommitIdentity(worktreePath) {
  const identity = (key) =>
    execFileSync('git', ['-C', worktreePath, 'var', key], { encoding: 'utf8' })
      .trim()
      .replace(/ \d+ [+-]\d{4}$/, '');
  const author = identity('GIT_AUTHOR_IDENT');
  const committer = identity('GIT_COMMITTER_IDENT');
  if (author !== committer) {
    throw new Error(
      `commit author and committer differ in ${worktreePath} (${author} / ${committer}); no commit or push was made.`
    );
  }

  if (primaryWorktree().name.toLowerCase() === 'priorseal') {
    const required = 'imokokok <145034722+imokokok@users.noreply.github.com>';
    if (author !== required) {
      throw new Error(
        `PriorSeal commits must use ${required}; current Git identity is ${author}. No commit or push was made.`
      );
    }
  }
}

function ensurePullRequest(branch, message) {
  try {
    return JSON.parse(
      ghExecFileSync(['pr', 'view', branch, '--json', 'number,url,state'], {
        encoding: 'utf8',
        cwd: primaryWorktree().path,
      })
    );
  } catch {
    // no PR yet
  }
  const body = `Created by the per-task worktree flow.\n\n- Branch: ${branch}\n- Task: ${message}`;
  const created = ghExecFileSync(
    ['pr', 'create', '--base', 'main', '--head', branch, '--title', message, '--body', body],
    { encoding: 'utf8', cwd: primaryWorktree().path }
  ).trim();
  console.log(`worktree: opened ${created}`);
  return JSON.parse(
    ghExecFileSync(['pr', 'view', branch, '--json', 'number,url,state'], {
      encoding: 'utf8',
      cwd: primaryWorktree().path,
    })
  );
}

// Ship-time semantic collision check. Claim-time checks only see declared
// paths; this sees what the branch actually changed and what other PRs already
// contain. Unique artifacts block; overlapping hunks in a shared file block;
// same-file-but-different-regions only warn (merge order is enough).
function detectMergeHazards(worktreePath, branch, slug) {
  const hazards = [];
  const changed = changedFiles(worktreePath);
  const uniqueChanged = changed.filter((file) => isUniquePath(file));

  for (const claim of readClaims().filter((item) => item.slug !== slug && claimIsActive(item))) {
    const shared = sharedUniqueCategories(uniqueChanged, claim.paths ?? []);
    if (shared.length > 0) {
      hazards.push({
        kind: 'unique-claim',
        message: `${claim.slug} (${claim.session}) still owns ${shared.join(', ')}; merge it first`,
      });
    }
  }

  let openPrs = fetchOpenPrs({ required: true });
  openPrs = openPrs.filter((other) => other.headRefName !== branch);
  const prFiles = new Map(
    openPrs.map((other) => [other.number, new Set((other.files ?? []).map((file) => file.path))])
  );

  for (const other of openPrs) {
    const shared = sharedUniqueCategories(uniqueChanged, [...prFiles.get(other.number)]);
    if (shared.length > 0) {
      hazards.push({
        kind: 'unique-pr',
        message: `PR #${other.number} (${other.headRefName}) already changes ${shared.join(', ')}; merge it first`,
      });
    }
  }

  if (openPrs.length === 0) return hazards;
  let ownHunks;
  try {
    ownHunks = diffHunks(ownDiffPatch(worktreePath));
  } catch (error) {
    hazards.push({
      kind: 'collision-check-unavailable',
      message: `cannot inspect this task's patch (${error.message}); refusing auto-merge`,
    });
    return hazards;
  }
  for (const other of openPrs) {
    const files = prFiles.get(other.number) ?? new Set();
    const common = changed.filter((file) => files.has(file) && !isUniquePath(file));
    if (common.length === 0) continue;
    let patch;
    try {
      patch = ghExecFileSync(['pr', 'diff', String(other.number)], {
        cwd: primaryWorktree().path,
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      });
    } catch {
      hazards.push({
        kind: 'collision-check-unavailable',
        message: `cannot read PR #${other.number}'s diff; refusing to assume there is no overlap`,
      });
      continue;
    }
    const overlapping = overlappingHunks(ownHunks, diffHunks(patch), common);
    if (overlapping.length > 0) {
      hazards.push({
        kind: 'hunk-overlap',
        message: `PR #${other.number} edits the same lines in ${overlapping.join(', ')}; merge it first`,
      });
    }
  }
  return hazards;
}

function ownDiffPatch(worktreePath) {
  const base = worktreeBase(worktreePath);
  const mergeBase = execFileSync('git', ['-C', worktreePath, 'merge-base', base, 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  return execFileSync('git', ['-C', worktreePath, 'diff', '-U0', mergeBase], {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
}

// Parse `@@ -start,count +start,count @@` into base-file line ranges. Both
// branches are compared against origin/main, so the `-` side is the shared
// coordinate system; only approximations are needed to spot collisions.
function diffHunks(patch) {
  const hunks = [];
  let file = null;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = line.match(/ b\/(.+)$/);
      file = match ? match[1] : null;
      continue;
    }
    const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (!match || !file) continue;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    hunks.push({ file, start, end: start + Math.max(count - 1, 0), empty: count === 0 });
  }
  return hunks;
}

function overlappingHunks(left, right, files) {
  const result = [];
  for (const file of files) {
    const mine = left.filter((hunk) => hunk.file === file);
    const theirs = right.filter((hunk) => hunk.file === file);
    const hit = mine.some((a) => theirs.some((b) => rangesOverlap(a, b)));
    if (hit) result.push(file);
  }
  return result;
}

function rangesOverlap(left, right) {
  if (left.empty && right.empty) return left.start === right.start;
  if (left.empty) return right.start <= left.start && left.start <= right.end;
  if (right.empty) return left.start <= right.start && right.start <= left.end;
  return Math.max(left.start, right.start) <= Math.min(left.end, right.end);
}

function enableAutoMerge(pr, worktreePath, base) {
  if (pr.state === 'MERGED' || pr.state === 'CLOSED') return;
  const options = { encoding: 'utf8', cwd: primaryWorktree().path };
  const hasMergeCommits = Boolean(
    git(['-C', worktreePath, 'rev-list', '--merges', `${base}..HEAD`]).trim()
  );
  let method = hasMergeCommits ? 'squash' : 'rebase';
  if (hasMergeCommits) {
    console.warn(
      `worktree: PR #${pr.number} contains merge commits; selecting squash auto-merge to preserve linear history`
    );
  }

  try {
    setAutoMergeMethod(pr, method, options);
  } catch (error) {
    const message = [error?.message, error?.stderr?.toString?.()].filter(Boolean).join('\n');
    if (
      method !== 'rebase' ||
      !/branch can't be rebased|branch cannot be rebased|mergePullRequest/i.test(message)
    ) {
      throw error;
    }
    console.warn(`worktree: GitHub cannot rebase PR #${pr.number}; switching to squash auto-merge`);
    method = 'squash';
    setAutoMergeMethod(pr, method, options);
  }
}

function setAutoMergeMethod(pr, method, options) {
  const current = ghExecFileSync(
    [
      'pr',
      'view',
      String(pr.number),
      '--json',
      'autoMergeRequest',
      '--jq',
      '.autoMergeRequest.mergeMethod // ""',
    ],
    options
  )
    .trim()
    .toLowerCase();
  if (current && current !== method) {
    console.warn(
      `worktree: PR #${pr.number} has ${current} auto-merge enabled; replacing it with ${method}`
    );
    const disabled = ghExecFileSync(['pr', 'merge', String(pr.number), '--disable-auto'], options);
    if (disabled) process.stdout.write(disabled);
  }

  const output = ghExecFileSync(
    ['pr', 'merge', String(pr.number), `--${method}`, '--auto'],
    options
  );
  if (output) process.stdout.write(output);
}

// Branch protection decides whether a BEHIND PR can merge without a rebase.
// Returns true when "require branches to be up to date" is on; defaults to false
// when protection cannot be read, because GitHub will still auto-merge when it can.
let upToDateCache;
function requiresUpToDate() {
  if (upToDateCache !== undefined) return upToDateCache;
  try {
    const repo = ghExecFileSync(
      ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'],
      {
        encoding: 'utf8',
        cwd: primaryWorktree().path,
      }
    ).trim();
    const protection = JSON.parse(
      ghExecFileSync(['api', `repos/${repo}/branches/main/protection`], {
        encoding: 'utf8',
        cwd: primaryWorktree().path,
      })
    );
    upToDateCache = Boolean(protection.required_status_checks?.strict);
  } catch {
    upToDateCache = false;
  }
  return upToDateCache;
}

async function waitForMerge(branch) {
  const timeoutMs = Number(option('wait-minutes') ?? 60) * 60 * 1000;
  const upToDateRequired = requiresUpToDate();
  const startedAt = Date.now();
  let behindPolls = 0;
  while (Date.now() - startedAt < timeoutMs) {
    let pr;
    try {
      pr = JSON.parse(
        ghExecFileSync(
          [
            'pr',
            'view',
            branch,
            '--json',
            'number,state,mergeCommit,url,mergeStateStatus,statusCheckRollup',
          ],
          { encoding: 'utf8', cwd: primaryWorktree().path }
        )
      );
    } catch (error) {
      console.warn(`worktree: could not read PR state (${error.message}); retrying`);
      await sleep(20_000);
      continue;
    }

    if (pr.state === 'MERGED') return { status: 'merged', pr };
    if (pr.state === 'CLOSED') {
      console.warn(`worktree: PR for ${branch} was closed without merging`);
      return { status: 'closed' };
    }
    // A DIRTY PR has a real merge conflict: fail fast instead of waiting out the timeout.
    if (pr.mergeStateStatus === 'DIRTY') {
      console.warn(`worktree: PR for ${branch} has merge conflicts (mergeStateStatus=DIRTY)`);
      return { status: 'dirty' };
    }
    // A red required check will never turn green on its own; stop waiting for auto-merge.
    if (hasFailingChecks(pr.statusCheckRollup)) {
      console.warn(`worktree: PR for ${branch} has failing checks; auto-merge cannot proceed`);
      return { status: 'ci-red' };
    }
    // A BEHIND PR with strict checks may need a rebase or the repository's merge queue.
    // Let GitHub settle the queue briefly before returning a recovery action.
    behindPolls = upToDateRequired && pr.mergeStateStatus === 'BEHIND' ? behindPolls + 1 : 0;
    if (behindPolls >= 3) {
      console.warn(`worktree: PR for ${branch} stayed BEHIND for ~60s; it needs a rebase`);
      return { status: 'behind' };
    }
    // GitHub auto-merge or the repository's merge queue owns the final merge.
    await sleep(20_000);
  }
  console.warn(
    `worktree: PR for ${branch} was not merged within ${Math.round(timeoutMs / 60_000)} min`
  );
  return { status: 'timeout' };
}

function hasPendingChecks(rollup) {
  return ciDetail(rollup).pending;
}

// True only when at least one check failed and nothing is still pending.
function hasFailingChecks(rollup) {
  if (!Array.isArray(rollup) || rollup.length === 0) return false;
  const failed = new Set(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'STARTUP_FAILURE']);
  const pending = new Set(['PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED', 'WAITING', 'REQUESTED']);
  let sawFailure = false;
  for (const entry of rollup) {
    const conclusion = String(entry.conclusion ?? '').toUpperCase();
    const state = String(entry.state ?? '').toUpperCase();
    const status = String(entry.status ?? '').toUpperCase();
    if (failed.has(conclusion) || failed.has(state)) sawFailure = true;
    if (pending.has(state) || pending.has(status) || pending.has(conclusion)) return false;
  }
  return sawFailure;
}

// --- setup helpers ---------------------------------------------------------

function linkNodeModules(primaryPath, worktreePath) {
  linkIfPresent(join(primaryPath, 'node_modules'), join(worktreePath, 'node_modules'));
}

async function setupWorktreeDependencies({
  primaryPath,
  worktreePath,
  slug,
  install,
  noDeps = false,
}) {
  const target = join(worktreePath, 'node_modules');
  if (noDeps) {
    if (!existsSync(target) && existsSync(join(primaryPath, 'node_modules'))) {
      linkNodeModules(primaryPath, worktreePath);
    }
    return;
  }
  const rootPresent = pathExistsIncludingSymlink(target);
  if (rootPresent && !install) {
    const current = dependencyState(worktreePath);
    if (!current.compatible && current.mode === 'isolated') {
      throw new Error(
        `existing isolated dependencies for ${slug} are invalid: ${current.reason}. ` +
          `Repair them with ${commandPrefix()} deps ${slug} --isolate.`
      );
    }
    if (!current.compatible) rmSync(target, { force: true });
  } else if (rootPresent && install) {
    rmSync(target, { recursive: true, force: true });
  }

  if (install) {
    console.log('worktree: installing task-owned dependencies');
    installPackageDirectory(worktreePath);
  } else if (!pathExistsIncludingSymlink(target)) {
    const compatibility = dependencyCompatibility(primaryPath, worktreePath);
    if (hasWorkspaces(worktreePath)) {
      if (compatibility.ok && cloneWorkspaceDependencyTree(primaryPath, worktreePath)) {
        console.log('worktree: cloned matching workspace dependencies with copy-on-write');
      } else {
        const donor = await cloneWorkspaceDependenciesFromTask(primaryPath, worktreePath);
        if (donor) {
          console.log(
            `worktree: cloned matching workspace dependencies from ${donor} with copy-on-write`
          );
        } else {
          console.log('worktree: installing workspace dependencies privately; npm cache is reused');
          installPackageDirectory(worktreePath);
        }
      }
    } else if (compatibility.ok) linkNodeModules(primaryPath, worktreePath);
    else {
      console.log(`worktree: primary dependencies do not match ${slug}: ${compatibility.reason}`);
      await installSharedDependencyCache(worktreePath, 'root');
    }
  }

  await setupNestedDependencies(primaryPath, worktreePath, install);
}

function cloneWorkspaceDependencyTree(primaryPath, worktreePath) {
  const source = join(primaryPath, 'node_modules');
  const target = join(worktreePath, 'node_modules');
  if (!copyOnWriteDependencyTree(source, target)) return false;
  if (installedDependenciesIssue(worktreePath)) {
    rmSync(target, { recursive: true, force: true });
    return false;
  }
  return true;
}

function copyOnWriteDependencyTree(source, target) {
  try {
    if (lstatSync(source).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const cloneArgs =
    process.platform === 'darwin'
      ? ['-cR', source, target]
      : process.platform === 'linux'
        ? ['-a', '--reflink=always', source, target]
        : null;
  if (!cloneArgs) return false;
  const result = spawnSync('cp', cloneArgs, { stdio: 'ignore' });
  if (result.status !== 0) {
    rmSync(target, { recursive: true, force: true });
    return false;
  }
  return true;
}

async function cloneWorkspaceDependenciesFromTask(primaryPath, worktreePath) {
  const fingerprint = dependencyFingerprint(worktreePath);
  return withLock('clone-workspace-dependencies', async () => {
    const candidates = listWorktrees().filter(
      (worktree) => worktree.path !== primaryPath && worktree.path !== worktreePath
    );
    for (const candidate of candidates) {
      try {
        if (!hasWorkspaces(candidate.path)) continue;
        if (dependencyFingerprint(candidate.path) !== fingerprint) continue;
        const modules = join(candidate.path, 'node_modules');
        if (lstatSync(modules).isSymbolicLink()) continue;
        if (installedDependenciesIssue(candidate.path)) continue;
        if (cloneWorkspaceDependencyTree(candidate.path, worktreePath)) return candidate.path;
      } catch {
        // A missing, changing, or incompatible donor is not a usable cache.
      }
    }
    return null;
  });
}

async function setupNestedDependencies(primaryPath, worktreePath, isolate) {
  for (const relativeDir of nestedDependencyDirs(primaryPath, worktreePath)) {
    const taskDirectory = join(worktreePath, relativeDir);
    if (!existsSync(join(taskDirectory, 'package.json'))) continue;
    const target = join(taskDirectory, 'node_modules');
    const state = pathExistsIncludingSymlink(target) ? dependencyState(taskDirectory) : null;
    if (state?.compatible && (!isolate || state.mode === 'isolated')) continue;
    if (state?.mode === 'isolated' && !state.compatible && !isolate) {
      throw new Error(
        `existing nested dependencies for ${relativeDir} are invalid: ${state.reason}. ` +
          `Repair them with ${commandPrefix()} deps ${normalizeSlug(readWorktreeEnv(worktreePath).INSIGHT_WT_NAME)} --isolate.`
      );
    }
    if (state?.mode === 'shared' || isolate) rmSync(target, { recursive: true, force: true });

    const primaryDirectory = join(primaryPath, relativeDir);
    const primaryState = existsSync(join(primaryDirectory, 'node_modules'))
      ? dependencyState(primaryDirectory)
      : null;
    if (!isolate && primaryState?.compatible) {
      linkIfPresent(join(primaryDirectory, 'node_modules'), target);
      continue;
    }
    if (isolate) {
      installPackageDirectory(taskDirectory, {
        noLock: !existsSync(join(taskDirectory, 'package-lock.json')),
      });
      continue;
    }
    await installSharedDependencyCache(worktreePath, relativeDir);
  }
}

function nestedDependencyDirs(primaryPath, worktreePath) {
  const dirs = new Set();
  for (const nodeModulesPath of NESTED_INSTALLS) {
    const relativeDir = nodeModulesPath.replace(/\/node_modules\/?$/, '');
    if (
      relativeDir &&
      !isWorkspacePackage(worktreePath, relativeDir) &&
      existsSync(join(worktreePath, relativeDir, 'package.json'))
    ) {
      dirs.add(relativeDir);
    }
  }
  for (const file of dependencyFilesUnder(worktreePath)) {
    if (file.endsWith('/package-lock.json')) {
      const relativeDir = dirname(relative(worktreePath, file));
      if (relativeDir !== '.' && !isWorkspacePackage(worktreePath, relativeDir))
        dirs.add(relativeDir);
    }
  }
  for (const nodeModulesPath of nestedNodeModules(primaryPath)) {
    const relativeDir = nodeModulesPath.slice(0, -'/node_modules'.length);
    const primaryDirectory = join(primaryPath, relativeDir);
    const worktreeDirectory = join(worktreePath, relativeDir);
    if (
      isWorkspacePackage(worktreePath, relativeDir) ||
      !existsSync(join(worktreeDirectory, 'package.json'))
    )
      continue;
    if (
      existsSync(join(worktreeDirectory, 'package-lock.json')) ||
      dependencyFingerprint(primaryDirectory) === dependencyFingerprint(worktreeDirectory)
    ) {
      dirs.add(relativeDir);
    }
  }
  return [...dirs].sort();
}

function isWorkspacePackage(root, relativeDir) {
  return workspacePatterns(root).some((pattern) => pathMatchesClaim(relativeDir, pattern));
}

function workspacePatterns(root) {
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return Array.isArray(manifest.workspaces)
      ? manifest.workspaces
      : (manifest.workspaces?.packages ?? []);
  } catch {
    return [];
  }
}

function hasWorkspaces(root) {
  return workspacePatterns(root).length > 0;
}

function pathExistsIncludingSymlink(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function installPackageDirectory(path, { noLock = false } = {}) {
  const command = existsSync(join(path, 'package-lock.json')) ? 'ci' : 'install';
  const installArgs = [command];
  if (command === 'install' && noLock) installArgs.push('--package-lock=false');
  installArgs.push('--prefer-offline', '--no-audit', '--no-fund');
  run('npm', installArgs, { cwd: path });
}

async function installSharedDependencyCache(worktreePath, relativeDir) {
  const installPath = relativeDir === 'root' ? worktreePath : join(worktreePath, relativeDir);
  const fingerprint = dependencyFingerprint(installPath);
  const scope =
    relativeDir === 'root'
      ? 'root'
      : createHash('sha256').update(relativeDir).digest('hex').slice(0, 8);
  const cacheRoot = dependencyCacheRoot(`${scope}-${fingerprint}`);
  const cacheModules = join(cacheRoot, 'node_modules');

  await withNamedLock(`deps-${scope}-${fingerprint}`, 'dependency-cache', async () => {
    if (dependencyCacheIssue(cacheRoot, fingerprint)) {
      if (existsSync(cacheRoot)) {
        const linkedBy = listWorktrees().filter((worktree) => {
          try {
            return (
              realpathSync(
                join(
                  worktree.path,
                  relativeDir === 'root' ? 'node_modules' : `${relativeDir}/node_modules`
                )
              ) === realpathSync(cacheModules)
            );
          } catch {
            return false;
          }
        });
        if (linkedBy.length > 0) {
          throw new Error(
            `shared dependency cache for ${relativeDir} is damaged but still linked by ${linkedBy.length} worktree(s); keep their shared modules intact and repair with deps --isolate.`
          );
        }
        rmSync(cacheRoot, { recursive: true, force: true });
      }

      console.log(
        `worktree: populating the shared ${relativeDir} dependency cache (first install for this set)`
      );
      const staging = `${cacheRoot}.${process.pid}.tmp`;
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(staging, { recursive: true });
      const donor = await cloneSharedDependencyCacheFromTask(
        worktreePath,
        relativeDir,
        fingerprint,
        staging
      );
      if (donor) {
        console.log(
          `worktree: cloned the shared ${relativeDir} dependency cache from ${donor} with copy-on-write`
        );
      } else {
        console.log(
          'worktree: no compatible active dependency tree; installing once into the shared cache'
        );
        installPackageDirectory(installPath, {
          noLock: !existsSync(join(installPath, 'package-lock.json')),
        });
        const issue = installedDependenciesIssue(installPath);
        if (issue) throw new Error(`npm ci did not produce a complete dependency tree: ${issue}`);
        copyDependencyMetadata(installPath, staging);
        try {
          renameSync(join(installPath, 'node_modules'), join(staging, 'node_modules'));
        } catch (error) {
          if (error.code !== 'EXDEV') throw error;
          cpSync(join(installPath, 'node_modules'), join(staging, 'node_modules'), {
            recursive: true,
          });
          rmSync(join(installPath, 'node_modules'), { recursive: true, force: true });
        }
      }
      writeFileSync(
        join(staging, '.worktree-deps-cache.json'),
        `${JSON.stringify({ fingerprint, createdAt: new Date().toISOString() }, null, 2)}\n`
      );
      const stagedIssue = installedDependenciesIssue(staging);
      if (stagedIssue) {
        rmSync(staging, { recursive: true, force: true });
        throw new Error(`shared dependency cache is incomplete: ${stagedIssue}`);
      }
      mkdirSync(dirname(cacheRoot), { recursive: true });
      renameSync(staging, cacheRoot);
    }

    if (dependencyCacheIssue(cacheRoot, fingerprint)) {
      throw new Error(`shared dependency cache is incomplete for fingerprint ${fingerprint}`);
    }
    if (!pathExistsIncludingSymlink(join(installPath, 'node_modules'))) {
      symlinkSync(cacheModules, join(installPath, 'node_modules'));
    }
  });
}

async function cloneDependencyCache(worktreePath, relativeDir) {
  const installPath = relativeDir === 'root' ? worktreePath : join(worktreePath, relativeDir);
  if (relativeDir === 'root' && hasWorkspaces(installPath)) return false;
  const fingerprint = dependencyFingerprint(installPath);
  const scope =
    relativeDir === 'root'
      ? 'root'
      : createHash('sha256').update(relativeDir).digest('hex').slice(0, 8);
  const cacheRoot = dependencyCacheRoot(`${scope}-${fingerprint}`);

  return withNamedLock(`deps-${scope}-${fingerprint}`, 'dependency-cache-clone', async () => {
    if (dependencyCacheIssue(cacheRoot, fingerprint)) return false;
    const source = join(cacheRoot, 'node_modules');
    const target = join(installPath, 'node_modules');
    if (!copyOnWriteDependencyTree(source, target)) return false;
    if (installedDependenciesIssue(installPath)) {
      rmSync(target, { recursive: true, force: true });
      return false;
    }
    return true;
  });
}

async function cloneSharedDependencyCacheFromTask(worktreePath, relativeDir, fingerprint, staging) {
  return withLock('clone-shared-dependency-cache', async () => {
    for (const candidate of listWorktrees()) {
      if (candidate.path === worktreePath) continue;
      const candidatePath =
        relativeDir === 'root' ? candidate.path : join(candidate.path, relativeDir);
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(staging, { recursive: true });
      try {
        if (dependencyFingerprint(candidatePath) !== fingerprint) continue;
        if (installedDependenciesIssue(candidatePath)) continue;
        const source = realpathSync(join(candidatePath, 'node_modules'));
        const target = join(staging, 'node_modules');
        if (!copyOnWriteDependencyTree(source, target)) continue;
        copyDependencyMetadata(candidatePath, staging);
        const issue = installedDependenciesIssue(staging);
        if (issue || dependencyFingerprint(staging) !== fingerprint) {
          rmSync(staging, { recursive: true, force: true });
          mkdirSync(staging, { recursive: true });
          continue;
        }
        return candidatePath;
      } catch {
        // A missing, changing, or incompatible donor is not a usable cache.
        rmSync(staging, { recursive: true, force: true });
        mkdirSync(staging, { recursive: true });
      }
    }
    return null;
  });
}

function copyDependencyMetadata(sourcePath, targetPath) {
  for (const file of dependencyFilesUnder(sourcePath)) {
    const relativePath = relative(sourcePath, file);
    const destination = join(targetPath, relativePath);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(file, destination);
  }
}

function dependencyCacheRoot(fingerprint) {
  return join(taskDir(), 'deps-cache', fingerprint);
}

function dependencyCacheIssue(cacheRoot, fingerprint) {
  try {
    const metadata = JSON.parse(readFileSync(join(cacheRoot, '.worktree-deps-cache.json'), 'utf8'));
    if (metadata.fingerprint !== fingerprint) return 'cache fingerprint mismatch';
    return installedDependenciesIssue(cacheRoot);
  } catch {
    return 'cache metadata is missing or invalid';
  }
}

// Repos differ: Insight has verifier/sdk, PriorSeal has examples/*. Detect
// node_modules directories up to two levels deep instead of hardcoding them.
function nestedNodeModules(primaryPath) {
  const found = new Set(NESTED_INSTALLS);
  const skip = new Set(['node_modules', '.git', '.next', 'coverage', 'test-results', 'output']);
  for (const top of readdirSync(primaryPath, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory()
  )) {
    if (skip.has(top.name)) continue;
    const dir = join(primaryPath, top.name);
    if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'node_modules'))) {
      found.add(join(top.name, 'node_modules'));
    }
    for (const child of readdirSync(dir, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory()
    )) {
      const sub = join(dir, child.name);
      if (existsSync(join(sub, 'package.json')) && existsSync(join(sub, 'node_modules'))) {
        found.add(join(top.name, child.name, 'node_modules'));
      }
    }
  }
  return [...found];
}

function linkIfPresent(source, target) {
  if (!existsSync(source) || existsSync(target)) return;
  mkdirSync(join(target, '..'), { recursive: true });
  symlinkSync(source, target);
}

function linkEnvFiles(primaryPath, worktreePath) {
  // Copy, not symlink: a task that edits .env.local must not rewrite every
  // other worktree's environment. The files are a few KB, so the copy is cheap.
  for (const file of localEnvFiles(primaryPath)) {
    const source = join(primaryPath, file);
    const target = join(worktreePath, file);
    if (!existsSync(source) || existsSync(target)) continue;
    copyFileSync(source, target);
    try {
      chmodSync(target, 0o600);
    } catch {
      // best effort; the file is untracked and local-only
    }
  }
}

function localEnvFiles(primaryPath) {
  try {
    return readdirSync(primaryPath).filter(
      (file) => file.startsWith('.env') && !file.endsWith('.example')
    );
  } catch {
    return ENV_FILES;
  }
}

// `node_modules/` in a .gitignore only matches real directories, so the symlink
// a worktree gets shows up as untracked. That makes `git add -A` stage the link
// and makes status look permanently dirty. Add local-only excludes instead of
// touching the repository's tracked .gitignore.
function excludeWorktreeArtifacts(worktreePath) {
  try {
    const excludePath = execFileSync(
      'git',
      ['-C', worktreePath, 'rev-parse', '--git-path', 'info/exclude'],
      { encoding: 'utf8' }
    ).trim();
    if (!excludePath) return;
    const current = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    const lines = new Set(current.split('\n').map((line) => line.trim()));
    const missing = WORKTREE_EXCLUDES.filter((pattern) => !lines.has(pattern));
    if (missing.length === 0) return;
    writeFileSync(
      excludePath,
      `${current}${current && !current.endsWith('\n') ? '\n' : ''}` +
        `# worktree artifacts (managed by scripts/worktree.mjs)\n${missing.join('\n')}\n`
    );
  } catch (error) {
    console.warn(`worktree: could not update info/exclude (${error.message})`);
  }
}

function installHooks(worktreePath) {
  // Repos that keep hooks in .githooks (PriorSeal) share core.hooksPath, so a
  // new worktree inherits the hooks; just make sure the config points at it.
  if (existsSync(join(worktreePath, '.githooks'))) {
    try {
      execFileSync('git', ['-C', worktreePath, 'config', 'core.hooksPath', '.githooks']);
      chmodSync(join(worktreePath, '.githooks', 'pre-commit'), 0o755);
    } catch {
      console.warn('worktree: could not activate .githooks');
    }
    return;
  }
  const husky = join(worktreePath, 'node_modules', '.bin', 'husky');
  if (!existsSync(husky)) {
    console.warn('worktree: husky is unavailable; install dependencies before committing');
    return;
  }
  const result = spawnSync(husky, [], { cwd: worktreePath, stdio: 'inherit' });
  if (result.status !== 0) {
    console.warn('worktree: husky could not install hooks; commits would bypass pre-commit checks');
  }
}

async function allocatePorts(slug, root, worktreePath) {
  const allocated = allocatedPorts(root, worktreePath);
  const start = PORT_RANGE_START + (hash32(slug) % PORT_RANGE_SIZE);
  const dev = await findFreePort(start, allocated);
  const e2e = dev === null ? null : await findFreePort(dev + 1, allocated);
  if (dev === null || e2e === null) throw new Error('could not allocate a free port pair');
  return { dev, e2e };
}

async function findFreePort(start, allocated) {
  for (let attempt = 0; attempt < PORT_RANGE_SIZE; attempt += 1) {
    const port = PORT_RANGE_START + ((start - PORT_RANGE_START + attempt) % PORT_RANGE_SIZE);
    if (!allocated.has(port) && (await isPortFree(port))) return port;
  }
  return null;
}

function allocatedPorts(root, exceptPath) {
  const ports = new Set();
  if (!existsSync(root)) return ports;
  for (const entry of readdirSync(root)) {
    const envPath = join(root, entry, '.worktree.local');
    if (envPath === join(exceptPath, '.worktree.local') || !existsSync(envPath)) continue;
    for (const port of readWorktreePorts(envPath)) ports.add(port);
  }
  return ports;
}

function isPortFree(port) {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolvePromise(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolvePromise(true)));
  });
}

function writeWorktreeEnv(worktreePath, details) {
  const lines = [
    '# Generated by `npm run wt`; not tracked.',
    `export INSIGHT_WT_NAME=${shellQuote(details.name)}`,
    `export INSIGHT_WT_BRANCH=${shellQuote(details.branch)}`,
    `export INSIGHT_WT_BASE=${shellQuote(details.base)}`,
    `export INSIGHT_WT_SESSION=${shellQuote(details.session)}`,
    `export INSIGHT_WT_DEPS=${shellQuote(details.dependencies ?? 'managed')}`,
    `export INSIGHT_WT_PORT=${details.devPort}`,
    `export INSIGHT_E2E_PORT=${details.e2ePort}`,
  ];
  atomicWrite(join(worktreePath, '.worktree.local'), `${lines.join('\n')}\n`);
}

function setWorktreeDependencyMode(worktreePath, mode) {
  const path = join(worktreePath, '.worktree.local');
  const content = readFileSync(path, 'utf8');
  const line = `export INSIGHT_WT_DEPS=${shellQuote(mode)}`;
  const updated = /^export INSIGHT_WT_DEPS=.*$/m.test(content)
    ? content.replace(/^export INSIGHT_WT_DEPS=.*$/m, line)
    : `${content.trimEnd()}\n${line}\n`;
  atomicWrite(path, updated);
}

function setWorktreeBase(worktreePath, base) {
  const path = join(worktreePath, '.worktree.local');
  const content = readFileSync(path, 'utf8');
  const line = `export INSIGHT_WT_BASE=${shellQuote(base)}`;
  const updated = /^export INSIGHT_WT_BASE=.*$/m.test(content)
    ? content.replace(/^export INSIGHT_WT_BASE=.*$/m, line)
    : `${content.trimEnd()}\n${line}\n`;
  atomicWrite(path, updated);
}

function readWorktreeEnv(worktreePath) {
  const envPath = join(worktreePath, '.worktree.local');
  if (!existsSync(envPath)) return {};
  return readFileSync(envPath, 'utf8')
    .split('\n')
    .map((line) => line.match(/^export ([A-Z0-9_]+)=(.*)$/))
    .filter(Boolean)
    .reduce((values, match) => {
      values[match[1]] = match[2].replace(/^'|'$/g, '');
      return values;
    }, {});
}

function readWorktreePorts(envPath) {
  return readFileSync(envPath, 'utf8')
    .split('\n')
    .map((line) => line.match(/^export (?:INSIGHT_WT_PORT|INSIGHT_E2E_PORT)=(\d+)$/))
    .filter(Boolean)
    .map((match) => Number(match[1]));
}

// --- dependency isolation --------------------------------------------------

// --- dependency compatibility ----------------------------------------------
//
// A symlinked `node_modules` is only safe when it was installed from the same
// lockfiles this worktree checks out for the same Node ABI. Reusing the primary
// checkout's tree while it sits on an older branch makes esbuild/tsc/eslint run
// against a different dependency set, which surfaces as a false "committed cron
// bundles are stale" pre-commit error (or a missing platform optional package).
// The functions below make that state explicit and block work on it.

// Dependency inputs this worktree checks out, up to two levels (root,
// verifier/, sdk/, integrations/*, examples/*). package.json and .npmrc matter
// because npm lifecycle/config changes can produce a different installed tree
// even when package-lock.json is byte-identical.
function dependencyFilesUnder(root) {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (depth > 0 && !SKIP_DEPENDENCY_DIRS.has(entry.name)) {
          walk(join(dir, entry.name), depth - 1);
        }
        continue;
      }
      if (['package.json', 'package-lock.json', '.npmrc'].includes(entry.name)) {
        found.push(join(root, dir, entry.name));
      }
    }
  };
  walk('', 2);
  return found.sort();
}

// Identity of the dependency set a checkout is entitled to: lockfile bytes
// (with their relative path) plus the native ABI that installed binaries were
// built for. Two trees with the same fingerprint are byte-compatible inputs.
function dependencyFingerprint(root) {
  const hash = createHash('sha256');
  for (const file of dependencyFilesInDirectory(root)) {
    hash.update(relative(root, file));
    hash.update('\0');
    hash.update(readFileSync(file));
    hash.update('\0');
  }
  hash.update(
    `${process.platform}-${process.arch}-node-${process.version}-modules-${process.versions.modules}`
  );
  for (const key of [
    'NPM_CONFIG_OMIT',
    'NPM_CONFIG_PRODUCTION',
    'NPM_CONFIG_OPTIONAL',
    'NPM_CONFIG_LEGACY_PEER_DEPS',
    'NPM_CONFIG_INSTALL_LINKS',
    'npm_config_omit',
    'npm_config_production',
    'npm_config_optional',
    'npm_config_legacy_peer_deps',
    'npm_config_install_links',
  ]) {
    hash.update(`${key}=${process.env[key] ?? ''}\0`);
  }
  return hash.digest('hex').slice(0, 16);
}

function dependencyFilesInDirectory(root) {
  return ['package.json', 'package-lock.json', '.npmrc']
    .map((name) => join(root, name))
    .filter((path) => existsSync(path))
    .sort();
}

function packageMatchesPlatform(entry) {
  const test = (list, actual) => {
    if (!Array.isArray(list) || list.length === 0) return true;
    const denied = list.filter((value) => value.startsWith('!')).map((value) => value.slice(1));
    if (denied.includes(actual)) return false;
    const allowed = list.filter((value) => !value.startsWith('!'));
    return allowed.length === 0 ? true : allowed.includes(actual);
  };
  return test(entry.os, process.platform) && test(entry.cpu, process.arch);
}

// npm records every package it installed in node_modules/.package-lock.json.
// Compare that record with the lockfile this checkout expects, including the
// platform optional binary (esbuild's native package is the common casualty of
// an install run with --omit=optional or copied from another machine).
function installedDependenciesIssue(root) {
  const modules = join(root, 'node_modules');
  let stat;
  try {
    stat = lstatSync(modules);
  } catch {
    return 'node_modules is missing';
  }
  if (stat.isSymbolicLink()) {
    return hasWorkspaces(root)
      ? 'workspace node_modules cannot be shared by symlink because package links are checkout-relative'
      : null;
  }
  const installedPath = join(modules, '.package-lock.json');
  if (!existsSync(installedPath)) {
    return 'node_modules has no .package-lock.json, so npm never finished an install here';
  }
  let wanted;
  let installed;
  try {
    const lockPath = join(root, 'package-lock.json');
    wanted = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')) : { packages: {} };
    installed = JSON.parse(readFileSync(installedPath, 'utf8'));
  } catch {
    return 'package-lock.json or node_modules/.package-lock.json contains invalid JSON';
  }
  const wantedPackages = wanted.packages ?? {};
  if (typeof wantedPackages !== 'object' || Array.isArray(wantedPackages)) {
    return 'package-lock.json has an invalid packages map';
  }
  const workspaceIssue = workspaceLinksIssue(root, wantedPackages);
  if (workspaceIssue) return workspaceIssue;
  const installedPackages = installed.packages ?? {};
  if (typeof installedPackages !== 'object' || Array.isArray(installedPackages)) {
    return 'node_modules/.package-lock.json has an invalid packages map';
  }
  const missing = [];
  const mismatched = [];
  const ancestorsMissing = (path) => {
    // node_modules/a/node_modules/b -> ["node_modules/a"]
    const out = [];
    let index = path.indexOf('/node_modules/');
    while (index !== -1) {
      out.push(path.slice(0, index));
      index = path.indexOf('/node_modules/', index + 1);
    }
    return out;
  };
  for (const [path, entry] of Object.entries(wantedPackages)) {
    if (!path || entry.link) continue;
    const skip = ancestorsMissing(path).some((ancestor) => !installedPackages[ancestor]);
    // A missing parent (usually a platform-specific optional package) is
    // reported once; its transitive children are not separate problems.
    if (skip) continue;
    if (entry.optional && !packageMatchesPlatform(entry)) continue;
    const actual = installedPackages[path];
    if (!actual) {
      // Top-level optional packages for another platform are expected to be
      // absent; only report optional packages that match this platform.
      if (entry.optional && !packageMatchesPlatform(entry)) continue;
      missing.push(path);
    } else if (entry.version && actual.version && entry.version !== actual.version) {
      mismatched.push(`${path} (want ${entry.version}, have ${actual.version})`);
    }
  }
  if (missing.length === 0 && mismatched.length === 0) return null;
  const sample = [...missing.slice(0, 4), ...mismatched.slice(0, 4)].join(', ');
  return `${missing.length + mismatched.length} package(s) do not match the lockfile: ${sample}${
    missing.length + mismatched.length > 8 ? ', ...' : ''
  }`;
}

// Describe how this worktree's node_modules was obtained and whether it is a
// valid input for its own lockfile. `compatible` is what `typecheck`, `lint`
// and `build:cron:check` need; `reason` is printed instead of a mysterious
// downstream failure.
function dependencyState(worktreePath) {
  const target = join(worktreePath, 'node_modules');
  const desired = dependencyFingerprint(worktreePath);
  const env = readWorktreeEnv(worktreePath);
  if (env.INSIGHT_WT_DEPS === 'docs') {
    try {
      return {
        mode: 'docs-tools',
        label: 'docs-tools',
        compatible: true,
        source: realpathSync(target),
        fingerprint: desired,
        reason: null,
      };
    } catch {
      return {
        mode: 'docs-only',
        label: 'docs-only',
        compatible: true,
        source: null,
        fingerprint: desired,
        reason: null,
      };
    }
  }
  let stat;
  try {
    stat = lstatSync(target);
  } catch {
    return {
      mode: 'missing',
      label: 'missing!',
      compatible: false,
      source: null,
      fingerprint: desired,
      reason: 'node_modules is missing',
    };
  }
  if (stat.isSymbolicLink()) {
    if (hasWorkspaces(worktreePath)) {
      let source = target;
      try {
        source = realpathSync(target);
      } catch {}
      return {
        mode: 'shared',
        label: 'shared-mismatch!',
        compatible: false,
        source,
        fingerprint: desired,
        reason:
          'workspace node_modules contains checkout-relative package links and cannot be shared between worktrees',
      };
    }
    let source;
    try {
      source = realpathSync(target);
    } catch {
      source = target;
    }
    const owner = dirname(source);
    let sourceFingerprint = null;
    let issue = null;
    try {
      sourceFingerprint = dependencyFingerprint(owner);
      issue = installedDependenciesIssue(owner);
    } catch {
      // unreadable source: treat as incompatible below
    }
    const compatible = sourceFingerprint === desired && !issue;
    const reason = !sourceFingerprint
      ? `cannot read the lockfiles behind ${source}`
      : sourceFingerprint !== desired
        ? `the symlink target belongs to ${owner}, whose lockfile/ABI differs from this worktree`
        : issue;
    return {
      mode: 'shared',
      label: compatible ? 'shared' : 'shared-mismatch!',
      compatible,
      source,
      fingerprint: desired,
      sourceFingerprint,
      reason,
    };
  }
  const issue = installedDependenciesIssue(worktreePath);
  return {
    mode: 'isolated',
    label: issue ? 'isolated-broken!' : 'isolated',
    compatible: !issue,
    source: target,
    fingerprint: desired,
    reason: issue,
  };
}

function workspaceLinksIssue(root, packages) {
  if (!hasWorkspaces(root)) return null;
  for (const [packagePath, entry] of Object.entries(packages)) {
    if (!entry.link || !packagePath.startsWith('node_modules/')) continue;
    if (typeof entry.resolved !== 'string')
      return `workspace link ${packagePath} has no resolved workspace path`;
    try {
      const actual = realpathSync(join(root, packagePath));
      const expected = realpathSync(resolve(root, entry.resolved));
      if (actual !== expected) {
        return `workspace link ${packagePath} resolves to ${actual}, expected ${expected} for this checkout`;
      }
    } catch {
      return `workspace link ${packagePath} is missing or broken`;
    }
  }
  return null;
}

function dependencyReport(worktreePath) {
  const env = readWorktreeEnv(worktreePath);
  const task = env.INSIGHT_WT_NAME ?? basename(worktreePath);
  const root = { ...dependencyState(worktreePath), task, directory: '.' };
  const nested =
    env.INSIGHT_WT_DEPS === 'docs'
      ? []
      : nestedDependencyDirs(primaryWorktree().path, worktreePath).map((directory) => ({
          ...dependencyState(join(worktreePath, directory)),
          task,
          directory,
        }));
  const nestedInvalid = nested.filter((state) => !state.compatible).length;
  const nestedShared = nested.filter((state) => state.mode === 'shared').length;
  const nestedIsolated = nested.filter((state) => state.mode === 'isolated').length;
  const suffix = nested.length
    ? `; nested ${nestedShared} shared/${nestedIsolated} isolated${nestedInvalid ? `/${nestedInvalid} invalid` : ''}`
    : '';
  return { ...root, nested, label: `${root.label}${suffix}` };
}

function readDepsState(worktreePath) {
  const path = join(worktreePath, DEPS_STATE_FILE);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function writeDepsState(worktreePath, task, state = dependencyState(worktreePath)) {
  atomicWrite(
    join(worktreePath, DEPS_STATE_FILE),
    `${JSON.stringify(
      {
        task,
        mode: state.mode,
        source: state.source,
        fingerprint: state.fingerprint,
        sourceFingerprint: state.sourceFingerprint ?? null,
        compatible: state.compatible,
        node: process.versions.modules,
        recordedAt: new Date().toISOString(),
      },
      null,
      2
    )}\n`
  );
}

// Can the primary checkout's installed tree truthfully serve this worktree?
function dependencyCompatibility(primaryPath, worktreePath) {
  const desired = dependencyFingerprint(worktreePath);
  const source = dependencyFingerprint(primaryPath);
  if (desired !== source) {
    return {
      ok: false,
      fingerprint: desired,
      reason:
        `the primary checkout (${primaryPath}) has a different dependency set ` +
        `(${source} vs ${desired}); it is probably checked out on another branch`,
    };
  }
  if (hasWorkspaces(worktreePath)) {
    try {
      if (lstatSync(join(primaryPath, 'node_modules')).isSymbolicLink()) {
        return {
          ok: false,
          fingerprint: desired,
          reason:
            'the primary workspace dependency tree is symlinked, so its checkout-relative package links cannot be cloned safely',
        };
      }
    } catch {
      // The completeness check below explains a missing tree.
    }
  }
  const issue = installedDependenciesIssue(primaryPath);
  if (issue) {
    return {
      ok: false,
      fingerprint: desired,
      reason: `the primary node_modules is incomplete: ${issue}`,
    };
  }
  return { ok: true, fingerprint: desired, reason: null };
}

// Hard gate for commands that build, typecheck or commit. A new agent must see
// one actionable sentence, not a stale-bundle or missing-module error.
function assertDependencyCompatibility(worktreePath, slug, label, { changedPaths = null } = {}) {
  const rootState = dependencyState(worktreePath);
  const nestedStates = nestedDependencyDirs(primaryWorktree().path, worktreePath)
    .filter((relativeDir) => {
      if (changedPaths === null) return true;
      const packageDir = relativeDir.replace(/\/node_modules$/, '');
      return changedPaths.some((file) => file === packageDir || file.startsWith(`${packageDir}/`));
    })
    .map((relativeDir) => ({
      directory: relativeDir,
      ...dependencyState(join(worktreePath, relativeDir)),
    }));
  const invalid = [
    ...(rootState.compatible ? [] : [{ directory: '.', ...rootState }]),
    ...nestedStates.filter((state) => !state.compatible),
  ];
  if (invalid.length === 0) return;
  const remedy = `${commandPrefix()} deps ${slug} --isolate`;
  const details = invalid
    .map(
      (state) => `  ${state.directory}: ${state.mode}${state.reason ? ` - ${state.reason}` : ''}`
    )
    .join('\n');
  throw new Error(
    `${label}: node_modules in ${worktreePath} is not valid for this branch.\n` +
      `${details}\n` +
      '  effect: typecheck, lint and build:cron:check would fail or report false stale output.\n' +
      `  fix:    ${remedy}\n` +
      (invalid.some((state) => state.mode === 'missing')
        ? `  note:   an isolated install of this repository is about 1.9 GB; \`${commandPrefix()} cost\` shows usage.`
        : '  note:   the shared tree is read-only; do not run npm install through it.')
  );
}

function recordPrimaryDepsBaseline(primaryPath, slug) {
  const path = join(taskDir(), PRIMARY_DEPS_BASELINE);
  if (existsSync(path)) return;
  mkdirSync(taskDir(), { recursive: true });
  atomicWrite(
    path,
    `${JSON.stringify(
      {
        fingerprint: dependencyFingerprint(primaryPath),
        node: process.versions.modules,
        recordedAt: new Date().toISOString(),
        byTask: slug,
      },
      null,
      2
    )}\n`
  );
}

function primaryDepsStatus(primaryPath) {
  const baselinePath = join(taskDir(), PRIMARY_DEPS_BASELINE);
  let baseline = null;
  try {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch {
    // no baseline yet
  }
  const modules = join(primaryPath, 'node_modules');
  try {
    if (lstatSync(modules).isSymbolicLink()) {
      return {
        changed: true,
        detail: `primary node_modules is a symlink to ${realpathSync(modules)}; a task replaced the primary tree`,
      };
    }
  } catch {
    return { changed: true, detail: 'primary node_modules is missing' };
  }
  const current = dependencyFingerprint(primaryPath);
  if (!baseline?.fingerprint) {
    return { changed: false, detail: 'no baseline recorded yet (the next create records one)' };
  }
  if (baseline.fingerprint !== current) {
    return {
      changed: true,
      detail: `primary dependency set changed since ${baseline.byTask ?? 'create'} recorded it at ${baseline.recordedAt}`,
    };
  }
  return { changed: false, detail: 'matches the recorded baseline' };
}

function worktreeBase(worktreePath) {
  return readWorktreeEnv(worktreePath).INSIGHT_WT_BASE ?? DEFAULT_BASE;
}

// Every tracked or untracked path this worktree differs from its base in. The
// union matters: a brand-new migration or manifest is untracked until staged.
function changedFiles(worktreePath) {
  const base = worktreeBase(worktreePath);
  const files = new Set();
  try {
    const mergeBase = execFileSync('git', ['-C', worktreePath, 'merge-base', base, 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    execFileSync('git', ['-C', worktreePath, 'diff', '--name-only', mergeBase], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean)
      .forEach((file) => files.add(file));
  } catch {
    execFileSync('git', ['-C', worktreePath, 'diff', '--name-only', 'HEAD'], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .forEach((file) => files.add(file));
  }
  execFileSync('git', ['-C', worktreePath, 'ls-files', '--others', '--exclude-standard'], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean)
    .forEach((file) => files.add(file));
  return [...files];
}

function assertDependencyIsolation(worktreePath, label, options = {}) {
  const manifests = changedFiles(worktreePath).filter(isDependencyManifest);
  if (manifests.length === 0) return;
  const shared = manifests
    .map((manifest) => ({ manifest, mode: nodeModulesModeFor(worktreePath, manifest) }))
    .filter((entry) => entry.mode !== 'isolated');
  if (shared.length === 0) return;
  if (options.allowSymlink) {
    console.warn(
      `worktree: ${label} has dependency changes (${manifests.join(', ')}) with shared node_modules; ` +
        'this pollutes every worktree and is only allowed because --shared-deps was passed'
    );
    return;
  }
  throw new Error(
    `${label}: dependency manifests changed (${shared
      .map((entry) => `${entry.manifest} -> ${entry.mode}`)
      .join(', ')}) while node_modules is shared or missing.\n` +
      'Installing through the symlink rewrites every worktree. Do this instead:\n' +
      '  npm run wt -- deps <slug> --isolate   # real node_modules, then npm install\n' +
      'Never run npm install in shared mode.'
  );
}

async function manageDependencies() {
  const slug = normalizeSlug(positional(1));
  const worktreePath = resolveWorktreePath(slug);
  if (!existsSync(worktreePath)) throw new Error(`no worktree for "${slug}"`);

  const manifests = changedFiles(worktreePath).filter(isDependencyManifest);
  const sharedDirs = sharedNodeModulesDirs(worktreePath);
  const state = dependencyState(worktreePath);
  const disk = directorySizeKb(worktreePath);
  const docsOnly = readWorktreeEnv(worktreePath).INSIGHT_WT_DEPS === 'docs';
  console.log(`
Task:      ${slug}
Path:      ${worktreePath}
Mode:      ${state.label}${state.mode === 'shared' ? ' (unsafe for dependency changes)' : ''}
Valid:     ${state.compatible ? 'yes - matches this branch lockfile and Node ABI' : `no - ${state.reason}`}
Shared:    ${sharedDirs.length ? sharedDirs.join(', ') : '(none)'}
Manifests: ${manifests.length ? manifests.join(', ') : '(unchanged)'}
Source:    ${state.mode === 'isolated' ? `${formatSize(disk)} local node_modules` : (state.source ?? 'primary checkout')}
`);

  if (!flag('isolate')) return;
  if (
    sharedDirs.length === 0 &&
    state.mode !== 'docs-only' &&
    state.compatible &&
    manifests.length === 0
  ) {
    console.log('worktree: already isolated; nothing to do');
    return;
  }
  // Install the removed shared dirs plus every directory whose manifest
  // changed. An isolated tree can still be stale when an agent edited the
  // lockfile without installing (`deps --isolate` is the single remedy).
  const installDirs = new Set(sharedDirs);
  for (const manifest of manifests) {
    const directory = manifestDir(manifest);
    installDirs.add(directory && !isWorkspacePackage(worktreePath, directory) ? directory : '');
  }
  if (!docsOnly) {
    for (const directory of nestedDependencyDirs(primaryWorktree().path, worktreePath)) {
      const nested = dependencyState(join(worktreePath, directory));
      if (nested.mode !== 'isolated' || !nested.compatible) installDirs.add(directory);
    }
  }
  if (installDirs.size === 0) installDirs.add('');
  for (const dir of [...installDirs].sort((a, b) => a.split('/').length - b.split('/').length)) {
    const directory = join(worktreePath, dir);
    const target = join(directory, 'node_modules');
    if (pathExistsIncludingSymlink(target)) {
      rmSync(target, { recursive: true, force: true });
    }
    if (sharedDirs.includes(dir)) {
      console.log(`worktree: removed shared node_modules at ${dir || '.'}`);
    }
    const primaryPath = primaryWorktree().path;
    let reused = false;
    if (!dir && hasWorkspaces(worktreePath)) {
      const compatibility = dependencyCompatibility(primaryPath, worktreePath);
      reused =
        (compatibility.ok && cloneWorkspaceDependencyTree(primaryPath, worktreePath)) ||
        Boolean(await cloneWorkspaceDependenciesFromTask(primaryPath, worktreePath));
      if (reused)
        console.log('worktree: cloned matching workspace dependencies with copy-on-write');
    } else {
      reused = await cloneDependencyCache(worktreePath, dir || 'root');
      if (reused)
        console.log(`worktree: cloned the shared ${dir || 'root'} cache with copy-on-write`);
    }
    if (!reused) {
      console.log(`worktree: installing dependencies in ${dir || '.'}`);
      installPackageDirectory(directory, {
        noLock: !existsSync(join(directory, 'package-lock.json')),
      });
    }
  }
  if (readWorktreeEnv(worktreePath).INSIGHT_WT_DEPS === 'docs') {
    setWorktreeDependencyMode(worktreePath, 'managed');
  }
  installHooks(worktreePath);
  const after = dependencyState(worktreePath);
  writeDepsState(worktreePath, slug, after);
  console.log(
    `worktree: dependencies installed (${formatSize(directorySizeKb(worktreePath))}, ${after.label}). ` +
      'npm install now only mutates this worktree.'
  );
  if (!after.compatible) {
    console.warn(
      `worktree: the isolated tree is still not valid for this branch (${after.reason}); ` +
        'run npm ci in this directory before building or committing.'
    );
  }
}

// Any package.json/package-lock.json at any depth (root, verifier/, sdk/,
// examples/*) shares the primary checkout's dependency tree, so a change in
// any of them needs an isolated install in that same directory.
function isDependencyManifest(path) {
  return /(^|\/)(package-lock\.json|package\.json)$/.test(path);
}

function manifestDir(manifest) {
  return manifest.includes('/') ? manifest.slice(0, manifest.lastIndexOf('/')) : '';
}

function nodeModulesModeFor(worktreePath, manifest) {
  const directory = manifestDir(manifest);
  const installDirectory =
    directory && !isWorkspacePackage(worktreePath, directory) ? directory : '';
  const target = join(worktreePath, installDirectory, 'node_modules');
  try {
    return lstatSync(target).isSymbolicLink() ? 'shared' : 'isolated';
  } catch {
    return 'missing';
  }
}

// Every directory in this worktree whose node_modules is still the primary
// checkout's symlink. Mirrors linkNodeModules, so --isolate leaves no shared
// tree behind anywhere in the repo (root, verifier/, sdk/, integrations/, examples/).
function sharedNodeModulesDirs(worktreePath) {
  const dirs = [];
  const walk = (dir, depth) => {
    const target = join(worktreePath, dir, 'node_modules');
    try {
      if (lstatSync(target).isSymbolicLink()) dirs.push(dir);
    } catch {
      // no node_modules here
    }
    if (depth === 0) return;
    let entries = [];
    try {
      entries = readdirSync(join(worktreePath, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        ['node_modules', '.git', '.next', 'coverage'].includes(entry.name)
      ) {
        continue;
      }
      walk(join(dir, entry.name), depth - 1);
    }
  };
  walk('', 2);
  return dirs;
}

function directorySizeKb(targetPath) {
  let bytes = 0;
  const walk = (current) => {
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      return;
    }
    // Do not follow the shared node_modules symlink: an isolated tree must
    // report its own size, not the primary checkout's.
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      let entries = [];
      try {
        entries = readdirSync(current);
      } catch {
        return;
      }
      for (const entry of entries) walk(join(current, entry));
      return;
    }
    bytes += stat.size;
  };
  walk(targetPath);
  return Math.round(bytes / 1024);
}

// directorySizeKb returns KB; format it so the printed unit matches.
function formatSize(kb) {
  if (!Number.isFinite(kb)) return '?';
  if (kb >= 1024 * 1024) return `${(kb / 1024 / 1024).toFixed(1)} GB`;
  return `${Math.max(Math.round(kb / 1024), 1)} MB`;
}

// --- local service observability ------------------------------------------

async function printServices() {
  const root = worktreeRoot();
  const managed = listWorktrees().filter(
    (worktree) =>
      worktree.path.startsWith(`${root}/`) && existsSync(join(worktree.path, '.worktree.local'))
  );
  const header = ['TASK', 'DEV', 'E2E', 'DEV LISTENING', 'E2E LISTENING', 'SUPABASE'];
  const body = [];
  let localSupabase = 0;
  for (const worktree of managed) {
    const env = readWorktreeEnv(worktree.path);
    const dev = Number(env.INSIGHT_WT_PORT);
    const e2e = Number(env.INSIGHT_E2E_PORT);
    const devFree = Number.isFinite(dev) ? await isPortFree(dev) : true;
    const e2eFree = Number.isFinite(e2e) ? await isPortFree(e2e) : true;
    const supabase = supabaseHost(worktree.path);
    if (supabase.local) localSupabase += 1;
    body.push([
      env.INSIGHT_WT_NAME ?? worktree.path.slice(root.length + 1),
      String(dev || '-'),
      String(e2e || '-'),
      Number.isFinite(dev) ? (devFree ? 'no' : 'yes') : '-',
      Number.isFinite(e2e) ? (e2eFree ? 'no' : 'yes') : '-',
      supabase.label,
    ]);
  }

  if (body.length === 0) {
    console.log('services: no managed worktrees');
    return;
  }
  const widths = header.map((column, index) =>
    Math.max(column.length, ...body.map((row) => row[index].length))
  );
  const format = (row) => row.map((cell, index) => cell.padEnd(widths[index])).join('  ');
  console.log(format(header));
  console.log(widths.map((width) => '-'.repeat(width)).join('  '));
  body.forEach((row) => console.log(format(row)));

  const supabasePorts = [54321, 54322, 54323, 54324].filter((port) => !portIsFree(port));
  const containers = supabaseContainers();
  console.log('');
  if (supabasePorts.length > 0 || containers.length > 0) {
    console.log(
      `Shared local Supabase: ports ${supabasePorts.join(', ') || '(none)'}; containers ${containers.join(', ') || '(none)'}`
    );
  }
  if (localSupabase > 1 || (containers.length > 0 && managed.length > 1)) {
    console.log(
      '! Local Supabase is a single shared instance (project_id and ports are fixed in supabase/config.toml).\n' +
        '  Two worktrees must not run `supabase start`/`supabase db reset` at the same time.\n' +
        '  Serialize database work, or point worktrees at the hosted project (this repo uses the hosted URL).'
    );
  } else {
    console.log('No shared local database conflict detected.');
  }
  console.log(
    'Ports come from .worktree.local; `wt e2e` refuses to start when its port is already taken.\n' +
      'If a port is stuck, find the owner with: lsof -nP -iTCP:<port> -sTCP:LISTEN'
  );
}

function supabaseHost(worktreePath) {
  const envPath = join(worktreePath, '.env.local');
  if (!existsSync(envPath)) return { label: '-', local: false };
  try {
    const line = readFileSync(envPath, 'utf8')
      .split('\n')
      .find((entry) => /^NEXT_PUBLIC_SUPABASE_URL=/.test(entry));
    if (!line) return { label: '(unset)', local: false };
    const url = line.slice(line.indexOf('=') + 1).trim();
    const host = url
      .replace(/^https?:\/\//, '')
      .split('/')[0]
      .split(':')[0];
    const local = /^(localhost|127\.0\.0\.1)$/.test(host) || /:54321$/.test(url);
    return { label: local ? `local (${host})` : `hosted (${host})`, local };
  } catch {
    return { label: '-', local: false };
  }
}

function supabaseContainers() {
  try {
    return execFileSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' })
      .split('\n')
      .filter((name) => name.includes('supabase'));
  } catch {
    return [];
  }
}

// Synchronous best-effort port check for reporting (the async one cannot be
// awaited from cleanup/status paths).
function portIsFree(port) {
  try {
    const result = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
    });
    return result.status !== 0 || !result.stdout.trim();
  } catch {
    return true;
  }
}

// --- git helpers -----------------------------------------------------------

function git(gitArgs, options = {}) {
  return execFileSync('git', gitArgs, {
    cwd: primaryWorktree().path,
    encoding: 'utf8',
    stdio: options.stdio ?? 'pipe',
  });
}

function run(file, runArgs, options) {
  const result = spawnSync(file, runArgs, { stdio: 'inherit', ...options });
  if (result.status !== 0) throw new Error(`${file} ${runArgs.join(' ')} failed`);
}

function repoRoot() {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  }).trim();
}

// git reports real paths, so `/tmp/...` and `/private/tmp/...` must compare equal.
function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function listWorktrees() {
  const output = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: repoRoot(),
    encoding: 'utf8',
  });
  return output
    .split('\n\n')
    .filter((block) => block.trim())
    .map((block) => {
      const lines = block.split('\n');
      const branchLine = lines.find((line) => line.startsWith('branch '));
      return {
        path: canonicalPath(lines[0].replace(/^worktree /, '')),
        branch: branchLine ? branchLine.replace(/^branch refs\/heads\//, '') : '(detached)',
      };
    });
}

function primaryWorktree() {
  const commonDir = execFileSync(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
    }
  ).trim();
  const path = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
  return { path, name: basename(path) };
}

function repoHasScript(name) {
  try {
    const pkg = JSON.parse(readFileSync(join(primaryWorktree().path, 'package.json'), 'utf8'));
    return Boolean(pkg.scripts?.[name]);
  } catch {
    return false;
  }
}

// In Insight the script is exposed as `npm run wt`. In a repository that has not
// added that script (PriorSeal), print the exact `node <script>` invocation instead
// of handing the agent a command that does not exist.
function commandPrefix() {
  if (repoHasScript('wt')) return 'npm run wt --';
  return `node ${shellQuote(fileURLToPath(import.meta.url))}`;
}

function branchExists(branch) {
  try {
    execFileSync('git', ['rev-parse', '--verify', `refs/heads/${branch}`], {
      cwd: primaryWorktree().path,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function resolveCommit(ref) {
  try {
    return git(['rev-parse', '--verify', `${ref}^{commit}`]).trim();
  } catch {
    throw new Error(`base ref "${ref}" does not exist locally`);
  }
}

function countDirty(worktreePath) {
  try {
    return execFileSync('git', ['-C', worktreePath, 'status', '--porcelain'], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean).length;
  } catch {
    return 0;
  }
}

// --- orchestration helpers ---------------------------------------------------

function commonDir() {
  return execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  }).trim();
}

function lockDir() {
  return join(commonDir(), 'insight-wt.lock');
}

// Repository mutations use one short lock. Slow installs use a lock keyed by
// the dependency fingerprint, and shipping uses a task lock, so unrelated
// tasks never queue behind npm or pre-push hooks.
async function withLock(label, work) {
  return withNamedLock('repo', label, work);
}

async function withNamedLock(key, label, work) {
  const dir = key === 'repo' ? lockDir() : join(commonDir(), 'insight-wt-locks', `${key}.lock`);
  mkdirSync(dirname(dir), { recursive: true });
  const startedAt = Date.now();
  const lockToken = randomUUID();
  let lockOwnerIdentity;
  for (;;) {
    const acquired = await withLockAcquisitionGate(dir, key, label, startedAt, () => {
      try {
        mkdirSync(dir);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const lock = inspectLock(dir);
        if (!lock.exists) {
          mkdirSync(dir);
        } else if (lock.stale) {
          assertDirectoryContents(dir, ['meta.json']);
          console.warn(
            `worktree: clearing ${lock.ownerDead ? 'abandoned' : 'incomplete stale'} lock from ${
              lock.owner?.command ?? label
            } (pid ${lock.owner?.pid ?? '?'})`
          );
          try {
            rmSync(dir, { recursive: true });
          } catch (removeError) {
            if (removeError.code !== 'ENOENT') throw removeError;
          }
          mkdirSync(dir);
        } else {
          return false;
        }
      }

      const owner = {
        pid: process.pid,
        command: label,
        startedAt: Date.now(),
        cwd: process.cwd(),
        token: lockToken,
      };
      const lockStat = lstatSync(dir);
      writeFileSync(join(dir, 'meta.json'), JSON.stringify(owner));
      lockOwnerIdentity = { dev: lockStat.dev, ino: lockStat.ino, ...owner };
      return true;
    });
    if (acquired) break;
    if (Date.now() - startedAt > LOCK_WAIT_MS) {
      const owner = readLockOwner(dir);
      throw new Error(
        `another worktree command is running (${owner?.command ?? 'unknown'}, pid ${owner?.pid ?? '?'}); stop all worktree manager and affected task processes, inspect with '${commandPrefix()} lock-recover show ${key}', then apply only the displayed --lock-token/--lock-id with --confirm-quiesced when the target lock is manualStale`
      );
    }
    await sleep(1000);
  }
  try {
    return await work();
  } finally {
    await withLockAcquisitionGate(dir, key, label + ' release', Date.now(), () => {
      const current = inspectLock(dir);
      if (
        !lockOwnerIdentity ||
        !current.exists ||
        current.dev !== lockOwnerIdentity.dev ||
        current.ino !== lockOwnerIdentity.ino ||
        current.owner?.pid !== lockOwnerIdentity.pid ||
        current.owner?.command !== label ||
        current.owner?.startedAt !== lockOwnerIdentity.startedAt ||
        current.owner?.token !== lockToken
      ) {
        throw new Error('worktree lock identity or owner changed before release; preserving it');
      }
      assertDirectoryContents(dir, ['meta.json']);
      rmSync(dir, { recursive: true });
    });
  }
}

// The gate serializes every acquisition and stale-lock decision for this name.
// Its owner token lets reapers and the release path distinguish this generation
// from a replacement at the same path.
async function withLockAcquisitionGate(dir, key, label, startedAt, acquire) {
  const gateDir = `${dir}.acquire`;
  const gateToken = randomUUID();
  for (;;) {
    try {
      mkdirSync(gateDir);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const gate = inspectLock(gateDir);
      if (!gate.exists) continue;
      if (gate.stale && recoverStaleAcquisitionGate(gateDir, gate)) continue;
      if (Date.now() - startedAt > LOCK_WAIT_MS) {
        const recoveryDir = join(gateDir, '.recovery');
        throw new Error(
          `worktree lock acquisition gate is busy (${gateDir}, pid ${gate.owner?.pid ?? '?'}, token ${gate.owner?.token ?? '?'}); stop all worktree manager and affected task processes, inspect with '${commandPrefix()} lock-recover show ${key}', then apply only the displayed --gate-token/--gate-id and --marker-token/--marker-id values with --confirm-quiesced (recovery marker: ${existsSync(recoveryDir) ? 'present' : 'absent'})`
        );
      }
      await sleep(25);
    }
  }

  try {
    writeFileSync(
      join(gateDir, 'meta.json'),
      JSON.stringify({
        pid: process.pid,
        command: `${label} acquisition`,
        startedAt: Date.now(),
        cwd: process.cwd(),
        token: gateToken,
      })
    );
    return acquire();
  } finally {
    const owner = readLockOwner(gateDir);
    if (owner?.token === gateToken) {
      assertDirectoryContents(gateDir, ['meta.json']);
      rmSync(gateDir, { recursive: true, force: true });
    }
  }
}

function recoverStaleAcquisitionGate(gateDir, snapshot) {
  if (
    !snapshot.ownerDead ||
    typeof snapshot.owner?.token !== 'string' ||
    typeof snapshot.owner?.startedAt !== 'number' ||
    !Number.isFinite(snapshot.owner.startedAt)
  ) {
    return false;
  }
  const recoveryDir = join(gateDir, '.recovery');
  try {
    mkdirSync(recoveryDir);
  } catch (error) {
    if (error.code === 'EEXIST' || error.code === 'ENOENT') return false;
    throw error;
  }

  const recoveryToken = randomUUID();
  const recoveryIdentity = lstatSync(recoveryDir);
  let gateRemoved = false;
  try {
    writeFileSync(
      join(recoveryDir, 'meta.json'),
      JSON.stringify({
        pid: process.pid,
        command: 'recover acquisition gate',
        startedAt: Date.now(),
        cwd: process.cwd(),
        token: recoveryToken,
        gateToken: snapshot.owner.token,
      })
    );

    // Creating the recovery marker changes the directory mtime. Recheck the
    // original age with the same token and inode so a stale snapshot can never
    // remove a replacement gate.
    const current = inspectLock(gateDir, { directoryMtimeMs: snapshot.mtimeMs });
    const marker = inspectLock(recoveryDir);
    if (
      !current.exists ||
      !current.stale ||
      !current.ownerDead ||
      current.owner?.token !== snapshot.owner.token ||
      current.owner?.startedAt !== snapshot.owner.startedAt ||
      current.dev !== snapshot.dev ||
      current.ino !== snapshot.ino ||
      !marker.exists ||
      marker.owner?.token !== recoveryToken ||
      marker.owner?.gateToken !== snapshot.owner.token ||
      marker.owner?.pid !== process.pid ||
      marker.dev !== recoveryIdentity.dev ||
      marker.ino !== recoveryIdentity.ino
    ) {
      return false;
    }
    assertDirectoryContents(gateDir, ['.recovery', 'meta.json']);
    assertDirectoryContents(recoveryDir, ['meta.json']);
    rmSync(gateDir, { recursive: true });
    gateRemoved = true;
    console.warn(
      `worktree: cleared abandoned acquisition gate from ${
        current.owner?.command ?? 'unknown'
      } (pid ${current.owner?.pid ?? '?'}, token ${current.owner.token})`
    );
    return true;
  } finally {
    if (!gateRemoved) {
      const marker = readLockOwner(recoveryDir);
      const currentMarkerStat = lstatOrNull(recoveryDir);
      if (
        currentMarkerStat?.dev === recoveryIdentity.dev &&
        currentMarkerStat.ino === recoveryIdentity.ino &&
        (!marker || marker.token === recoveryToken)
      ) {
        assertDirectoryContents(recoveryDir, ['meta.json']);
        rmSync(recoveryDir, { recursive: true, force: true });
      }
    }
  }
}

function recoverLockGate() {
  const mode = positional(1);
  const key = positional(2);
  if (mode !== 'show' && mode !== 'apply') {
    throw new Error('usage: lock-recover <show|apply> <repo|lock-key> [identity flags]');
  }
  if (!key || (key !== 'repo' && !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(key))) {
    throw new Error('lock-recover requires "repo" or a named lock key');
  }

  const targetDir =
    key === 'repo' ? lockDir() : join(commonDir(), 'insight-wt-locks', key + '.lock');
  const gateDir = targetDir + '.acquire';
  const recoveryDir = join(gateDir, '.recovery');
  const lock = inspectLock(targetDir);
  const gate = inspectLock(gateDir);
  const marker = inspectLock(recoveryDir);

  if (mode === 'show') {
    console.log(
      JSON.stringify(
        {
          key,
          lock: lockRecoverySummary(targetDir, lock),
          gate: lockRecoverySummary(gateDir, gate),
          marker: lockRecoverySummary(recoveryDir, marker),
        },
        null,
        2
      )
    );
    return;
  }

  if (!flag('confirm-quiesced')) {
    throw new Error(
      'lock-recover apply requires --confirm-quiesced after stopping all worktree manager and affected task processes'
    );
  }
  const lockIdentity = selectManualLockIdentity('lock');
  const gateIdentity = selectManualLockIdentity('gate');
  const markerIdentity = selectManualLockIdentity('marker');
  if (!lockIdentity && !gateIdentity && !markerIdentity) {
    throw new Error(
      'lock-recover apply requires --lock-id/--lock-token or --gate-id/--gate-token from show'
    );
  }
  if (markerIdentity && !gateIdentity) {
    throw new Error('recovery marker identity requires the matching gate identity too');
  }
  if (lockIdentity && gateIdentity) {
    throw new Error('recover the target lock and acquisition gate in separate operations');
  }
  if (lockIdentity) {
    if (!lock.exists) throw new Error('no target lock exists for ' + key);
    if (gate.exists || marker.exists) {
      throw new Error('an acquisition gate or recovery marker exists; recover it first');
    }
    assertOwnerStopped(lock.owner, 'lock', lock.manualStale);
    assertManualLockIdentity(lock, 'lock', lockIdentity);
  }
  if (gateIdentity) {
    if (!gate.exists) throw new Error('no acquisition gate exists for ' + key);
    assertOwnerStopped(gate.owner, 'gate', gate.manualStale);
    assertManualLockIdentity(gate, 'gate', gateIdentity);
    if (marker.exists) {
      if (!markerIdentity) {
        throw new Error(
          'recovery marker exists; supply its exact --marker-token or --marker-id from show'
        );
      }
      assertOwnerStopped(marker.owner, 'recovery marker', marker.manualStale);
      assertManualLockIdentity(marker, 'recovery marker', markerIdentity);
    }
  } else if (marker.exists) {
    throw new Error(
      'recovery marker exists without a selected gate; inspect the complete lock state'
    );
  }

  if (lockIdentity) {
    return withManualLockRecoveryGate(targetDir, key, (recoveryGate) => {
      const currentLock = inspectLock(targetDir);
      assertOwnerStopped(currentLock.owner, 'lock', currentLock.manualStale);
      assertManualLockIdentity(currentLock, 'lock', lockIdentity);
      if (
        !sameLockIdentity(lock, currentLock) ||
        !sameLockOwner(lock.owner, currentLock.owner) ||
        !currentLock.manualStale
      ) {
        throw new Error(
          'target lock identity or stale age changed during manual recovery; inspect it again'
        );
      }
      assertNoLiveLockOwners(recoveryGate);
      assertManualRecoveryGate(targetDir + '.acquire', recoveryGate);
      assertDirectoryContents(
        targetDir,
        existsSync(join(targetDir, 'meta.json')) ? ['meta.json'] : []
      );
      rmSync(targetDir, { recursive: true });
      console.warn(
        'worktree: manual recovery cleared the matching target lock for ' +
          key +
          '; its owner and affected processes were confirmed stopped'
      );
    });
  }

  assertNoLiveLockOwners();
  const currentGate = inspectLock(gateDir);
  const currentMarker = inspectLock(recoveryDir);
  if (
    gateIdentity &&
    (!sameLockIdentity(gate, currentGate) ||
      !sameLockOwner(gate.owner, currentGate.owner) ||
      !currentGate.manualStale)
  ) {
    throw new Error('gate identity changed during manual recovery; inspect it again');
  }
  if (
    gateIdentity &&
    marker.exists &&
    (!sameLockIdentity(marker, currentMarker) ||
      !sameLockOwner(marker.owner, currentMarker.owner) ||
      !currentMarker.manualStale)
  ) {
    throw new Error('recovery marker identity changed during manual recovery; inspect it again');
  }

  if (gateIdentity) {
    assertDirectoryContents(
      gateDir,
      marker.exists
        ? ['.recovery', ...(existsSync(join(gateDir, 'meta.json')) ? ['meta.json'] : [])]
        : gate.owner || existsSync(join(gateDir, 'meta.json'))
          ? ['meta.json']
          : []
    );
  }
  if (gateIdentity && marker.exists) {
    assertDirectoryContents(
      recoveryDir,
      existsSync(join(recoveryDir, 'meta.json')) ? ['meta.json'] : []
    );
    rmSync(recoveryDir, { recursive: true });
  }
  if (gateIdentity) rmSync(gateDir, { recursive: true });
  console.warn(
    'worktree: manual recovery cleared matching ' +
      [
        lockIdentity && 'target lock',
        gateIdentity && 'acquisition gate',
        gateIdentity && marker.exists && 'recovery marker',
      ]
        .filter(Boolean)
        .join(', ') +
      ' for ' +
      key +
      '; owners and affected processes were confirmed stopped'
  );
}

function withManualLockRecoveryGate(targetDir, key, recover) {
  const gateDir = targetDir + '.acquire';
  const token = randomUUID();
  const startedAt = Date.now();
  try {
    mkdirSync(gateDir);
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(
        'acquisition gate exists for ' +
          key +
          '; inspect and recover that gate before the target lock'
      );
    }
    throw error;
  }

  const gateStat = lstatSync(gateDir);
  const recoveryGate = { token, startedAt, dev: gateStat.dev, ino: gateStat.ino };
  try {
    writeFileSync(
      join(gateDir, 'meta.json'),
      JSON.stringify({
        pid: process.pid,
        command: 'manual lock recovery acquisition',
        startedAt,
        cwd: process.cwd(),
        token,
      })
    );
    assertManualRecoveryGate(gateDir, recoveryGate);
    return recover(recoveryGate);
  } finally {
    const current = inspectLock(gateDir);
    if (
      current.dev === recoveryGate.dev &&
      current.ino === recoveryGate.ino &&
      current.owner?.pid === process.pid &&
      current.owner?.token === token &&
      current.owner?.startedAt === startedAt
    ) {
      assertDirectoryContents(gateDir, ['meta.json']);
      rmSync(gateDir, { recursive: true });
    }
  }
}

function assertManualRecoveryGate(gateDir, recoveryGate) {
  const gate = inspectLock(gateDir);
  if (
    !gate.exists ||
    gate.dev !== recoveryGate.dev ||
    gate.ino !== recoveryGate.ino ||
    gate.owner?.pid !== process.pid ||
    gate.owner?.startedAt !== recoveryGate.startedAt ||
    gate.owner?.token !== recoveryGate.token ||
    gate.owner?.command !== 'manual lock recovery acquisition'
  ) {
    throw new Error('manual recovery acquisition gate identity changed; recovery stopped');
  }
  assertDirectoryContents(gateDir, ['meta.json']);
}

function selectManualLockIdentity(kind) {
  const token = option(kind + '-token');
  const id = option(kind + '-id');
  if (token && id) throw new Error('supply only one identity form for the ' + kind);
  return token ?? id;
}

function lockRecoverySummary(path, lock, manualStale = lock.manualStale) {
  const now = Date.now();
  return {
    path,
    exists: lock.exists,
    stale: lock.stale,
    manualStale: manualStale ?? false,
    directoryMtime: typeof lock.mtimeMs === 'number' ? new Date(lock.mtimeMs).toISOString() : null,
    directoryAgeMs: typeof lock.mtimeMs === 'number' ? Math.max(0, now - lock.mtimeMs) : null,
    metadataMtime:
      typeof lock.metadataMtimeMs === 'number'
        ? new Date(lock.metadataMtimeMs).toISOString()
        : null,
    metadataAgeMs:
      typeof lock.metadataMtimeMs === 'number' ? Math.max(0, now - lock.metadataMtimeMs) : null,
    identity:
      lock.exists && lock.dev !== undefined ? String(lock.dev) + ':' + String(lock.ino) : null,
    owner: lock.owner
      ? {
          pid: lock.owner.pid,
          command: lock.owner.command,
          startedAt: lock.owner.startedAt,
          token: lock.owner.token,
          gateToken: lock.owner.gateToken,
        }
      : null,
  };
}

function assertOwnerStopped(owner, label, stale) {
  if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && pidAlive(owner.pid)) {
    throw new Error(label + ' owner pid ' + owner.pid + ' is still alive; do not recover it');
  }
  if (!stale) {
    throw new Error(
      label + ' metadata or directory is fresh; wait for the stale threshold before recovery'
    );
  }
}

function assertDirectoryContents(path, expectedEntries) {
  const actualEntries = readdirSync(path, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name)
  );
  const expected = [...expectedEntries].sort();
  if (
    actualEntries.length !== expected.length ||
    actualEntries.some((entry, index) => entry.name !== expected[index])
  ) {
    throw new Error(
      'unexpected files in lock state at ' + path + '; recovery stopped without deleting it'
    );
  }
  for (const entry of actualEntries) {
    const validType = entry.name === '.recovery' ? entry.isDirectory() : entry.isFile();
    if (!validType) {
      throw new Error(
        'unexpected file type in lock state at ' +
          join(path, entry.name) +
          '; recovery stopped without deleting it'
      );
    }
  }
}

function assertManualLockIdentity(lock, label, suppliedIdentity) {
  const expected =
    lock.owner?.token ??
    (lock.dev !== undefined ? String(lock.dev) + ':' + String(lock.ino) : null);
  if (!expected || suppliedIdentity !== expected) {
    throw new Error(
      label +
        ' identity mismatch; run lock-recover show and supply the exact displayed token or dev:ino'
    );
  }
}

function sameLockIdentity(left, right) {
  return Boolean(
    left.exists &&
    right.exists &&
    left.dev !== undefined &&
    right.dev !== undefined &&
    left.dev === right.dev &&
    left.ino === right.ino
  );
}

function sameLockOwner(left, right) {
  if (!left || !right) return left === right;
  return (
    left.pid === right.pid &&
    left.startedAt === right.startedAt &&
    left.token === right.token &&
    left.gateToken === right.gateToken
  );
}

function assertNoLiveLockOwners(manualRecoveryGate) {
  const root = commonDir();
  const lockPaths = [lockDir()];
  const namedLockDir = join(root, 'insight-wt-locks');
  try {
    for (const entry of readdirSync(namedLockDir)) {
      if (entry.endsWith('.lock')) lockPaths.push(join(namedLockDir, entry));
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  for (const lockPath of lockPaths) {
    const gateDir = lockPath + '.acquire';
    for (const path of [lockPath, gateDir, join(gateDir, '.recovery')]) {
      const owner = readLockOwner(path);
      if (
        manualRecoveryGate &&
        owner &&
        owner.token === manualRecoveryGate.token &&
        owner.pid === process.pid &&
        owner.startedAt === manualRecoveryGate.startedAt &&
        owner.command === 'manual lock recovery acquisition'
      ) {
        continue;
      }
      if (owner) assertOwnerIsDead(owner, 'lock');
    }
  }
}

function assertOwnerIsDead(owner, label) {
  if (!Number.isSafeInteger(owner.pid) || owner.pid < 1) {
    throw new Error(label + ' metadata has no verifiable pid');
  }
  if (pidAlive(owner.pid)) throw new Error(label + ' owner pid ' + owner.pid + ' is still alive');
}

function inspectLock(dir, { directoryMtimeMs } = {}) {
  let lockStat;
  try {
    lockStat = lstatSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false };
    throw error;
  }
  if (!lockStat.isDirectory()) return { exists: true, owner: null, ownerDead: false, stale: false };

  const owner = readLockOwner(dir);
  const now = Date.now();
  const lockFresh = now - (directoryMtimeMs ?? lockStat.mtimeMs) <= LOCK_TTL_MS;
  const startedAtFresh =
    typeof owner?.startedAt === 'number' && now - owner.startedAt <= LOCK_TTL_MS;
  let metadataFileFresh = false;
  let metadataMtimeMs;
  let metadataInvalid = false;
  try {
    const metadataStat = lstatSync(join(dir, 'meta.json'));
    metadataMtimeMs = metadataStat.mtimeMs;
    metadataFileFresh = now - metadataStat.mtimeMs <= LOCK_TTL_MS;
    metadataInvalid =
      !metadataStat.isFile() ||
      metadataStat.isSymbolicLink() ||
      !Number.isSafeInteger(owner?.pid) ||
      owner.pid < 1 ||
      typeof owner?.startedAt !== 'number' ||
      !Number.isFinite(owner.startedAt);
  } catch (error) {
    if (error.code === 'ENOENT') metadataInvalid = true;
    else throw error;
  }

  const hasPid = Number.isSafeInteger(owner?.pid) && owner.pid > 0;
  const ownerLive = hasPid && pidAlive(owner.pid);
  const ownerDead = hasPid && !ownerLive;
  const ageStale = !lockFresh && !startedAtFresh && !metadataFileFresh;
  return {
    exists: true,
    owner,
    ownerDead,
    stale: !metadataInvalid && !ownerLive && ageStale,
    manualStale: ageStale,
    dev: lockStat.dev,
    ino: lockStat.ino,
    mtimeMs: lockStat.mtimeMs,
    metadataMtimeMs,
  };
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function gitNetwork(gitArgs) {
  const direct = spawnSync('git', gitArgs, { cwd: primaryWorktree().path, stdio: 'inherit' });
  if (direct.status === 0) return;
  if (!localProxyAvailable()) throw new Error(`git ${gitArgs.join(' ')} failed`);

  console.warn(
    'worktree: direct Git connection failed; retrying through the configured local proxy'
  );
  const proxy = 'http://127.0.0.1:7890';
  const retried = spawnSync(
    'git',
    ['-c', `http.proxy=${proxy}`, '-c', `https.proxy=${proxy}`, ...gitArgs],
    { cwd: primaryWorktree().path, stdio: 'inherit' }
  );
  if (retried.status !== 0)
    throw new Error(`git ${gitArgs.join(' ')} failed through the local proxy`);
}

async function fetchOrigin({ freshForMs = 0 } = {}) {
  return withNamedLock('git-fetch', 'fetch-origin', async () => {
    const fetchedAtPath = join(taskDir(), '.last-fetch');
    if (freshForMs > 0) {
      try {
        const fetchedAt = Date.parse(readFileSync(fetchedAtPath, 'utf8').trim());
        const age = Date.now() - fetchedAt;
        if (Number.isFinite(fetchedAt) && age >= 0 && age < freshForMs) {
          console.log('worktree: reusing the recent origin fetch from another task setup');
          return;
        }
      } catch {
        // No successful fetch was recorded yet.
      }
    }
    gitNetwork(['fetch', 'origin', '--prune']);
    mkdirSync(taskDir(), { recursive: true });
    atomicWrite(fetchedAtPath, `${new Date().toISOString()}\n`);
  });
}

function localProxyAvailable() {
  const result = spawnSync('nc', ['-z', '-w', '1', '127.0.0.1', '7890'], { stdio: 'ignore' });
  return result.status === 0;
}

function ghExecFileSync(ghArgs, options = {}) {
  try {
    return execFileSync('gh', ghArgs, options);
  } catch (directError) {
    if (!localProxyAvailable()) throw directError;
    const proxy = 'http://127.0.0.1:7890';
    console.warn(
      'worktree: direct GitHub connection failed; retrying through the configured local proxy'
    );
    const env = {
      ...process.env,
      ...(options.env ?? {}),
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      http_proxy: proxy,
      https_proxy: proxy,
    };
    return execFileSync('gh', ghArgs, { ...options, env });
  }
}

function readLockOwner(dir) {
  const path = join(dir, 'meta.json');
  let metadataStat;
  try {
    metadataStat = lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!metadataStat.isFile() || metadataStat.isSymbolicLink()) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ENOENT') return null;
    throw error;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function taskDir() {
  return join(commonDir(), TASK_DIR);
}

function claimPath(slug) {
  return join(taskDir(), `${slug}.json`);
}

function readClaims() {
  try {
    return readdirSync(taskDir())
      .filter((file) => file.endsWith('.json'))
      .map((file) => {
        try {
          return JSON.parse(readFileSync(join(taskDir(), file), 'utf8'));
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function writeClaim({ slug, branch, session, worktree, paths, goal }) {
  const existing = readClaims().find((claim) => claim.slug === slug);
  const claim = {
    slug,
    branch,
    session,
    worktree: worktree ?? existing?.worktree ?? '',
    paths: paths ?? existing?.paths ?? [],
    goal: goal || existing?.goal || '',
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  mkdirSync(taskDir(), { recursive: true });
  atomicWrite(claimPath(slug), `${JSON.stringify(claim, null, 2)}\n`);
  return claim;
}

function removeClaim(slug) {
  try {
    rmSync(claimPath(slug), { force: true });
  } catch {
    // claim already gone
  }
}

function claimIsStale(claim) {
  const updatedAt = Date.parse(claim.updatedAt ?? '');
  if (Number.isNaN(updatedAt)) return true;
  return Date.now() - updatedAt > CLAIM_STALE_MS;
}

function mergedPrHeads() {
  if (!mergedPrCache) mergedPrCache = fetchMergedPrHeads();
  return mergedPrCache;
}

// A claim can be released as soon as its work has landed on the merge target.
// Without this, a merged PR keeps blocking the exact paths it touched until the
// claim goes stale, which forced manual --override in multi-session runs.
//
// Rebase merges rewrite SHAs, so a merged PR is the only landing proof that is
// safe for a live claim. Ancestry, tree equality and an empty commit range also
// describe a brand-new zero-commit branch, so they count only once the worktree
// is gone and the claim is stale.
function claimLandingReason(claim, mergedPrs = mergedPrHeads()) {
  if (!claim.branch) return null;
  const key = `${claim.branch}|${claim.updatedAt ?? ''}`;
  if (claimLandingCache.has(key)) return claimLandingCache.get(key);

  let reason = null;
  const stale = claimIsStale(claim);
  const live = listWorktrees().some((worktree) => worktree.branch === claim.branch);
  if (!branchExists(claim.branch)) {
    if (mergedPrs.has(claim.branch)) reason = 'branch-gone-pr-merged';
    else if (stale) reason = 'branch-gone-stale-claim';
  } else {
    const verdict = classifyBranch(claim.branch, DEFAULT_BASE, mergedPrs);
    // A zero-commit branch has the same tree as main and may be an ancestor of
    // main, and a brand-new worktree can look "content-identical" before any
    // work starts. Only a merged PR proves a live task is finished; tree/range
    // proofs are safe once the worktree is gone and the claim is stale.
    const proofIsSafe = verdict.reason === 'pr-merged' || (!live && stale);
    if (verdict.merged && proofIsSafe) reason = verdict.reason;
  }

  claimLandingCache.set(key, reason);
  return reason;
}

// Called by create/claim before conflict detection and by cleanup, so a
// finished task never needs --override. Writes are atomic and idempotent.
function releaseLandedClaims({ excludeSlug = null } = {}) {
  const released = [];
  const mergedPrs = mergedPrHeads();
  for (const claim of readClaims()) {
    if (claim.slug === excludeSlug) continue;
    const reason = claimLandingReason(claim, mergedPrs);
    if (!reason) continue;
    removeClaim(claim.slug);
    released.push({ claim, reason });
    console.log(`worktree: released claim ${claim.slug} (${reason})`);
  }
  return released;
}

function claimIsActive(claim, mergedPrs = mergedPrHeads()) {
  if (claimLandingReason(claim, mergedPrs)) return false;
  const live = listWorktrees().some((worktree) => worktree.branch === claim.branch);
  return live || !claimIsStale(claim);
}

function findClaimConflicts(slug, paths) {
  if (paths.length === 0) return [];
  return readClaims()
    .filter((claim) => claim.slug !== slug && claimIsActive(claim))
    .filter((claim) => pathsOverlap(claim.paths ?? [], paths));
}

// Unique artifacts collide by category even when the exact files differ (two
// migrations, two cron bundles), so this check ignores path intersection.
function findUniqueClaimConflicts(slug, paths) {
  if (uniqueCategories(paths).length === 0) return [];
  return readClaims()
    .filter((claim) => claim.slug !== slug && claimIsActive(claim))
    .filter((claim) => sharedUniqueCategories(paths, claim.paths ?? []).length > 0);
}

function splitPaths(value) {
  if (!value) return [];
  const paths = String(value)
    .split(',')
    .map((path) => path.trim())
    .filter(Boolean)
    .map((path) => path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''));
  const invalid = paths.filter((path) => path.startsWith('/') || path.split('/').includes('..'));
  if (invalid.length > 0) {
    throw new Error(
      `--paths must be repository-relative and cannot traverse upward: ${invalid.join(', ')}`
    );
  }
  return [...new Set(paths)];
}

function assertChangesDeclared(worktreePath, slug, claim) {
  const declared = claim?.paths ?? [];
  if (declared.length === 0) {
    throw new Error(
      `ship ${slug}: the task has no declared paths; add them with ${commandPrefix()} claim ${slug} --paths "..."`
    );
  }
  const undeclared = changedFiles(worktreePath).filter(
    (file) => !declared.some((pattern) => pathMatchesClaim(file, pattern))
  );
  if (undeclared.length > 0) {
    throw new Error(
      `ship ${slug}: changed files outside its path claim:\n${undeclared
        .map((file) => `  - ${file}`)
        .join('\n')}\nExpand the claim, check for overlap, then ship again.`
    );
  }
}

function pathMatchesClaim(file, pattern) {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!/[*?[{]/.test(normalized)) {
    return file === normalized || file.startsWith(`${normalized}/`);
  }
  let source = '^';
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === '*' && normalized[index + 1] === '*') {
      source += '.*';
      index += 1;
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  return new RegExp(`${source}$`).test(file);
}

function isDocumentationOnlyPaths(paths) {
  const documentationRoots =
    /^(?:AGENTS|README|CHANGELOG|CONTRIBUTING|LICENSE|NOTICE)(?:[._-].*)?$/i;
  return (
    paths.length > 0 &&
    paths.every((path) => {
      const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
      return (
        normalized === 'docs' ||
        normalized.startsWith('docs/') ||
        documentationRoots.test(normalized) ||
        normalized.endsWith('.md') ||
        normalized.endsWith('.mdx')
      );
    })
  );
}

function isNoDependencyDocumentationTask(worktreePath, claim) {
  if (readWorktreeEnv(worktreePath).INSIGHT_WT_DEPS !== 'docs') return false;
  if (
    !isDocumentationOnlyPaths(claim?.paths ?? []) ||
    !isDocumentationOnlyPaths(changedFiles(worktreePath))
  ) {
    throw new Error(
      `docs-only task ${claim?.slug ?? basename(worktreePath)} now contains non-documentation changes. ` +
        `Run ${commandPrefix()} deps ${claim?.slug ?? basename(worktreePath)} --isolate before shipping code changes.`
    );
  }
  return true;
}

function dependencyPathsIn(paths) {
  return paths.filter((path) => isDependencyManifest(path));
}

function isUniquePath(path) {
  return uniqueCategory(path) !== null;
}

// Two different migrations still collide with each other, so serialization is
// per category, not per exact file.
function uniqueCategory(path) {
  if (isDependencyManifest(path)) return 'dependency-manifests';
  if (globsIntersect(path, '.github/cron-dist/*')) return 'cron-bundles';
  if (
    path === 'scripts/p4-archive/migrations' ||
    path.startsWith('scripts/p4-archive/migrations/')
  ) {
    return 'p4-archive-provider-migrations';
  }
  if (
    globsIntersect(path, 'supabase/migrations/*') ||
    globsIntersect(path, 'supabase-new/migrations/*') ||
    globsIntersect(path, 'migrations/*')
  ) {
    return 'migrations';
  }
  return null;
}

function uniqueCategories(paths) {
  return [...new Set(paths.map(uniqueCategory).filter(Boolean))];
}

function sharedUniqueCategories(left, right) {
  const mine = new Set(uniqueCategories(left));
  return uniqueCategories(right).filter((category) => mine.has(category));
}

function overlappingPaths(left, right) {
  return left.filter((a) => right.some((b) => globsIntersect(a, b)));
}

function pathsOverlap(left, right) {
  return left.some((a) => right.some((b) => globsIntersect(a, b)));
}

// Conservative overlap test: compare the literal prefix before the first wildcard.
// `src/*.ts` intersects `src/a.ts`; `src/a.ts` does not intersect `src/b.ts`.
function globsIntersect(a, b) {
  const prefix = (pattern) => {
    const wildcard = pattern.search(/[*?[{]/);
    return (wildcard === -1 ? pattern : pattern.slice(0, wildcard)).replace(/\/+$/, '');
  };
  const left = prefix(a);
  const right = prefix(b);
  if (!left || !right) return true;
  return left.startsWith(right) || right.startsWith(left);
}

function handoffPath(worktreePath) {
  return join(worktreePath, '.handoff.local');
}

function writeHandoff(worktreePath, details) {
  const singleLine = (value) =>
    String(value ?? '')
      .replace(/\s*\n+\s*/g, ' / ')
      .trim();
  const lines = [
    '# Generated by `npm run wt handoff`. Not tracked; survives a killed session.',
    `updatedAt=${new Date().toISOString()}`,
    `task=${details.slug ?? ''}`,
    `branch=${details.branch ?? ''}`,
    `session=${details.session ?? ''}`,
    `status=${details.status ?? 'in-progress'}`,
    `goal=${singleLine(details.goal)}`,
    `next=${singleLine(details.next)}`,
    `verify=${singleLine(details.verify)}`,
    `pr=${details.pr ?? ''}`,
    `files=${singleLine(details.files)}`,
  ];
  atomicWrite(handoffPath(worktreePath), `${lines.join('\n')}\n`);
}

function readHandoff(worktreePath) {
  const path = handoffPath(worktreePath);
  if (!existsSync(path)) return null;
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.match(/^([a-zA-Z]+)=(.*)$/))
    .filter(Boolean)
    .reduce((values, match) => {
      values[match[1]] = match[2];
      return values;
    }, {});
}

function atomicWrite(path, content) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
}

function worktreePathFor(primary, slug, session) {
  // Create the root first so realpath() can resolve symlinked roots (e.g. /tmp on macOS).
  mkdirSync(worktreeRoot(), { recursive: true });
  const root = canonicalPath(worktreeRoot());
  const suffix = session && session !== 'local' ? `-${session.slice(0, 6)}` : '';
  return join(root, `${primary.name}-${slug}${suffix}`);
}

// Resolve by the task name recorded in `.worktree.local`, so a session-tagged
// path still works. Any session may resume/remove/finish a task (handoff is the
// transfer mechanism); only `create` computes its own path, so it cannot hijack
// another session's directory.
function resolveWorktreePath(slug) {
  const root = worktreeRoot();
  const session = sessionId();
  const managed = listWorktrees().filter((worktree) => worktree.path.startsWith(`${root}/`));
  const named = managed.filter(
    (worktree) => readWorktreeEnv(worktree.path).INSIGHT_WT_NAME === slug
  );
  if (named.length === 1) return named[0].path;
  if (named.length > 1) {
    const mine = named.find(
      (worktree) => (readWorktreeEnv(worktree.path).INSIGHT_WT_SESSION ?? 'local') === session
    );
    if (mine) return mine.path;
    throw new Error(
      `multiple worktrees claim task "${slug}" (${named.map((worktree) => worktree.path).join(', ')}); ` +
        'pass --session to disambiguate'
    );
  }
  return join(root, `${primaryWorktree().name}-${slug}`);
}

// --- misc helpers ----------------------------------------------------------

function worktreeRoot() {
  return canonicalPath(
    resolve(process.env.INSIGHT_WORKTREE_ROOT ?? join(homedir(), 'Documents', 'insight-worktrees'))
  );
}

function normalizeSlug(value) {
  const slug = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (!slug)
    throw new Error('a slug is required (example: npm run wt -- create hooks-cache-isolation)');
  return slug;
}

function branchName(type, slug, session) {
  return session ? `wt/${type}-${slug}-${session.slice(0, 6)}` : `wt/${type}-${slug}`;
}

function sessionId() {
  return option('session') ?? process.env.INSIGHT_AGENT_SESSION ?? 'local';
}

function positional(index) {
  const values = [];
  for (let cursor = 1; cursor < args.length; cursor += 1) {
    const arg = args[cursor];
    if (!arg.startsWith('--')) {
      values.push(arg);
      continue;
    }
    if (!arg.includes('=') && VALUE_OPTIONS.includes(arg.slice(2))) cursor += 1;
  }
  return values[index - 1];
}

function option(name) {
  const prefix = `--${name}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = args.indexOf(`--${name}`);
  return index === -1 ? null : (args[index + 1] ?? null);
}

function flag(name) {
  return args.includes(`--${name}`);
}

function skipFetchEnabled() {
  return flag('no-fetch');
}

function assertPinnedSha(ref, optionName) {
  if (!/^[a-f0-9]{40}$/i.test(String(ref ?? ''))) {
    throw new Error(
      `${optionName} requires a full 40-character base commit SHA; current base is "${ref ?? ''}"`
    );
  }
}

function hash32(text) {
  let hash = 2166136261;
  for (const char of text) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash);
}

function basename(path) {
  return path.split('/').filter(Boolean).pop() ?? 'insight';
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function printHelp() {
  console.log(`Usage: npm run wt -- <command>

Commands:
  create <slug> --paths "src/a.ts,scripts/b.mjs" [--type <type>] [--base <ref>]
                [--session <id>] [--no-fetch] [--install] [--no-deps] [--goal "..."] [--override]
  list
  status
  diagnose-local <slug>  # local claim/worktree paths only; does not query GitHub
  cost
  cache-cleanup [--apply] [--stale-days <n>]
  queue
  remove <slug> [--force] [--delete-branch]
  cleanup [--apply] [--stale-days <n>] [--report-all] [--base <ref>]
  claim <slug> [--paths "..."] [--goal "..."] [--override]
  release <slug>
  lock-recover show <repo|lock-key>
  lock-recover apply <repo|lock-key> --confirm-quiesced [--lock-token <token>|--lock-id <dev:ino>] [--gate-token <token>|--gate-id <dev:ino>] [--marker-token <token>|--marker-id <dev:ino>]
  deps <slug> [--isolate]
  services
  check <slug>
  handoff <slug> [--goal "..."] [--next "..."] [--verify "..."] [--blocked]
  resume <slug> [--base <ref>]
  dev
  e2e [-- playwright args]
  ship <slug> --message "type: subject" [--session <id>]
                 [--wait] [--wait-minutes <n>]
  finish <slug>   remove a clean worktree after its PR is merged

Rules:
  - one task = one branch = one worktree; never share a branch between sessions
  - new tasks must declare paths at create time; overlapping claims are refused before work starts
  - unique artifacts (package.json, lockfiles, .github/cron-dist/*, migrations) are
    serial: the second claim is refused and ship blocks while another PR owns one
  - dependency changes need isolated node_modules: create --install or deps --isolate
  - docs tasks may use --type docs or --no-deps; their path claims must contain documentation only
  - docs-only tasks reuse primary formatting tools when present; without them, create skips dependency setup and ship asks for deps --isolate before hooks run
  - shared symlinked node_modules must never receive npm install output
  - ship refuses auto-merge when another open PR edits the same hunks; unique artifacts always block
  - pre-commit never touches the shared stash stack
  - cleanup deletes merged branches only (ancestor | no unique commits | tree identical | merged PR);
    hand-named branches are reported, never deleted
  - write a handoff before a long pause so any session can resume the task
  - status shows the stage, how long the task has been there, and the next command
  - ship returns after enabling auto-merge; --wait keeps one session occupied until merge
  - cost shows per-task disk, the shared dependency cache, isolated installs, and primary-deps drift
  - cache-cleanup removes only old caches that are not linked by any active worktree
  - lock-recover show displays target-lock, gate, and marker age, PID, token, and dev:ino; before apply, stop all manager and affected task processes
  - lock-recover apply requires a displayed identity for every selected object, refuses fresh objects and live PIDs, rechecks identities, and never accepts an arbitrary path

Environment:
  INSIGHT_WORKTREE_ROOT   worktree root (default ~/Documents/insight-worktrees)
  INSIGHT_AGENT_SESSION   session id used in branch names and .worktree.local
  INSIGHT_WT_BASE         base ref (default origin/main)
  INSIGHT_WT_NESTED_INSTALLS  comma-separated nested node_modules paths to symlink
`);
}
