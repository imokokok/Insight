# Insight database implementation status

This status snapshot includes verified updates through 2026-12-10. Completion of an earlier phase does not mean the remaining cutovers, observation periods, or restore gates have passed. The latest continuation entry supersedes earlier staging and credential inventories where they conflict.

## Phase status

| Phase   | Status                                                         | Verified state and remaining gate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0      | Complete                                                       | P0 release and its production smoke completed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| S1–S5   | Complete                                                       | The plan's dated execution record marks S1 through S5 complete. The records contain the backup hashes and row-level cleanup evidence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| S6      | Runner deployed; paid probe blocked and not run                | Earlier six production pre-trade quote requests returned 402 without running `preTradeSafetyCheck` or returning quorum participants; the earlier snapshot recorded the paid probe as deferred at that time. PR #982 merged as 9b4579a59ea1067b5bba0691c929a08e63167a0c; Production deploy run 48297310683 verified that SHA. The release smoke checked unpaid 402 challenges only; it does not validate the six paid S6 cases or participants_after. The current paid probe remains blocked pending a real atomic external ledger, independent Base receipt verifier, and approved runtime API key.                                                                                                                                                                                                                                                               |
| P1      | W2 not started; Staging pg_cron + pg_net awaits explicit setup | The two native-schedule windows failed and remain historical failure evidence; their cause is unknown. Workflow `445129184` was recorded `disabled_manually`, and both W2 variables are absent. The supplied latest Staging state is inactive, with no W2 cron job, no Vault dispatcher-token metadata, and zero dispatch-audit rows. No W2 dispatch/capture is evidenced. This local source correction retires the duplicate native schedule and makes the Staging pg_cron runbook canonical; it does not change GitHub, credentials, the database, or deployment state.                                                                                                                                                                                                                                                                                         |
| P2      | Deployed; observation in progress                              | Production serves `cf1d5ada11cabea50c506d917ff6fc392f350568`; deployment run `47684773900` passed the production-domain SHA check and post-release smoke. PR #928 (runtime) and PR #929 (comment-only follow-up) are merged with required checks passed. The seven-day Durable Object observation starts no earlier than successful production deployment completion at 2026-12-07 02:25:31 Asia/Shanghai; earliest completion is 2026-12-14 02:25:31 Asia/Shanghai. Keep `d1-price-records-retention.yml` until the observation passes. Independent Durable Object billing metrics remain unknown.                                                                                                                                                                                                                                                               |
| P3      | Cutover blocked on source-to-ledger reconciliation             | Read-only checks found the new production-candidate Supabase project has the Telegram link tables/RPCs and RLS, while the isolated Staging project has no migrations or corresponding public tables. The production migration ledger shows baseline `20261206103658` and trigger migrations, but the checked-in migration source does not contain a matching baseline source or explicit 0151/0152 entries; the relationship to baseline 0158 is unresolved. Reconcile migration source, ledger, and target schema before any migration replay or cutover; do not blindly replay. Service-role deployment configuration, redirect/callback settings, final backup/cursor, source-to-target counts/fingerprints, and non-production registry backfill remain gates. The Staging DB password remains user-deferred. No Production migration or data write occurred. |
| P4 / W4 | Readiness blocked; seven-day review not passed                 | Latest readiness run `47812018941` reported `BLOCKED` and missing Supabase URL, R2 bucket/access keys, and backup encryption key. Latest watchdog run `47906268052` completed but reported `degraded`: its bounded 48-hour query returned zero slot rows at the 15-minute interval (`900000` ms); provider quota snapshots were unknown. The report workflow referenced the dedicated read-only Turso credential by secret name, but the run did not independently verify its permission scope. No seven-day qualifying report window has passed. PR #959 merged the maintenance-status documentation update.                                                                                                                                                                                                                                                     |
| P4 / W5 | Not started                                                    | No accepted backup, R2 read-back/checksum, isolated restore evidence, or cleanup was verified. The source/table manifest, same-snapshot dump/fingerprint consistency, bounded scan/byte/egress estimates, R2 configuration, encryption key escrow, and approved restore target remain gates. Keep existing cleanup and backup workflows until W4 review, an isolated restore drill, and a separately approved replacement are complete.                                                                                                                                                                                                                                                                                                                                                                                                                           |

## Latest application release

The Next.js development build error for `cloudflare:workers` was fixed by a dev-only Webpack alias. PR #938 merged as `3f1345998894a7d3f05baadb207a7e7a08227e50`; Production deploy run `47757674317` completed successfully at 2026-12-07 13:40:31 Asia/Shanghai. The later PR #960 release run `48012580498` deployed SHA `31c65867a9ce289159dff1710fca2aaf84183ec3` and passed the production-domain SHA assertion and post-release payment smoke. The release smoke used unpaid requests, returned HTTP 402 challenge responses, and moved no funds. At that time, the 0.12 USDC paid probe was deferred; see the current S6 gate below. PR #961 merged as `5bb4caf72c2cdd3b170d604a2df876079e053a78`; Production deploy run `48018003056` succeeded, and the live release endpoint confirmed the same SHA. Its payment-rail smoke and release manifest passed. The freshness feature reuses the established 30-day model-review boundary, exposes stale/unknown model state to pre-trade outputs and UI, and does not change score calculation, training sources, or schedules. PR #963 merged as `c051f89c9593694dbf5c7446d759da7b1f040049`; Production deploy run `48025417292` succeeded at 17:06:02 Asia/Shanghai, and the live release endpoint confirmed the same SHA. This release adds the isolated Staging native GitHub Actions scheduler and runbook; it made no Production database write. PR #965 merged as 943269356fe23628ff86922ebcb0974105783870; Production deploy run 48030603547 completed successfully at 17:35:55 Asia/Shanghai. It adds bounded, redacted diagnostics for Archive B HTTP failures. The HTTP 402 cause remains unknown, and the failed training run did not train or update a model. PR #967 merged as 50013a16820d42cbd2c29acb0f80461f780348d4; Production deploy run 48053961380 succeeded, and the live release endpoint returned the same SHA. It adds a Staging-only pg_cron/pg_net dispatcher and runbook; the Staging setup and W2 activation remain unrun.

PR #982 merged on 2026-12-09 20:01:24 Asia/Shanghai. Its head 784f70642d3bf9e4219b2827b651fef9d5ad35a1 merged as 9b4579a59ea1067b5bba0691c929a08e63167a0c. Production deploy run 48297310683 completed successfully: the production-domain SHA assertion matched the merge SHA, the live payment-rails smoke passed, and the release manifest was retained. Telegram Worker was skipped as not applicable. The smoke checks unpaid 402 challenges and does not prove the S6 paid probe, participant results, or cap.

## P3 staging security finding

Before the fix, a read-only staging catalog check found `public.handle_new_user()` is `SECURITY DEFINER`, has `proacl = NULL`, and grants effective `EXECUTE` to `anon`, `authenticated`, and `service_role` through PostgreSQL's default `PUBLIC` grant. The `auth.on_auth_user_created` trigger was enabled. At 2026-12-07 01:44:55 Asia/Shanghai, the P3 coordinator applied the additive migration `20261206174351_revoke_handle_new_user_execute.sql`. Post-apply verification found `proacl = {postgres=X/postgres}`, effective `EXECUTE = false` for all three API roles, the trigger still enabled, and no Supabase Security Advisor issues. This closes the staging finding only; it does not clear the production cutover gates. No legacy Auth accounts were recreated.

## P4 watchdog credential model

The watchdog reads a bounded Turso slot range and accepts manually supplied quota snapshots; it does not call provider usage APIs. Run `47906268052` referenced `TURSO_OPS_DATABASE_URL` and `TURSO_WATCHDOG_READONLY_AUTH_TOKEN` in its workflow configuration, used a 900000 ms slot interval, and reported zero rows in its 48-hour query with provider metrics unknown. This proves the workflow configuration reference, not the credential permissions. Turso usage values last observed at 2026-12-07 13:04:51 Asia/Shanghai were 53,849,418/500,000,000 rows read and 1,370,703/10,000,000 rows written. The issue-notification job was skipped because the run was manually dispatched. Backup encryption/R2 credentials and restore evidence remain unverified.

## Release and observation boundary

This document does not mark P1, P3, or P4 cutovers complete. P2's observation window is open until its recorded end time. P3's staging ACL remediation is applied and verified, while migration lineage and production cutover remain gated. The report-only watchdog ran successfully with `degraded` status and no slot rows; daily coverage and the seven-day review have not passed. No production backup, restore, or cleanup has run.

## Continuation update — 2026-12-07 15:29 Asia/Shanghai

- **P1:** The isolated scheduler worktree passed the local bundle check, all 9 static CI checks, coverage (4,174 tests passed; 1 skipped), and reliability checks (154/154). It remains blocked before W1 because the GitHub Staging environment, staging-only source/database credentials, approved W1 path, and four-slot safety acceptance are not available. No production database access or deployment occurred.
- **P2:** The last D1 observation run, 47700643318 (2026-12-07 04:55:36 Asia/Shanghai), failed with HTTP 403 / Cloudflare error 7403. It returned no row result, so it does not prove that price_records is empty. The Production secret-name listing at 15:28 showed no D1_OBSERVATION_API_TOKEN. PR #940 contains a dedicated D1 Read token, a one-row LIMIT 1 presence probe, and status-only HTTP error logging; its required checks passed, but it was still open when checked. The P2 observation window remains in progress.
- **P3:** The linked Supabase project named insight reported ACTIVE_HEALTHY with PostgreSQL 17.12. Its migration list includes 0158_p3_account_domain_baseline and the P3 Auth trigger permission migrations; the project metadata listed its public tables with RLS enabled. This verifies project and migration metadata only, not production cutover readiness. The P3 worktree is at 83d5a146, eight commits behind origin/main, with 20 dirty or untracked paths. Production cutover still needs the new project service-role secret, independently verified Site URL/redirect/GitHub callback settings, a real non-production Turso registry backfill, and a fresh final backup plus source/target counts and fingerprints. Keep the legacy registry reader/writer path until those checks pass.
- **S6:** The 0.12 USDC paid probe remains explicitly deferred by the user and is not a completion gate for this run.

## Continuation update — 2026-12-07 15:57 Asia/Shanghai

- **P2:** PR #940 merged at 15:45:15 Asia/Shanghai as `b2ed0fb3c7d627f9f3cfd2cbbc980562c1fbee44`; `origin/main` was verified at the same SHA. This is a GitHub workflow and operations-document change, not an application deployment. The dedicated `D1_OBSERVATION_API_TOKEN` was absent from the Production secret-name listing at 15:28, so the prior HTTP 403 / error 7403 remains the latest D1 observation; no successful result has been verified.
- **P4 / W4:** The readiness workflow did not bind the Production environment, so earlier reports could not reliably determine which required secrets/configuration were present. The report-only fix now references Production with `deployment: false` and exposes only boolean presence flags to the process, never secret values. Local readiness tests passed 8/8, the workflow YAML parsed, and formatting/diff checks passed. The two reports recorded earlier on 2026-12-07 do not establish daily coverage; W4 remains unpassed, and its review date must be based on the first qualifying post-fix daily report plus complete fresh metrics. No database/R2 operation, backup, restore, or cleanup has run.
- **P4 backup primitives:** The offline manifest validator and ordered-stream fingerprint helper passed 12 focused tests, strict TypeScript checking, and Prettier. They are local implementation only until their managed PR flow completes; no database or R2 source was connected.
- **P1/P3:** Remain gated as described above. P1 still needs a staging-only environment/configuration, approved W1 path, four-slot acceptance, and safety review. P3 still needs the service-role secret through the secret manager, verified production Auth URLs/callback, non-production registry backfill, final source/target evidence, and coordination on the overlapping P1 path.

## Continuation update — 2026-12-07 16:11 Asia/Shanghai

- **P2:** A Production secret-name audit at 16:06 still did not list `D1_OBSERVATION_API_TOKEN`. PR #940 remains merged, but no successful D1 presence probe has been verified; the 403 run is still the latest observation.
- **P4 / W4:** PR #941 merged at 16:03:03 Asia/Shanghai as `0ac4e91aedd2173c1c69281674db1771e935791f`; it added Production-environment boolean presence checks without exporting secret values. Manual run `47776985070` completed successfully as a GitHub job at 16:04:59 and uploaded its report artifact. The report itself is `BLOCKED`, with missing `SUPABASE_NEW_DATABASE_URL`, `NEON_DATABASE_URL`, `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `BACKUP_ENCRYPTION_KEY_B64`; the Production environment reports the Turso ops URL/token as present. The job passed only boolean presence flags and ran no database/R2 query or row scan. This does not satisfy W4's seven-day coverage, fresh-metrics, backup, or isolated-restore gates.
- **P4 backup primitives:** PR #942 merged at 16:09:02 Asia/Shanghai as `36516e8ef41d4d962e922245fa09862507a40fcd`; remote `main` was verified at this SHA. The validator and streaming fingerprint helper are available, but no PostgreSQL export, R2 transfer, live collector, or isolated restore was performed.
- **P3:** A local strict typecheck passed when its incremental metadata output was directed to `/dev/null`; lint passed with zero errors and 14 warnings, and `git diff --check` passed. The preserved task worktree is 13 commits behind `origin/main`, has 13 dirty/untracked status entries, and overlaps P1 on collector ownership. These local checks do not clear its production cutover gates.
- **S6:** The 0.12 USDC paid probe remains deferred per the user's instruction.

## Continuation update — 2026-12-07 16:17 Asia/Shanghai

- **P4 watchdog inputs:** The `Database Watchdog` workflow is active, but the latest GitHub Actions run listing returned no watchdog runs. The repository-variable inventory includes only the six Turso rows-read/rows-written snapshot fields. `SNAPSHOT_SLOT_INTERVAL_MS` and the Supabase, Neon, Cloudflare Workers, Durable Objects, and R2 snapshot fields are absent; the Production environment is not empty: it includes the `CLOUDFLARE_ACCOUNT_ID` variable and Turso operations credentials, as recorded in the 16:55 audit below. Slot continuity and those provider metrics remain unknown, so W4 still lacks a complete fresh-metrics record.
- **P4 / W4:** Keep the report-only state. The readiness report is blocked on the listed Supabase/Neon/R2/encryption configuration; no W4 backup, restore, database scan, R2 request, or cleanup has been run.

## Continuation update — 2026-12-07 17:01 Asia/Shanghai

- **P1 dispatch:** A historical read-only check at 16:45 was mistakenly run against the retired Supabase project, contrary to the new-account-only instruction. It matched the latest `snapshot-collect.yml` dispatcher records to `net._http_response` using status metadata only. GitHub returned HTTP 401; recent records had no GitHub run ID and were later marked `lost`. The latest actual Snapshot Collect run remains `47558528041` (2026-12-05 19:15:27 UTC). `pg_cron` success means its SQL job ran, not that GitHub accepted the asynchronous dispatch. No token value, request headers, or response bodies were read. Treat these findings as historical evidence about the retired project only; they do not establish the new project's state or authorize any access, secret read, or rotation in the retired project. Validate dispatch only in the new staging project after its dedicated credentials and GitHub `Staging` environment are configured. The four-slot staging gate remains required before the P1 cutover.
- **P2:** A Production secret-name recheck at 16:55 still did not list `D1_OBSERVATION_API_TOKEN`. The latest D1 run (`47700643318`) failed with HTTP 403 / Cloudflare error 7403 and returned no row result. The seven-day Durable Object observation remains open until 2026-12-13 17:27:59 Asia/Shanghai; independent DO billing metrics are still unknown.
- **P3:** The linked new Supabase project `gwzrvltwlannxiqriegq` is `ACTIVE_HEALTHY`; a bounded existence check at 16:55 found no rows in `auth.users`, `auth.identities`, `public.user_profiles`, or `public.api_keys`. Production still points to the old project `naevwrexybqodxinkrug`. The new project has not been cut over: its Production service-role secret, verified redirect/callback settings, final backup/cursor, source-to-target counts and fingerprints, and a verified non-production feed-registry backfill are still required.
- **P4 / W4:** A Production name-only audit at 16:55 confirmed that the environment is not empty: `CLOUDFLARE_ACCOUNT_ID` is a configured variable, while `NEON_SETTLEMENT_DATABASE_URL`, `TURSO_OPS_DATABASE_URL`, and `TURSO_OPS_AUTH_TOKEN` are configured secrets. `SUPABASE_NEW_DATABASE_URL`, `R2_BUCKET`, R2 access keys, and `BACKUP_ENCRYPTION_KEY_B64` remain absent. PR #945 merged at 16:58:16 as `2ad6469758dededbc8c7491e288aa9f536234cad` after all required checks passed; it maps the existing Neon and Cloudflare account aliases to readiness flags. Production workflow run `47785301254` completed successfully at 16:58:37: impact classification passed and the deploy job was skipped, so no runtime deployment occurred. The last readiness report (`47776985070`) predates this fix and is still `BLOCKED`; run a fresh report after merge. The watchdog workflow had no recorded runs at 16:55. No backup, R2 transfer, restore, or cleanup was run.
- **S6:** The 0.12 USDC paid probe remains explicitly deferred by the user.

## Continuation update — 2026-12-07 17:10 Asia/Shanghai

- **P1 dispatch:** A metadata-only query at 17:08 was mistakenly run against the retired Supabase project and confirmed only that its Vault contains a record named `github_workflow_dispatch_token`. The secret value, request headers, and response bodies were not read. The query says nothing about whether a credential exists or is valid in the new project; the historical HTTP 401 also does not authorize changing the retired project's secret. Do not repeat the query or rotate credentials in the retired project. P1 remains blocked until a dedicated credential is configured in the new staging project and its staging-only four-slot gate passes.
- **P4 / W4:** After PR #945 merged, the report-only readiness workflow run `47786385143` completed at 17:05:54 and uploaded its artifact. The report status remains **BLOCKED**; the Neon URL and Cloudflare account aliases are now recognized. The only missing configuration listed is `SUPABASE_NEW_DATABASE_URL`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `BACKUP_ENCRYPTION_KEY_B64`. The run made no database or R2 request and scanned no rows. It does not pass W4 or qualify the seven-day acceptance window; no backup, restore, or cleanup has run.

## Continuation update — 2026-12-07 18:55 Asia/Shanghai

- **S6:** The user deferred the 0.12 USDC paid probe. It remains out of scope; no payment or fund movement was made.
- **P1:** The preserved scheduler worktree has 138 dirty paths, is 17 commits behind `origin/main`, and contains one local commit. Its handoff remains blocked on a GitHub `Staging` environment, staging-only source/database credentials, an approved W1 path, and four-slot safety acceptance. Existing local checks passed, but production scheduling remains unchanged.
- **P2:** The seven-day Durable Object observation runs through 2026-12-13 17:27:59 Asia/Shanghai. The latest D1 observation is still run `47700643318`, which returned HTTP 403 / error 7403 and no row result; `D1_OBSERVATION_API_TOKEN` has not been verified in Production. Independent Durable Object billing metrics remain unknown.
- **P3:** The new project `gwzrvltwlannxiqriegq` was verified `ACTIVE_HEALTHY`; bounded checks found no rows in the listed Auth/profile/API-key tables. The P3 worktree has 13 dirty paths and is 19 commits behind `origin/main`. Production still uses `naevwrexybqodxinkrug`. The service-role secret, production Site URL/redirect/GitHub callback, final backup and source/target counts/fingerprints, non-production registry backfill, and P1 ownership coordination remain open. The migrated-password check stays waived because the user confirmed there are no real legacy users.
- **P4 / W4:** The latest verified readiness artifact is run `47786385143` at 17:05:53; it is **BLOCKED** and made no database/R2 request or row scan. Its missing configuration is `SUPABASE_NEW_DATABASE_URL`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `BACKUP_ENCRYPTION_KEY_B64`. `SNAPSHOT_SLOT_INTERVAL_MS` and the non-Turso usage snapshots are also missing. `watchdog.yml` is not bound to the Production environment, so its access to environment-scoped Turso credentials has not been verified; no watchdog continuity result is available.
- **P4 backup primitives:** PR #949 merged as `bcb6a69189e9874fd7472c5152708f8f1fb24f78` after merge-train checks passed. Production workflow run `47801645278` completed successfully, including the production-domain SHA assertion, unpaid payment-rail smoke, and release manifest retention. The unpaid smoke moved no funds; the separate 0.12 USDC paid probe remains deferred. The exporter requires a validated manifest and strict table names. Reviewed non-production DB/R2 target allowlists are empty, and both production Supabase refs are blocked, so live execution fails closed. Separate export/fingerprint snapshots are explicitly non-comparable; no shared-snapshot orchestration or isolated restore proof exists. Guards include 30-minute process/statement timeouts, at most 400 manifest tables, a 64 MiB fingerprint-row cap, and one R2 PUT up to 5 GiB without multipart. There is no aggregate dump/fingerprint row or byte cap; measure sizes and provider cost/egress before any authorized run. No DB/R2 request, production backup, R2 transfer, isolated restore, retention preview, or cleanup has run.
- **P4 watchdog credential:** The user approved the Production binding. Because the shared `TURSO_OPS_AUTH_TOKEN` is used by write-capable paths, it remains untouched. A dedicated Production secret `TURSO_WATCHDOG_READONLY_AUTH_TOKEN` was issued for `snapshot_slots:data_read` only and its signed claims confirm the table/read scope; it expires 2027-12-07 18:53 Asia/Shanghai. A separate short-lived token with the same scope completed one bounded 48-hour SELECT (1 row, limit 1,000, no retries). The workflow branch passes only the DB URL and dedicated read-only token. Its PR remains unmerged, so there is no Production watchdog run yet. `SNAPSHOT_SLOT_INTERVAL_MS` is still missing and slot continuity is not accepted.
- **Release state:** `origin/main` was verified at `bcb6a69189e9874fd7472c5152708f8f1fb24f78`; its Production workflow and post-deploy checks succeeded. Documentation and watchdog follow-up changes will be pushed in separate open pull requests with auto-merge disabled, as requested.

## Continuation update — 2026-12-07 19:20 Asia/Shanghai

- **P3 local verification:** In the preserved P3 task worktree, the focused OAuth and normalized registry Jest suites passed 9/9 tests, and `scripts/tests/migration-numbers.test.mts` passed 7/7 tests. These were local tests only; no staging backfill or production database call was made. The worktree remains dirty and is not safe to ship until the P1 ownership conflict, registry backfill, production credentials, and cutover evidence are resolved.

## Continuation update — 2026-12-07 19:29 Asia/Shanghai

- **PR #950:** The documentation PR is open with auto-merge disabled. Its `40bf004dc83acf4d314e7d115533a1e9cdc2c20d` head passed Quality Gate run `47809744133` and CodeQL run `47809744310`. This continuation note creates a new head and must pass its own checks.
- **PR #951:** The watchdog Production-binding PR is open with auto-merge disabled. Its `f2361a746bd6b2d081790a4ab4dc54ac1ef8ac16` head passed Quality Gate run `47805582351` and CodeQL run `47805582415`. It remains unmerged, so the Production watchdog has not run.
- **Release state:** Neither follow-up PR has been merged or deployed. Production slot continuity, P1/P3 cutovers, P2 observation, and W4/W5 restore gates remain unaccepted. The 0.12 USDC paid probe remains deferred.

## Continuation update — 2026-12-07 19:37 Asia/Shanghai

- **P1 staging safety:** Read-only review of the preserved P1 worktree found its untracked `collect.yml` binds both jobs to `Production`, reads Production Supabase/service-role and Turso secrets, and hard-codes the production Turso price database URL. The workflow also references provider RPC and signing secrets. Do not dispatch this workflow for staging. No run or database write was made. P1 needs a reviewed staging-only workflow with dedicated Staging credentials and staging database endpoints before W1 can run; keep the current dirty P1 worktree under its existing path claim.

## Continuation update — 2026-12-07 20:00 Asia/Shanghai

- **P4 follow-up checks:** PR #952 (maintenance scripts excluded from runtime deployment impact) passed Quality Gate run `47813430608` and CodeQL run `47813430673`. PR #953 (Cloudflare R2 single-PUT size boundary) passed Quality Gate run `47813441776` and CodeQL run `47813441929`. Both PRs remain open with auto-merge disabled and have not been released.
- **P4 documentation correction:** PR #949 already merged the PostgreSQL export, row-stream fingerprint, encryption, and R2 upload/download/checksum primitives. They have not run against production; the P3 manifest/credentials, qualifying W4 report window, and isolated restore comparison remain outstanding. The R2 limit correction is only proposed in open PR #953.
- **Release state:** No production database/R2 backup, restore, or cleanup has run. P1 staging safety, P2 observation, P3 cutover, and W4/W5 acceptance remain open. The 0.12 USDC paid probe remains deferred.

## Continuation update — 2026-12-07 22:11 Asia/Shanghai

- **P1/P3 staging inventory:** GitHub's environment-name API lists only `Preview` and `Production`, with no `Staging`. The linked Insight Supabase account lists exactly one project, `gwzrvltwlannxiqriegq` (`insight`, `ap-southeast-2`, `ACTIVE_HEALTHY`), and no separate staging project. No database calls or writes were made. A decision is pending on quoting a new Staging project in the Insight organization versus using an existing staging project ref.
- **P2 D1 observer:** Name-only inventories of both Production environment secrets and repository secrets contain no `D1_OBSERVATION_API_TOKEN`. The latest five-run listing still has run `47700643318` as the newest D1 observation; it failed at 2026-12-07 04:55:36 Asia/Shanghai with HTTP 403 / error 7403 and returned no row. No newer successful observation is verified. The separate D1 Read credential remains required.
- **P4 watchdog permissions:** PR #951 now limits the Production-bound report job to `contents: read` and the bounded read-only query, and moves issue create/comment/close operations into a non-Production job with `issues: write`. Manual dispatch skips that issue job. Commit `9fcf68cbcef40397953db53804cfdf5cadab5f3c` is pushed; Quality Gate and CodeQL are running. The PR remains open with auto-merge disabled, and the Production report has not run because `SNAPSHOT_SLOT_INTERVAL_MS` is still absent.
- **Release state:** `main` remains `bcb6a69189e9874fd7472c5152708f8f1fb24f78`. P1/P2/P3 and W4/W5 gates remain open; the 0.12 USDC paid probe remains deferred. No production backup, restore, cleanup, or data write was performed.

## Continuation update — 2026-12-07 22:20 Asia/Shanghai

- **PR checks:** At this snapshot, PR #950 head `5c8b62801565acc259c9c3bcf64b6f9e6a44620b` passed Quality Gate run `47839457920` and CodeQL run `47839458209`. PR #951 head `9fcf68cbcef40397953db53804cfdf5cadab5f3c` passed Quality Gate run `47838743005` and CodeQL run `47838742824`. Both PRs remained open with auto-merge disabled; no production deployment occurred.
- **Watchdog workflow:** The read-only report workflow remains a PR change. The Production-bound report is limited to the dedicated `snapshot_slots:data_read` token, and issue writes run in a separate scheduled-only job. No Production report was dispatched in this update.
- **Remaining gates:** P1 and P3 still need an available Staging project and staging-only credentials before their data or cutover steps. P2's D1 observation token and seven-day Durable Object window remain outstanding. W4/W5 still lack complete fresh metrics, backup configuration, R2 verification, and isolated restore evidence. S6's 0.12 USDC paid probe remains deferred by the user.

## Continuation update — 2026-12-07 22:25 Asia/Shanghai

- **P2 observation correction:** GitHub confirms PR #928 merged at 2026-12-07 02:04:29 Asia/Shanghai. Production deployment run `47684773900` completed successfully at 02:25:31 the same day (run `updated_at` 2026-12-06T18:25:31Z). The previously recorded 2026-12-06 17:27:59 observation start predates both events, so it cannot count as post-deployment evidence. The seven-day window now starts no earlier than deployment completion and can finish no earlier than 2026-12-14 02:25:31 Asia/Shanghai. P2 remains unpassed; keep the D1 retention workflow enabled.
- **D1 observer:** The workflow remains active, but the latest verified observation is still run `47700643318`, failed with HTTP 403 / error 7403 and no row result. The latest name-only audit found `D1_OBSERVATION_API_TOKEN` absent; the expected 2026-12-07 20:41 scheduled run was not present at the 22:20 check. No workflow dispatch or D1 request was made. A dedicated D1 Read token remains required.

## Continuation update — 2026-12-07 22:29 Asia/Shanghai

- **Staging project:** After the user approved the $0/month quote, created `Insight Staging` in the `insight` organization, project ref `xrcgknyremzuaibvmkoz`, region `ap-southeast-2`. It is `ACTIVE_HEALTHY`; read-only inspection found no migration history and no `public` tables. No schema or data writes have been applied.
- **P1/P3 staging:** The Supabase target is now available. GitHub has no `Staging` environment yet, and dedicated Staging Supabase service credentials and a separate staging Turso URL/token are not configured. P1's four-slot W1 and P3 backfill remain blocked until those isolated endpoints and credentials are available; production settings remain untouched.

## Continuation update — 2026-12-07 22:42 Asia/Shanghai

- **Turso Staging:** The existing Turso account is on the Starter plan with overages disabled; the plan snapshot showed 1/100 databases. Created an empty `insight-staging` database in the existing `default` group and `aws-ap-southeast-1` location. The account has no separate Staging token yet, and no production data was copied. See [Turso pricing](https://turso.tech/pricing).
- **P1 gate:** The isolated Supabase and Turso database endpoints now exist. GitHub still has no `Staging` environment; `SUPABASE_SERVICE_ROLE_KEY` and a database-scoped `TURSO_PRICE_AUTH_TOKEN` have not been installed there. The current untracked collector workflow still targets Production, so it was not dispatched. W1 remains blocked until the workflow is safely changed and Staging-only credentials are configured.
- **Production boundary:** No production schedule, secret, database, or deployment was changed. The 0.12 USDC paid probe remains deferred.

## Continuation update — 2026-12-07 22:57 Asia/Shanghai

- **Staging resources:** Created GitHub environment `Staging`, restricted to `wt/feat-p1-collect-scheduler` and `wt/feat-p3-supabase-account`. Its variables point to Supabase project `xrcgknyremzuaibvmkoz` and the empty Turso database `insight-staging`. Secret-name inventory lists `SUPABASE_SERVICE_ROLE_KEY` and `TURSO_PRICE_AUTH_TOKEN`; the latter is a database-scoped token with a 90-day expiry. Secret values were not read or printed.
- **Credential verification:** The Supabase project is `ACTIVE_HEALTHY` and has no migrations or public tables. Supabase's API-key endpoint returned 403 for this account, so the Staging `SUPABASE_SERVICE_ROLE_KEY` value is present by name only and is not verified to match this project. No database access was attempted with it.
- **P1 safety:** The preserved P1 worktree has 138 dirty paths. Its untracked `collect.yml` still binds both jobs to `Production` and hard-codes the production Turso URL. It was not dispatched; no production secrets or data were accessed. W1 remains blocked until a reviewed staging-only workflow uses these isolated endpoints and the service-role credential is safely validated.
- **Scope:** No production resource, schedule, database, deployment, or data was changed. P2 observation, P3 backfill/cutover, P4 restore gates, and the user's deferred 0.12 USDC S6 probe remain outstanding.

## Continuation update — 2026-12-08 00:04 Asia/Shanghai

- **P1 Staging path:** Created isolated Supabase project `xrcgknyremzuaibvmkoz` and empty Turso database `insight-staging`; GitHub `Staging` is restricted to the P1/P3 branches and points to those endpoints. Its secret-name inventory includes `STAGING_TURSO_PRICE_AUTH_TOKEN`, `SUPABASE_SERVICE_ROLE_KEY`, and `TURSO_PRICE_AUTH_TOKEN`. The Supabase service-role value is present by name but remains unverified and is deliberately unused by the P1 capture job.
- **P1 workflow:** PR #955 head `1b9f8e2435110d5524f51a59670719d17ff0afc8` adds an isolated `collect-staging` job, blanks Supabase write credentials and RPC credentials, pins both Staging endpoints, validates the target and UTC slot, and runs Turso-primary capture only. Quality Gate and CodeQL passed. PR #955 remains open/draft with `autoMergeRequest: null`. Run `47861154345` dispatched for 2026-12-08 00:00 Asia/Shanghai completed successfully at 00:02:51; only `collect-staging` ran, while Production `collect` and `evidence` were skipped. The log verified `slotMs: 1796659200000`, `slot=2026-12-07T16:00:00.000Z`, and `outcome=captured`, with 144/144 snapshot inputs persisted. The first of four W1 slots is complete; three successive real slots remain, starting at 00:30 Asia/Shanghai.
- **P2/P3 credentials:** The user asked to skip the Cloudflare D1 Read token and Staging `SUPABASE_DB_PASSWORD`. No production credential was substituted. The seven-day Durable Object observation remains open through no earlier than 2026-12-14 02:25:31 Asia/Shanghai; the latest D1 observer still has no successful row result.
- **P4 watchdog correction:** A fresh name-only GitHub inventory did not find `TURSO_OPS_DATABASE_URL`, `TURSO_WATCHDOG_READONLY_AUTH_TOKEN`, or `SNAPSHOT_SLOT_INTERVAL_MS` in Production. Earlier notes that these were present are superseded. The Production-bound report has not run; the generic production Turso write token will not be used for the read-only query. Other provider usage snapshots and the W4 backup/restore configuration remain incomplete.
- **Release boundary:** PRs #950, #951, #952, #953, and #955 remain open and have no auto-merge request. No P1/P3 migration, P2 D1 probe, production cutover or production database write, backup, R2 operation, restore, cleanup, or deployment occurred. The P1 validation wrote only to isolated Staging Turso. The 0.12 USDC S6 probe remains deferred.

## Continuation update — 2026-12-08 01:34 Asia/Shanghai

- **P1 W1 result:** All four successive 30-minute Staging runs passed. GitHub runs `47861154345`, `47867268572`, `47873760238`, and `47879962698` captured the `2026-12-07T16:00:00Z`, `16:30:00Z`, `17:00:00Z`, and `17:30:00Z` slots, respectively. Each `collect-staging` job completed successfully and verified the corresponding `snapshot_slots` row; each Production `collect` and `evidence` job was skipped. The first run's feed diagnostics were 117 successful, 27 failed, and 132 skipped observations out of 276; this does not change the verified slot-ledger results and should be considered when reviewing feed coverage.
- **Remaining P1 gates:** W2's 24-hour audit/dispatch and W3's legacy collector removal/production activation remain incomplete. No production scheduler, secret, database, or deployment was changed.
- **P2/P3:** The user deferred the dedicated D1 Read token and Staging `SUPABASE_DB_PASSWORD`, so those jobs remain skipped. No P3 migration was applied to the new Staging project. The P2 Durable Object observation cannot complete before 2026-12-14 02:25:31 Asia/Shanghai; the latest D1 probe still lacks a successful row result.
- **P4:** Production inventory lacks `TURSO_OPS_DATABASE_URL`, `TURSO_WATCHDOG_READONLY_AUTH_TOKEN`, and `SNAPSHOT_SLOT_INTERVAL_MS`; the read-only watchdog report has not run. Other provider usage snapshots and W4 backup/restore configuration remain incomplete.
- **Review and release:** PR #950's previous documentation commit passed Quality Gate and CodeQL; this update will trigger new checks. PRs #950, #951, #952, #953, and #955 remain open with auto-merge disabled. No production data write, migration, backup, R2 operation, restore, cleanup, merge, or deployment occurred. S6's 0.12 USDC paid probe remains deferred.

## Continuation update — 2026-12-08 02:09 Asia/Shanghai

- **P1 scheduler safety:** The four W1 Staging slots remain verified, but W2's 24-hour automated dispatch audit has not started; the four manual captures do not satisfy it. Review found the previous local Worker route could dispatch Production `collect.yml` and duplicate existing hourly GitHub schedules. The Worker is now committed as `04aec21f` in open draft PR #955; it is named `insight-scheduler-staging`, defaults to dry-run, and allowlists only `snapshot-collect.yml` on `wt/feat-p1-collect-scheduler`. Its focused Jest suite passed 7/7, Worker TypeScript, ESLint, and Prettier checks passed, and the commit hooks passed. GitHub Quality Gate run `47886344288` and CodeQL run `47886344098` passed. The Worker has not been deployed or dispatched.
- **P3 local verification:** Three focused Jest suites passed (26 tests total) for OAuth auth and the affected Turso repositories. The separate Node test suite for migration-number handling passed 7/7. The user deferred the Staging database password; no migration, backfill, or Staging database write was performed.
- **P2:** The user deferred the dedicated D1 Read token, so no new D1 probe ran. The seven-day Durable Object observation remains open through no earlier than 2026-12-14 02:25:31 Asia/Shanghai.
- **P4 watchdog:** The latest name-only Production inventory is authoritative: `TURSO_OPS_DATABASE_URL` and `TURSO_WATCHDOG_READONLY_AUTH_TOKEN` were not found, and `SNAPSHOT_SLOT_INTERVAL_MS` is absent. The shared write-capable token was not used. W4/W5 remain blocked by missing backup configuration, fresh provider snapshots, qualifying report history, and isolated restore evidence; no backup, R2, restore, or cleanup ran.
- **Review and release:** PR #950's previous head `cb9e5fc8` passed Quality Gate run `47886764762` and CodeQL run `47886764679`; this documentation correction will trigger fresh checks. PRs #950–953 and #955 remain open with auto-merge disabled. These local checks and documentation edits did not change Production. The S6 0.12 USDC paid probe remains deferred.

## Continuation update — 2026-12-08 02:56 Asia/Shanghai

- **P1 scheduler status:** The isolated Worker config remains in dry-run mode; its dispatch code allowlists only snapshot-collect.yml on the P1 Staging branch. The Staging-only workflow job is branch-guarded and targets the isolated Staging endpoints. Read-only Wrangler inspection found that insight-scheduler-staging is not deployed, so no scheduled dispatch is active and W2 has not started. No Worker deployment or GitHub workflow dispatch was performed.
- **P3 verification refresh:** The three focused Jest suites passed 26/26; npm run typecheck:fast passed; repository-wide ESLint passed with 0 errors and 14 warnings; Prettier and git diff --check passed. The earlier 21-test line is superseded by these 26-test results.
- **P3 resource bounds:** Added fail-closed limits for Turso reputation history batches and aggregate reads, plus per-row JSON and serialized batch byte caps. Boundary tests verify oversized writes are rejected before client.batch; no database was contacted.
- **P3 staging and cutover:** The Staging database password remains deferred by the user. No P3 migration, backfill, or production cutover was attempted. The task worktree remains dirty; controlPlaneRepository.ts and schema.ts overlap the P1 path claim and must be coordinated before shipping. A private local backup path was removed from the restore note before publication.
- **Release boundary:** No merge, deployment, Production data write, backup, R2 operation, or restore occurred during this continuation. P2 D1 observation is still skipped for lack of the dedicated read-only token, and the S6 0.12 USDC probe remains deferred.

## Continuation update — 2026-12-08 03:00 Asia/Shanghai

- **P1 Wrangler dry-run:** Wrangler 4.168.0 compiled the isolated scheduler bundle successfully (3.84 KiB) and listed only GITHUB_REPOSITORY, GITHUB_REF=wt/feat-p1-collect-scheduler, and SCHEDULER_MODE=dry-run. The command exited at --dry-run without deploying. The Worker still does not exist remotely, so no scheduled dispatch or 24-hour audit is active. See the [Wrangler deploy command](https://developers.cloudflare.com/workers/wrangler/commands/workers/) for dry-run semantics.

## Continuation update — 2026-12-08 03:48 Asia/Shanghai

- **Remote delivery:** Verified `origin/main` is `23d887290a2c15cd0d63f1e6882b13d180ed77f3`; PR #953 merged at that SHA. PR #951 (`a1c3f2e5695e65eef64350a4772b9337a80b03b8`) and PR #952 (`65f11df2440606b32423c6b5c795113da2776d36`) remain open with `autoMergeRequest: null`. #951 has no checks recorded for its current head. #952 Quality Gate run `47900688485` had `startup_failure` with zero jobs; one rerun is queued.
- **Release gate:** Managed `ship` for #951 was attempted and blocked by automatic review because the earlier explicit user instruction says subsequent PRs must remain open with auto-merge disabled. No workaround was used. The later request to merge all work conflicts with that instruction and requires a clarified release authorization before another merge/push attempt. No application deployment or production DB write was performed in this continuation.
- **P4 watchdog configuration:** A name-only Production inventory found `TURSO_OPS_DATABASE_URL` and `TURSO_WATCHDOG_READONLY_AUTH_TOKEN`. The dedicated token's signed `snapshot_slots:data_read` scope and a bounded one-row SELECT were verified earlier; the shared write-capable token was not used. the configuration write was recorded as 1,800,000 ms, but the later environment readback and report below establish the effective Production value as 900,000 ms, matching the 15-minute collector cadence. The report had not yet run from `main` at this update; Supabase/Neon/Cloudflare/R2 usage snapshots and backup/restore evidence are still incomplete.
- **P1/P2/P3/S6:** PR #955 remains an open draft, behind `main`, and its worktree contains extensive dirty changes; it was not pushed or deployed. P1 W2/W3 and production activation are incomplete. The user deferred the dedicated D1 Read token and Staging `SUPABASE_DB_PASSWORD`; those checks and P3 Staging migration/backfill remain skipped. P2 Durable Object observation cannot finish before 2026-12-14 02:25:31 Asia/Shanghai. The 0.12 USDC S6 paid probe remains deferred. P3's dirty overlapping code remains unmerged pending review and path-claim reconciliation.
- **Documentation:** This status correction is currently local and uncommitted in PR #950's worktree. No claim is made that it has been pushed or merged.

## Continuation update — 2026-12-08 04:06 Asia/Shanghai

- **Merged P4 maintenance:** PR #951 merged at `b684783587ed88c832630211f160e6dd5860f8c9`; PR #952 merged at `0686621230bfa56fdbfb6a9f7f9c488a9838296c`; PR #953 remains merged at `23d887290a2c15cd0d63f1e6882b13d180ed77f3`. PR #952’s Quality Gate and CodeQL checks succeeded after a zero-job startup failure rerun. All three changes are maintenance/workflow/documentation only; no application runtime deployment was required. The managed finish flow removed the two clean merged task worktrees; GitHub had already deleted their remote branch refs.
- **Watchdog report:** Manual Production-bound run `47906268052` on main SHA `0686621230bfa56fdbfb6a9f7f9c488a9838296c` completed successfully and uploaded artifact `database-watchdog-47906268052`. The artifact status is `degraded`: its bounded 48-hour Turso slot query sampled 0 rows at interval 900,000 ms. The Production variable is `SNAPSHOT_SLOT_INTERVAL_MS=900000`, consistent with the 15-minute snapshot collector workflow. Two Turso metrics were observed at 10.77% rows-read quota and 13.71% rows-written quota; Supabase, Neon, Cloudflare Workers/DO, and R2 metrics were unknown. The workflow issue job was skipped for this manual dispatch. No database write occurred.
- **P1/P2/P3/S6:** PR #955 remains an open draft and its worktree still contains extensive unrelated/generated-file changes; no unsafe bulk staging or deployment was done. P1 W2/W3 and production activation remain incomplete. P2's dedicated D1 Read token and P3's Staging `SUPABASE_DB_PASSWORD` remain user-deferred; no P3 Staging migration/backfill or production cutover was performed. P2 observation cannot finish before 2026-12-14 02:25:31 Asia/Shanghai. The 0.12 USDC S6 paid probe remains deferred.
- **Release boundary:** No runtime deployment, production schema/data write, backup, R2 transfer, restore, or cleanup was executed in this continuation. PR #950 merged at `eb2adbfff8a1228eb5d0cae1baa3fbc8335f257c`; the remote `main` SHA was verified to match.

## Continuation update — 2026-12-08 04:13 Asia/Shanghai

- **Remote delivery:** PR #951 merged at `b684783587ed88c832630211f160e6dd5860f8c9`, PR #952 at `0686621230bfa56fdbfb6a9f7f9c488a9838296c`, and documentation PR #950 at `eb2adbfff8a1228eb5d0cae1baa3fbc8335f257c`. PR #953 remains merged at `23d887290a2c15cd0d63f1e6882b13d180ed77f3`. The verified remote `main` SHA is `eb2adbfff8a1228eb5d0cae1baa3fbc8335f257c`. The maintenance and documentation PRs did not require an application deployment.
- **Production report:** Watchdog run `47906268052` completed successfully and uploaded `database-watchdog-47906268052`; its report status is `degraded`. The read-only 48-hour query returned 0 Turso slots at the configured 15-minute interval. Two Turso usage snapshots were available; Supabase, Neon, Cloudflare Workers/DO, and R2 metrics were unknown. No database write occurred. W4 daily coverage and the seven-day review have not passed; W5 remains unstarted.
- **Remaining P1/P3 changes:** PR #955 remains a draft behind `main`. Its worktree has 130 dirty entries, including 97 changed tracked files and 21,397 deletions, mostly generated cron output plus unrelated source changes. The PR head itself is the reviewed, pushed Staging-only scheduler change; the dirty local set was left untouched and unshipped. P1 W2/W3 and production activation remain incomplete. P3 has 13 dirty paths, including changes that overlap P1-owned database files; they remain uncommitted pending review and path-claim reconciliation.
- **Deferred gates:** No P3 Staging migration/backfill or production cutover was performed because the user deferred `SUPABASE_DB_PASSWORD`; no D1 observation ran because the dedicated read-only D1 token remains deferred. P2's observation cannot finish before 2026-12-14 02:25:31 Asia/Shanghai. The 0.12 USDC S6 paid probe remains deferred. No application deployment, production schema/data write, backup, R2 transfer, restore, or cleanup was performed in this continuation.

## Continuation update — 2026-12-08 04:43 Asia/Shanghai

- **P1 PR verification:** PR #955 is open and ready, based on `main` `7b8f97071bcaaa0b2bf5cd721be4c2b96c79285a`, at head `41ae4a22632cbec2a7dd643af54a54e02b8be385`. Its Quality Gate run `47913556203` and CodeQL run `47913556275` both succeeded. GitHub reports the PR as mergeable/clean and `autoMergeRequest` is null. The managed `ship` flow did not enable auto-merge because Dependabot PRs #932 and #934 also modify cron-bundle artifacts; the repository requires those shared generated bundles to be handled serially. Both dependency PRs remain open and are outside this change's reviewed scope.
- **P1 worktree audit correction:** The earlier description of 130 dirty entries as mostly unrelated changes is superseded. The preserved local recovery ref `codex/rescue-p1-dirty-20261208` contains the unshipped work. Review found a coordinated 30-minute collector/schedule and coverage-schema migration, ML label schema changes, product/API documentation and generated cron bundles, plus other source changes. This is not safe to bulk ship. The current `main` writer and schedule remain 15-minute; the proposed migration adds a 30-minute slot constraint and could reject writes from the current collector. The required Staging DB password was deferred, so this migration has not been applied or validated in Staging.
- **P1 scheduler/production:** Read-only Wrangler inspection found no remote `insight-scheduler-staging` Worker. The Worker remains undeployed and in dry-run configuration, so no automated W2 dispatch audit is active. W3 legacy collector removal and Production activation remain incomplete. The four previously verified Staging W1 slots remain the only completed P1 capture gate.
- **Other deferred gates:** The dedicated D1 Read token and Staging `SUPABASE_DB_PASSWORD` remain user-deferred; no P2 D1 observation or P3 migration/backfill/production cutover was performed. P2's seven-day observation cannot finish before 2026-12-14 02:25:31 Asia/Shanghai. The 0.12 USDC S6 paid probe remains deferred.
- **Write/deploy boundary:** No Production database migration or data write, runtime deployment, backup, R2 transfer, restore, or cleanup occurred in this update. No merge was performed for PR #955 because the managed serial-artifact gate is still blocked.

## Continuation update — 2026-12-08 15:19 Asia/Shanghai

- **P1 W2 restart:** Following the manually disabled state noted above, the user authorized a fresh observation window. Repository variables were set to `P1_STAGING_W2_START_AT=2026-12-08T07:30:00.000Z` and `P1_STAGING_W2_END_AT=2026-12-09T07:30:00.000Z`, exactly 24 hours on UTC half-hour boundaries. Workflow `445129184` was confirmed `active` at 15:18:54 Asia/Shanghai. Its first scheduled wake-up was 07:37Z / 15:37 Beijing, mapping to the 07:30Z Staging slot. No manual dispatch or Staging write occurred. This configuration was superseded before the first slot ran, as recorded below.

## Continuation update — 2026-12-08 15:35 Asia/Shanghai

- **W0 ML training diagnostic:** Read-only review of run `47913498105` found it started at 04:37:15 Asia/Shanghai. `Verify required secrets` passed; `Export bounded Turso and Archive B training data` failed while reading hourly Archive data with HTTP 402 at 04:38:43. Training and downstream gates were skipped; no model training, publication, or update occurred. The 402 alone does not establish a billing/quota root cause. Earlier run `47368150991` from 2026-12-04 had a different failure: model training, candidate checks, and regression gates passed, then `validate:ci:static` failed Prettier `format:check` for `.ml-training-state/state.json`; the other 2,745 checked files passed. Browser smoke and PR publication were skipped, and no model was replaced.

## Continuation update — 2026-12-08 15:46 Asia/Shanghai

- **P1 scheduler supersession:** PR #960 (`fix: use Staging pg_cron for P1 W2`) merged at 15:39:53 Asia/Shanghai and removed the native GitHub scheduled workflow. Its replacement is Staging `pg_cron` + `pg_net` dispatching `workflow_dispatch` for the GitHub Actions collector. Production deploy run `48012580498` succeeded and the live release SHA is `31c65867a9ce289159dff1710fca2aaf84183ec3`; this is a production code deployment, not a production database write. The prior user-authorized 15:30 Beijing restart had been applied to the old workflow, but no first slot ran before the workflow was removed.
- **Staging activation check:** Read-only catalog checks found `pg_cron` and `pg_net` available but not installed, no `cron.job`, no W2 config table, and no Staging Vault entry for the dispatcher token. No staging SQL/setup, token provisioning, GitHub dispatch, or Staging write was performed. PR #960's runbook requires explicit Staging setup and a fine-grained GitHub token with Actions write access stored in Staging Vault. W2 remains not started.

## Continuation update — 2026-12-08 16:21 Asia/Shanghai

- **W0 model freshness:** PR #961 merged to `main` as `5bb4caf72c2cdd3b170d604a2df876079e053a78`. Production run `48018003056` succeeded; the live release endpoint reports the same SHA. Production-domain assertion, payment-rail smoke, and release-manifest checks passed. The feature reuses the existing 30-day review boundary and surfaces stale/unknown status without changing model scores, training sources, or cron schedules. Local checks recorded by the task included 97/97 focused tests, fast typecheck, ESLint, Prettier, `git diff --check`, and read-only `build:cron:check` (14 bundles matched source).

## Continuation update — 2026-12-08 17:11 Asia/Shanghai

- **P1 native scheduler release:** PR #963 merged at 17:02:56 Asia/Shanghai as `c051f89c9593694dbf5c7446d759da7b1f040049`. Production deploy run `48025417292` succeeded at 17:06:02, including deployment checks; the live `/api/health/release` endpoint returned the same SHA. The design replaces Cloudflare scheduling for this isolated Staging dispatcher with scheduled GitHub Actions; it does not make GitHub Actions unlimited, and scheduled events may be delayed or dropped. The workflow uses the repository `GITHUB_TOKEN` with only `actions:write` and `contents:read`, pins dispatches to `main`, and keeps Production collection/evidence jobs out of Staging validation. Required PR checks all passed. The scheduler feature had 7/7 focused tests, focused TypeScript checks, workflow security validation, Prettier, `git diff --check`, and a read-only cron-bundle check (14 bundles matched source) pass. The obsolete SQL dispatcher approach was removed; production database scheduling and data were not changed.
- **P1 W2 window:** Workflow `445129184` is active. Repository variables are `P1_STAGING_W2_START_AT=2026-12-08T09:30:00.000Z` and `P1_STAGING_W2_END_AT=2026-12-09T09:30:00.000Z`, a 24-hour half-open interval on UTC half-hour boundaries. The first expected Staging slot is 17:30 Asia/Shanghai and its scheduled dispatcher tick is 17:37. The last scheduler-run check at 17:09 found no run, and no new Staging capture had occurred; the window had not started. Do not count it as passed until all 48 child captures and bounded Staging Turso readback reconcile exactly.
- **Remaining gates:** P1 W2 is pending; P1 W3 legacy collector removal/Production activation, P2's seven-day observation, P3 migration-lineage reconciliation and cutover, and P4 W4/W5 remain incomplete. The user-deferred D1 observation credential, P3 Staging database password, and 0.12 USDC paid probe remain deferred. No Production database migration, write, backup, R2 operation, restore, or cleanup was performed in this update.

## Continuation update — 2026-12-08 17:48 Asia/Shanghai

- **P1 W2 first attempt failed:** The 24-hour attempt configured for `2026-12-08T09:30:00.000Z`–`2026-12-09T09:30:00.000Z` expected its first scheduled trigger at 17:37 Asia/Shanghai for the 17:30 slot. No run appeared by the 17:47:12 strict lateness cutoff, and no `snapshot-collect.yml` child run or Staging write occurred. Direct GitHub Actions API checks confirmed scheduler workflow `445129184` remained active, the default branch was `main`, and both non-secret W2 variables existed by name. The delivery failure's cause is unknown. Per the runbook, mark this entire W2 attempt failed and do not backfill the missing slot. Configure a new full 24-hour window only after recording this failed attempt.

## Continuation update — 2026-12-08 17:52 Asia/Shanghai

- **P1 W2 retry window:** After recording the first attempt's missed 17:37 scheduled event and 17:47:12 cutoff, repository variables were reconfigured to `P1_STAGING_W2_START_AT=2026-12-08T10:30:00.000Z` and `P1_STAGING_W2_END_AT=2026-12-09T10:30:00.000Z`. Read-only API checks verified both exact non-secret values. The workflow remains active; the new 24-hour half-open window starts at 18:30 Asia/Shanghai, and its first expected scheduler tick is 18:37. No capture has yet occurred in this new window. Treat it as pending until all 48 scheduled captures and Staging readback pass; no manual dispatch or backfill is allowed.

## Continuation update — 2026-12-08 19:50 Asia/Shanghai

- **P1 W2 second attempt failed:** The configured window was 2026-12-08T10:30:00.000Z through 2026-12-09T10:30:00.000Z, with its first expected scheduler tick at 10:37Z (18:37 Beijing). A read-only final run-list check at 11:44:37Z (19:44:37 Beijing) found no schedule run for workflow 445129184; the bounded child-dispatch run query also returned no collector run in the window. The workflow was still active before cleanup. The repository-wide schedule run list contained other schedule events at 10:47:31Z, 11:09:43Z, and 11:50:24Z, but none for P1; this does not identify why this workflow was omitted. No scheduled Staging capture/write is evidenced; the cause remains unknown. Per the runbook, the attempt is failed and no slot is backfilled.
- **Scheduler cleanup:** After recording the failure, workflow 445129184 was disabled. P1_STAGING_W2_START_AT and P1_STAGING_W2_END_AT were deleted; a subsequent read-only check verified state disabled_manually and both variables absent. No replacement W2 window has been configured.
- **W0 release:** PR #965 and Production run 48030603547 are recorded above. The bounded diagnostics do not identify the Archive B HTTP 402 root cause, and no model training or update is claimed.
- **Other gates:** W2/W3, P2 observation, P3 migration-lineage reconciliation and cutover, and P4 W4/W5 remain incomplete. The D1 read-only credential, P3 Staging database password, and 0.12 USDC paid probe remain user-deferred.

## Continuation update — 2026-12-08 20:20 Asia/Shanghai

- **P1 W2 second attempt failed and was stopped:** The 2026-12-08T10:30:00.000Z–2026-12-09T10:30:00.000Z window had its first expected tick at 10:37Z. At 11:44:37Z, no scheduler run or child collector run existed. The workflow was still active before cleanup; no Staging write is evidenced and the cause is unknown. The workflow was then disabled and both W2 repository variables were deleted and verified absent. Repository-wide schedule-run metadata showed other workflows ran at 10:47:31Z, 11:09:43Z, and 11:50:24Z; this does not explain the missing P1 event.
- **P1 alternative dispatcher:** PR #967 merged as 50013a16820d42cbd2c29acb0f80461f780348d4. Production deploy run 48053961380 completed successfully at 19:55:04 Asia/Shanghai, and the live release endpoint returned that SHA. Its runbook’s read-only Staging check at 20:20 Asia/Shanghai found pg_cron and pg_net installed, one `p1_staging_w2.config` row with `active=false`, zero `p1_staging_w2.dispatch_audit` rows, no `p1-staging-w2-dispatch` cron job, and no Vault token metadata. No token provisioning, cron activation, fallback dispatch, or W2 Staging capture/write occurred; the dispatcher remains inactive pending safe Vault token provisioning and explicit activation. The fallback requires a fine-grained GitHub Actions token stored in the isolated Staging project's Vault, followed by reviewed Staging-only setup and activation.
- **W0 release:** PR #965's bounded Archive B diagnostics are live. Its HTTP 402 root cause remains unknown; no model training or model update is claimed.
- **Other gates:** W2/W3, P2 observation, P3 migration-lineage reconciliation and cutover, and P4 W4/W5 remain incomplete. The D1 read-only credential, P3 Staging database password, and 0.12 USDC paid probe remain user-deferred.

## Continuation update — 2026-12-08 21:55 Asia/Shanghai

- **P1 PAT validation:** The supplied GitHub PAT validation against `/user` returned HTTP 401. No credential value is recorded here, and this review did not retry it. The latest verified Staging snapshot at 20:20 Asia/Shanghai showed no Vault token metadata, no active dispatcher cron job, and zero dispatch-audit rows; no new W2 dispatch or capture was initiated. W2 remains blocked pending a valid minimum-scope PAT entered directly into Staging Vault and explicit dispatcher activation.
- **W0 Archive B evidence:** Scheduled backup run `46913227973` (`Supabase Archives Backup`) succeeded on 2026-12-02, but that historical run is not current proof of Archive B availability. ML training run `47913498105` failed at the Archive hourly read with HTTP 402; its retained logs contain no request ID or response body, and model training was skipped. Transfer run `48009242714` failed with HTTP 402 while reading the main Supabase `snapshot_archive_exports` source batch, not Archive B. PR #965 merged at 2026-12-08 17:33:17 Asia/Shanghai and added bounded Archive B diagnostics; no `ml-train-cron.yml` run on `main` was created after that merge through 21:55, so the diagnostics have not yet been exercised by a later training run. The precise 402 cause remains unknown. This verification used retained Actions logs/metadata and repository source only; no artifacts, secrets, databases, or R2 objects were accessed.

## Continuation update — 2026-12-09

- **S6 release verification:** PR #982 head `784f70642d3bf9e4219b2827b651fef9d5ad35a1` merged as `9b4579a59ea1067b5bba0691c929a08e63167a0c` at 2026-12-09 20:01:24 Asia/Shanghai. Production deploy run `48297310683` succeeded; the production domain served the merge SHA, the release smoke passed, and the release manifest was retained. The automated smoke checks only unpaid 402 challenges and made no settlement. It is separate from the six S6 paid cases. No paid S6 request was issued during this continuation; `participants_after` and the 0.12 USDC budget remain unverified in production.

- **External-ledger assessment:** A dedicated append-only S6 ledger could technically fit in the existing shared Turso ops database, but the configured target and token scope have not been verified. No new database resource is needed for that design. A fail-closed schema could constrain the single plan ID, fixed six participants, and 20,000 atomic USDC per reservation; a unique `(plan_id, participant)` key would block repeats. Record outcomes in a separate append-only table. A full run has a design estimate of at most six reservation rows plus six outcome rows (12 logical row additions), assuming one of each per fixed participant and no replay; this is not a provider billing measurement. Exact billable reads/writes and current plan headroom were not inspected. Turso documents table/action-scoped tokens, so a separate token restricted to these tables with read and insert permissions could prevent the runner from updating or deleting ledger rows. The shared ops database would still share its quota, restore, and database-administrator boundary; a broader credential or administrator could reset it. A dedicated database would provide stronger isolation but would require a new resource, which was not created. See [Turso token permissions](https://github.com/tursodatabase/agent-skills/blob/main/skills/turso-cloud/turso-cloud-auth/overview.md), [libSQL transaction modes](https://github.com/tursodatabase/turso-docs/blob/main/sdk/ts/reference.mdx), and [Turso pricing and metering](https://turso.tech/pricing).

- **Schema and cost gate:** The P4 Turso ops schema v11/repository work remains unmerged and dirty under its managed claim. No S6 migration or repository files were changed, no Turso resource was created, and no live database call or DDL was made for this assessment. Coordinate with the serial schema owner after P4 releases the claim; check the existing token scope, current plan/usage, and overage settings before any write. The estimate above is bounded logical row additions only, not a claim that the total cap is tamperproof across administrators or environments.

- **Payment gate:** The merged runner has no configured production atomic-ledger adapter or independent Base receipt verifier, and still requires an approved runtime key. The local journal and test mock do not satisfy those requirements, so the paid probe remains fail closed. No paid S6 request was issued during this continuation; no live database call or DDL was made for this assessment; and no secret value was inspected.

## Continuation update — 2026-12-10 S6 asset-slot correction

- **Plan correction:** S6 now defines six immutable request slots by asset symbol on analytics chain `1`: BTC, ETH, USDC, COMP, UNI, and BNB. Their exact quorum provider sets are `api3,band,chainlink,dia,reflector,twap` for BTC, ETH, USDC, and UNI; `api3,chainlink,dia,twap` for COMP; and `band,chainlink,dia` for BNB. Provider names are quorum evidence only; they do not create requests or payment destinations. The source has no `participants_after` field, so the local transport derives included providers from `data.providerPrices` rows with `status=success`, `countsTowardOracleQuorum=true`, and `isOutlier=false`, requires the reported `participantCount` to match, then requires exact set equality before advancing.
- **Request and payment terms:** The x402 analysis request uses `chainId=1`. The plan does not specify `action` or `tradeAmountUsd`; the user confirmed the existing Base example values `action=swap` and `tradeAmountUsd=1000` for local development and offline tests. Payment terms remain Base `eip155:8453`, the fixed USDC contract and recipient in the S6 policy, 20,000 atomic USDC per request, and a global cap of six asset slots / 120,000 atomic USDC. The additive v2 schema carries any v1 reservation total forward and blocks new slots when legacy reservations exist.
- **Local implementation:** The local branch adds ordered Turso migration `0002_asset_slots.sql` without editing the published v1 migration, asset-keyed append-only reservation/outcome tables, a production-keyless x402 transport using only `PAYMENT-SIGNATURE`, strict challenge/body parsing, an independently verified Base receipt requirement, and a managed production CLI entrypoint behind explicit gates. The x402 analysis call sends no API-key `Authorization` header. The production adapter is pinned to the fixed Production Turso host and also requires the explicit Production enable flag. The durability boundary describes atomic append-only behavior in that database under its runtime token; it does not protect against a database administrator, a database restore, or retargeting credentials.
- **Managed CLI:** The dispatch entry is `node --import tsx scripts/x402/s6-base-capped-production.mts --target production --enable-production --enable-dispatch`; journal initialization adds `--initialize-ledger`. Both paths require the Production enable and dispatch environment gates. These commands were not run in this continuation.
- **Not yet verified:** This continuation ran local and in-memory checks only. It did not connect to Turso or Base, inspect credentials or ACLs, apply any migration, request a quote, settle a payment, or deploy. Runtime-token table/action permissions, actual remote multi-client reservation behavior, Production pre-trade participant output for all six assets, and the deploy remain unverified. No trusted signer or externally verified receipt is available in this work session, so the six real payments are still blocked. No live S6 request or payment is claimed.

## Continuation update — 2026-12-10 P1 W2 clock-source correction

- **Canonical W2 path:** The supported dispatcher is the explicitly activated
  Staging `pg_cron` + `pg_net` job, which dispatches `snapshot-collect.yml` on
  `main` with `staging_validation=true` and
  `turso_only_manual_validation=true`. This local correction removes the native
  `p1-staging-scheduler.yml` entrypoint and its schedule-only helper, updates
  the child workflow comments and scheduler documentation, and adds static
  coverage against restoring a second workflow clock. The pg_cron installer
  still creates functions only; `activate()` is the explicit job-creation gate.
- **Failure evidence retained:** Both 24-hour native schedule attempts remain
  recorded above as failed: no expected schedule or child run appeared by the
  cutoff, no Staging write is evidenced, and the cause is unknown. Workflow
  `445129184` remains recorded as `disabled_manually`; both W2 variables were
  verified absent. These failures are not converted into W2 passes.
- **Staging state supplied for this task:** pg_cron is inactive, no W2 cron job
  exists, there is no Vault dispatcher-token metadata, and the dispatch audit
  has zero rows. No database or credential was accessed in this local
  documentation/code change. No GitHub configuration, variable, secret,
  database, or deployment state was changed.

## Continuation update — 2026-12-23 D1 ops-plane cutover

- **Shipped:** PR #1204 (rebase-merged as `52e2cdbe`, deploy run `51321312367`
  succeeded, release endpoint returns that SHA) moves API-key hourly usage,
  provider reputation and coverage SLO to D1, removes the `REPUTATION_STORAGE`
  mode flag and placeholder reputation seeding, and strips Turso build
  variables/Worker secrets from the production release path. Worker and
  Next.js routes no longer import the retired Turso modules. See
  `docs/operations/d1-ops-plane-cutover.md`.
- **Migrations:** `d1-feed-registry-migration.yml` run `51321377753` applied
  `0174_api_key_usage.sql` and `0175_coverage_slo_d1_rollout.sql` and verified
  the schema readback. `0176_coverage_slo_d1_start_slot.sql` corrects the
  provisional 12:00Z start slot to 11:00Z so the first post-deploy coverage slot
  is accepted.
- **Reputation production check:** manual `reputation-cron.yml` run
  `51322037484` succeeded and persisted D1 scores.
- **Coverage production check:** `coverage-slo.yml` was `disabled_manually`;
  after enabling it, manual run `51322031005` failed closed at the D1 rollout
  gate with `COVERAGE_SLOT_BEFORE_ROLLOUT` (the expected 11:30Z slot predated
  the provisional 12:00Z marker). Migration `0176` moved the start slot to
  11:00Z (applied by migration run `51323529530`). PR #1207 added D1 HTTP
  session batch support for the Node feed-registry read and was squash-merged
  as `ced863d9` (deploy run `51369344619` succeeded). Manual coverage run
  `51369480703` then succeeded end to end on slot `2026-12-23T15:30:00Z`,
  evaluating and persisting all five targets including HYPE:999. Results are
  `INSUFFICIENT_COVERAGE` / rolling `MEASUREMENT_GAP` because providers are
  stale or chain-mismatched (`SOURCE_TOO_OLD`, `CHAIN_MISMATCH`,
  `PROVIDER_UNAVAILABLE`), not because of D1 collection failure.
- **Historical hourly backfill blocked:** enabled `backfill-hourly-snapshots-d1`
  dry-run `51318147158` failed with `BLOCKED: Operation was blocked: SQL read
operations are forbidden (reads are blocked, do you need to upgrade your
plan?)`. No Turso rows were read and no D1 rows were written; history remains
  limited to the post-2026-12-22 D1 pipeline window pending an owner decision
  on Turso read capability or an exported copy.
- **Local verification:** full Jest `4124 passed, 1 skipped`; typecheck clean;
  `test:reliability` on this host had two pinned stale-admissibility failures
  that also occur on `main` here, while GitHub CI Reliability passed after the
  bundle-marker fix. The stale dependabot PR #1162 blocking the cron-bundle
  artifact gate was closed with owner approval.

## Continuation update — 2026-12-23 historical hourly backfill cancelled

The owner decided historical data is not needed. The repository variable
`HOURLY_SNAPSHOTS_BACKFILL_ENABLED` was deleted, the one-time Turso hourly
backfill is cancelled, and pre-cutover historical hourly rows are intentionally
not retained. Hourly analysis history intentionally begins with the D1 pipeline
data from 2026-12-22 onward. See the change record in
`docs/operations/d1-ops-plane-cutover.md`.

## Continuation update — 2026-12-24 runtime task simplification

Reviewed scheduled workflow consumption against Telegram-reachable paths
(`/api/telegram/*`, `/api/v1/safety/prediction-guard*`) before changing
cadence. Telegram scenario assessment calls `preTradeSafetyCheck`, which reads
the D1 manipulation-cost advisory (2h freshness limit) and market reference
(3h freshness limit), and consensus pricing reads D1 reputation scores. Those
consumers shaped the safe cuts:

- **`d1-manip-cost-collect.yml`:** four 15-minute schedules reduced to hourly
  (`3 * * * *`). The existing market-reference runner already accepts this
  slot and keeps both advisory reads inside their freshness limits.
- **`reputation-cron.yml`:** native fallback reduced from every 2 hours to
  every 6 hours (`7 */6 * * *`). Observed scheduled runs were already ~5-9h
  apart under GitHub throttling, and scores change slowly.
- **`d1-feed-registry-publish.yml` left hourly:** it is also the hourly
  `hourly_price_snapshots` writer (`writeHourlySnapshotsFromObservations`), so
  slowing it would change history freshness.
- **`coverage-slo.yml`:** kept its 15-minute fallback clock, but now runs the
  committed `.github/cron-dist/coverage-slo.mjs` bundle instead of `npm ci` +
  `tsx`, removing per-run dependency installation without changing collection.
- **`settlement-evidence-neon.yml`:** reduced from every 30 minutes to hourly
  (`41 * * * *`), and switched from `npm ci` + `tsx` to the committed
  `.github/cron-dist/collect-settlement-evidence.mjs` bundle. The workflow's
  own Neon estimate halves from 60 to 30 CU-hours/month at the new cadence.
- **`production-provenance-audit.yml`:** reduced from every 10 minutes to a
  daily `17 3 * * *` audit with a 26-hour lookback, preserving coverage of all
  versions while removing ten-minute Cloudflare API polling.
- **`db-health-watch.yml`:** removed the obsolete `daily-report-cron.yml`
  stale-heartbeat check that was filing false incidents while the Supabase
  REST probe was healthy. The Supabase probe, auto-restart cooldown, incident
  filing, and healthy auto-recovery remain intact for Telegram's
  account/credit/assessment dependency.

Focused node workflow tests (`reputation-cron-workflow.test.mts`,
`coverage-slo-dispatcher.test.mjs`) passed. Actual GitHub Actions minutes,
Workers/D1/provider savings are not measured in this change; only workflow
schedule counts and per-run dependency installs are reduced.

## Continuation update — 2026-12-24 deeper runtime cleanup

- **Hourly feed publisher bundled:** added `publish-feed-registry` to the
  committed `.github/cron-dist` esbuild entries and switched
  `d1-feed-registry-publish.yml` from `npm ci` + `tsx` to the bundle. This
  removes dependency installation from the hourly job that also writes the
  Pyth hourly snapshot observations; publication behaviour and schedule are
  unchanged.
- **Dead legacy runtime code removed:** deleted the retired Turso ops
  repositories (`feedHealthRepository`, `hourlyPriceProjectionRepository`,
  `manipCostRepository`, `marketReferenceRepository`), dead Turso price
  history/records/cadence modules and `slotAlignedPage`, with their tests.
  No runtime, workflow, or retained archive script imported them. Also removed
  the tombstoned `/api/cron/sync-feeds` route that only returned HTTP 410.
- **Left intentionally unchanged:** hourly feed-registry publish cadence
  (writes hourly snapshots), coverage SLO cadence, Supabase DB health probe
  (Telegram account/credit path), and the archived Turso client/schema files
  still used by manual archive tooling.

## Continuation update — 2026-12-24 retired cron ledger and cancelled paths

- **Legacy Supabase cron-control ledger retired:** removed
  `scripts/cron-control.mjs`, its timeout test, and guard/start/finish steps
  from `coverage-slo.yml`, `reputation-cron.yml`, and `billing-cron.yml`.
  Coverage and reputation already run directly against D1 and native GitHub
  slots; coverage repeats in the same 1800s slot are skipped by
  `hasCoverageSample` before provider probes. Billing retains its Supabase
  credentials for the billing data path, not for dispatch telemetry. Removed
  `SUPABASE_*`, `CRON_WORKFLOW`, `CRON_DISPATCH_ID`, and the legacy
  `dispatch_id` workflow input from the coverage/reputation workflows.
- **Cancelled backfill removed:** deleted
  `scripts/backfill-hourly-snapshots-d1.mts`,
  `.github/workflows/backfill-hourly-snapshots-d1.yml`, and its
  `tsconfig.scripts.json` entry, matching the owner's decision not to retain
  pre-cutover history.
- **Retired scheduler experiment removed:** deleted the never-deployed
  `workers/collect-scheduler`, `workers/insight-scheduler`, and
  `src/lib/cloudflareScheduler/__tests__/scheduler.test.ts` after the P1 W2
  retirement.
- **Intentionally not changed:** hourly snapshot collection architecture
  (`daily-report-cron.yml` + Pyth forward-only observations) and Supabase DB
  health probe; no Telegram API path or freshness budget was changed.

## Delivery record — 2026-12-24 cleanup series

- **PR #1214 (`e9cf6103`):** reduced non-Telegram scheduled load; deploy run
  `51383947274` succeeded. Manual `db-health-watch.yml` run `51384121538`
  succeeded and closed the false incident issue `#918`.
- **PR #1216 (`c4c6d012`):** bundled the hourly feed-registry publisher and
  removed dead legacy Turso modules plus `/api/cron/sync-feeds`; deploy run
  `51388439653` succeeded, release endpoint returned `c4c6d012`, and manual
  publisher run `51388484650` succeeded.
- **PR #1218 (`e4354e2c`):** retired the Supabase cron-control ledger,
  removed cancelled backfill and retired scheduler experiment files; deploy run
  `51393024873` succeeded, release endpoint returned
  `e4354e2cd84e0ad6590f84e39cc08ebb977f2ee5`, and manual reputation run
  `51393101710` succeeded (`56/65` providers).
- **Verification:** focused workflow node tests passed (7 tests), app
  `tsc --noEmit` passed, `knip` passed in CI, and edited workflow YAML parsed
  cleanly. No Telegram API code or freshness budget was changed.
