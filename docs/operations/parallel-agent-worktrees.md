# Parallel agent development flow

This repository uses one branch and one worktree per implementation task. Worktrees keep Git state and build output isolated; dependency installs are reused only when their package manifests, lockfile, Node version, platform and install settings match.

## Start independent tasks

1. Split the request into independently reviewable changes. Give each task a clear owner and avoid having two agents edit the same frequently changed file. Keep shared entry points, generated bundles, package manifests, lockfiles and migrations with one owner at a time.
2. From the repository root, create each task with its planned paths and goal:

   ```sh
   npm run wt -- create <slug> \
     --paths "src/feature-a/**,src/api/feature-a.ts" \
     --goal "Implement feature A"
   ```

   The tool fetches `origin` before resolving the base. Concurrent create commands share that fetch, and a second create within 10 seconds reuses the fresh refs. It then reserves paths under a short repository lock, creates the branch, allocates ports, and records the claim. Dependency setup happens after releasing that lock, so other tasks can start while the first install runs.

3. Keep each task inside its own worktree. Use `npm run wt -- status` to see active tasks, PR/check state, handoffs and the next action. Use `npm run wt -- cost` to see dependency cache and disk use.
4. If the task will change a `package.json` or lockfile, declare that path at creation and use `--install`, or run `npm run wt -- deps <slug> --isolate` before changing it. Never run npm install through a shared dependency symlink. Dependency-manifest changes remain serialized because all readers of those packages need the same installed result.

For workspace repositories, a compatible install can be copy-on-write cloned from the primary checkout or another active task worktree. Independent package installs use a fingerprint-matched shared cache; an active matching task can seed that cache with a copy-on-write clone before npm needs to install. If no compatible tree is available or the filesystem cannot clone it, npm installs privately using its local package cache.

Documentation-only work can use `create <slug> --type docs --paths "AGENTS.md"` or pass `--no-deps`. Its path claim must contain only documentation paths. It links the primary checkout's formatting tools when they exist; if the primary checkout has no `node_modules`, create still succeeds without installing or mounting dependencies. Docs tasks skip unrelated root and nested dependency setup and do not inherit local environment files. Before `ship`, run `deps <slug> --isolate` if no `node_modules` is available, so commit and formatting hooks can run; required CI checks still apply. If the task expands into code, run `deps <slug> --isolate` first.

## Ship without occupying an agent

Run the checks required by the task, then ship from its worktree:

```sh
npm run wt -- ship <slug> --message "feat: short description"
```

`ship` verifies the worktree's dependency state and path claim, checks the current Git author and committer, commits and pushes, opens or updates the PR, performs a fresh cross-PR collision check, and enables GitHub auto-merge. It returns after submitting the PR by default, so an agent can move to another task while CI runs. The worktree and path claim stay reserved until the PR merges.

Use `npm run wt -- status` or `npm run wt -- queue` to inspect PRs. The `queue` command lists PRs by creation time; it does not enforce merge priority or block independent pushes. GitHub auto-merge proceeds when checks and branch protection allow it. Resolve a real overlap in the task that owns the affected lines. When strict branch protection marks a PR `BEHIND`, rerun `ship` for that task: it syncs the latest base in that worktree, reruns the collision gate, and enables auto-merge again. If the sync conflicts, resolve it in that worktree and rerun `ship`; the tool preserves the merge state and never rewrites the remote branch without `--allow-rewrite`. After a PR merges, `status` shows `merged-cleanup`; run `npm run wt -- finish <slug>` to remove its clean worktree and branch. `ship --wait` is available for a release coordinator that intentionally wants to wait in one session.

The script fails closed when it cannot fetch the base or inspect open PR diffs. For create and ship, `--no-fetch` requires `--base` (or the worktree's recorded base) to be a verified full 40-character commit SHA.

## Keep parallelism useful

- Run several small, disjoint implementation tasks at once. Use a single owner for hot files such as shared exports, top-level configuration and central routers; have other tasks add isolated modules and let one integration task wire them together.
- Split work by directories or modules, not by vague features that all touch the same entry point. A task cannot ship changes outside its declared paths; expand the claim only after checking it against active claims.
- Treat `package.json`, lockfiles, migrations and generated cron bundles as serial resources. Start their owner first and let other agents work on independent source files in the meantime.
- Keep PRs narrow. Auto-merge waits for required checks; checks can run concurrently, while production deployment follows the repository's merge/deploy gate. Do not make a second task wait for the first task's CI unless it shares a path or serial artifact.
- A `BEHIND` PR needs a fresh base under strict checks, but it does not pause unrelated implementation. Rerun `ship` in that task's worktree after earlier PRs merge; the tool updates only that branch and rechecks it.
- Use `ship --wait` only when a coordinator needs a final merge result before proceeding. Normal implementation agents should return after enabling auto-merge.
- Use `npm run wt -- cache-cleanup` to review old, unreferenced shared dependency caches; add `--apply` only when their removal is desired. `npm run wt -- cleanup` manages old branches and is separate.

## PriorSeal invocation

PriorSeal uses this shared tool from its repository root:

```sh
node ~/Documents/insight/scripts/worktree.mjs <command> ...
```

The worktree, claims and dependency cache are stored against the repository's own Git common directory, so Insight and PriorSeal keep separate task state and caches. Follow PriorSeal's repository-specific path and Git identity rules when shipping there.
