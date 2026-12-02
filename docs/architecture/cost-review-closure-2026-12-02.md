# Cost architecture review closure

Review date: 2026-12-02 (Asia/Shanghai)

This record separates measured account usage from source changes and from items
that still need a full observation window or production access.

## Turso usage after the December reset

Source: Turso account Billing/Usage screens for the `imokokok` Free account and
the single `insight` database. Snapshot read at approximately 2026-12-02 16:14
Asia/Shanghai. The account billing cycle shown was 2026-12-01 through
2027-01-01.

| Meter        |   Current | Free-plan limit |  Used | Assessment                                     |
| ------------ | --------: | --------------: | ----: | ---------------------------------------------- |
| Rows read    |    14.44M |            500M | 2.89% | Within limit                                   |
| Rows written |   924.58K |             10M | 9.25% | Within limit; below the review's 60% threshold |
| Bytes synced |       0 B |            3 GB |    0% | Within limit                                   |
| Storage      | 516.32 MB |            5 GB | 10.3% | Within limit                                   |
| Databases    |         1 |             100 |    1% | Within limit                                   |

The write allowance remaining at this snapshot was approximately 9.08M rows.
The billing screen showed no current spend, payment method, or invoice. These
figures close the immediate post-reset check only; they do not establish a
month-end run rate. Capture another reading near the end of the billing cycle
and investigate if writes approach 60% before then.

## Insight capture clock

Source changes are in the isolated worktree `wt/ops-independent-capture-clock`:

- Add Cloudflare Cron at minutes 7, 22, 37 and 52 of each hour.
- Keep Supabase `pg_cron` as the primary scheduler. The Worker calls the
  existing service-role-only RPC, which queues the existing GitHub Actions
  recovery workflows.
- The GitHub dispatch token remains in Supabase Vault; the Worker uses the
  already-allowlisted `SUPABASE_SERVICE_ROLE_KEY` secret.

This removes `pg_cron` as the only clock. The path still needs Supabase
PostgREST, the database and its `pg_net` outbound worker. It is **not yet
resolved in production**: the change has not been released, and the Worker
binding, GitHub callback and slot reconciliation have not been verified.

Release acceptance:

1. Confirm the deployed Worker has the Cron Trigger, the Supabase URL binding
   and the existing service-role secret.
2. Verify the Supabase `cron_dispatch_runs` callback reaches `succeeded` and
   the corresponding raw capture exists in Turso.
3. Reconcile expected 15-minute slots for at least 24 hours. If gaps persist,
   inspect the `pg_net` outbound worker and GitHub dispatch outcomes; a Worker
   log of `dispatched=true` only confirms that the RPC queued a request.

## Neon observation

Sources: read-only SQL counts and database-size queries on the Neon project,
plus Neon project metadata. The project was created on 2026-11-30, so the
requested two-week observation window is not complete.

- Project plan: Free; configured minimum and maximum compute are both 0.25 CU.
- Exact database size: 7,970,816 bytes from `pg_database_size()`.
- Exact counts: 54 `settlement_market_watch` rows, 0
  `settlement_window_candles`, and 0 `settlement_evidence_packs` rows.
- Existing watch rows were last updated on 2026-11-06; no fresh Neon writes
  were observed. The data appears older than this Neon project; confirm whether
  that is an intentional seed/import before enabling production reads.
- Neon API logical size was approximately 32.2 MB. This is a separate provider
  metric from `pg_database_size()` and must not be compared as if it were the
  same measurement.
- The project consumption API returned HTTP 403 on the Free plan, so a CU-hour
  alert could not be verified through that endpoint.

Continue a low-frequency observation through 2026-12-14: compute time, fresh
row growth, fallback count, and storage. Keep the existing read feature flag
off until the data is fresh and the two-week measurements support a cutover.

## Unit economics inputs still missing

The source material does not yet contain the following measured inputs, so a
reliable per-decision margin cannot be calculated without inventing values:

- Vendor billing and request fan-out per market-data lookup.
- Settlement gas distribution, failed transactions and chain-specific fees.
- Retry counts and cost amplification across database, network and GitHub
  workflow retries.
- Fixed and variable allocation across Supabase, Turso, Neon, Cloudflare,
  GitHub Actions and RPC providers.

Collect these by request or decision ID and report both successful and failed
attempts. Keep costs in the source currency and record the exchange rate and
timestamp when converting. Until the inputs exist, use scenario ranges rather
than a single claimed unit cost.

## PriorSeal and repository hygiene

- Current `origin/main` already contains the reviewed 15-minute Cron, fast
  `/health/live`, D1 capability-12 guard, and optional R2 archival path. D1
  remains canonical; no source change from the old review is required here.
- Production D1 migration `0012_evidence_archive_r2_index.sql` is applied to
  `priorseal-production`: a read-only remote SELECT returned
  `applied_at = 2026-11-13 16:41:58`. The SELECT reported zero rows written.
- No PriorSeal code change is needed for the reviewed items; production D1
  remains canonical and the optional R2 archive remains unbound.
- Existing dirty worktrees and user-owned untracked files were left untouched.
  This task uses its own isolated worktree and did not change dependency files.
- No Next.js/vinext dependency upgrade was made. Treat that as a separate
  dependency task with its own isolated install and release checks.

## Verification and resource use

- `npm run typecheck:fast -- --incremental false`: passed earlier in this
  worktree.
- Prettier check and `git diff --check`: passed after the source and docs
  changes.
- No test suite, build, dependency install or migration was run for this
  closure record. The worktree already has its isolated dependencies.
- The Next.js repo pins Node 22.23.2. The current shell lacks the `nvm`
  command, so future Node commands in this task must use the installed
  22.23.2 binary through a command-scoped `PATH`; do not change the machine
  default.
