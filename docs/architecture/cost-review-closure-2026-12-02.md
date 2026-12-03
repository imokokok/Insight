# Cost architecture review closure

Review date: 2026-12-02 (Asia/Shanghai)

This record separates measured account usage from source changes and from items
that still need a full observation window or production access.

## Turso usage after the December reset

Source: Turso account Billing/Usage screens for the `imokokok` Free account and
the single `insight` database. Snapshot read at approximately 2026-12-02 16:14
Asia/Shanghai. The account billing cycle shown was 2026-12-01 through
2027-01-01.

| Meter        |   Current | Free-plan limit |  Used | Assessment                                                     |
| ------------ | --------: | --------------: | ----: | -------------------------------------------------------------- |
| Rows read    |    14.44M |            500M | 2.89% | Within limit                                                   |
| Rows written |   924.58K |             10M | 9.25% | Within limit at snapshot; constant-rate estimate exceeds limit |
| Bytes synced |       0 B |            3 GB |    0% | Within limit                                                   |
| Storage      | 516.32 MB |            5 GB | 10.3% | Within limit                                                   |
| Databases    |         1 |             100 |    1% | Within limit                                                   |

The write allowance remaining at this snapshot was approximately 9.08M rows.
The billing screen showed no current spend, payment method, or invoice. These
figures close the immediate post-reset check only; they do not establish a
month-end run rate. A simple constant-rate estimate from the snapshot time to
the 31-day cycle end is approximately 17.1M–21.3M rows: 924.58K observed writes
over 40.2 hours (cycle starts at 2026-12-01 00:00 Asia/Shanghai) implies 17.1M;
over 32.2 hours (cycle starts at 2026-12-01 00:00 UTC) implies 21.3M. This is an
estimate, not a forecast; the exact billing-boundary timezone and whether this
early-cycle activity is representative are unverified. A live follow-up meter
read was unavailable. Refresh the account meter and compare daily deltas before
changing capture fidelity or plan.

The read-only GitHub Actions variable check found
`TURSO_PRICE_WRITE_MODE=primary` and
`TURSO_PRICE_PROJECTION_MODE=turso`. The Supabase
`price_snapshot_collection_runs` ledger has 162 historical rows, from
2026-10-29 18:30 UTC through 2026-10-31 18:15 UTC; a read-only count/min/max
query on 2026-12-02 confirmed this. It does not describe the current
Turso-primary write path. Current raw-stream per-slot summaries are in Turso
`snapshot_slots.summary_json`; the collector now emits that summary in each
GitHub Actions run. It explains the adaptive raw-row persistence shape, not
the complete account-billed write total, which also includes hot read-model
and projection tables.

Aggregate the active raw-stream summary in the Turso `insight` database:

```sql
SELECT
  date(slot_ms / 1000, 'unixepoch') AS day_utc,
  count(*) AS captured_slots,
  sum(json_extract(summary_json, '$.received')) AS received,
  sum(json_extract(summary_json, '$.persisted')) AS raw_rows_persisted,
  sum(json_extract(summary_json, '$.stableSkipped')) AS stable_skipped,
  sum(json_extract(summary_json, '$.fullResolution')) AS full_resolution,
  sum(json_extract(summary_json, '$.initial')) AS initial,
  sum(json_extract(summary_json, '$.stateTransition')) AS state_transition,
  sum(json_extract(summary_json, '$.errorChange')) AS error_change,
  sum(json_extract(summary_json, '$.hourlyBaseline')) AS hourly_baseline,
  sum(json_extract(summary_json, '$.priceChange')) AS price_change,
  sum(json_extract(summary_json, '$.deviationChange')) AS deviation_change,
  sum(json_extract(summary_json, '$.dataAgeChange')) AS data_age_change,
  sum(json_extract(summary_json, '$.confidenceChange')) AS confidence_change
FROM snapshot_slots
WHERE slot_ms >= CAST(strftime('%s', 'now', '-14 days') AS INTEGER) * 1000
GROUP BY 1
ORDER BY 1 DESC;
```

Compare the per-slot raw-row trend with the Turso account meter. The SQL result
is not a replacement for the account total because it excludes writes to the
hot `price_latest` model, projections and other Turso tables.

## Insight capture clock

The account was already using all five Workers Free Cron triggers. A first
attempt to add a sixth trigger to `insight-web` failed at the Cloudflare account
limit, so the new Worker entrypoint and trigger were removed from Insight.
The recovery clock now reuses the existing `insight-cf-sentinel` 15-minute
trigger at `7,22,37,52 * * * *` UTC; its existing five-minute probe remains
unchanged.

The Sentinel calls the existing service-role-only
`dispatch_turso_fallbacks_if_unprojected()` RPC. The RPC resolves the current
slot from the database clock and uses the shared dispatch ledger/receipts to
queue only missing snapshot or projection work. This bypasses `pg_cron` as the
only wakeup source without adding a Worker, database, Cron trigger, credential,
or paid plan. The routine RPC path still depends on Supabase PostgREST, the
database and `pg_net`. The pre-existing direct Turso/GitHub emergency path
remains as a 45-minute backstop when the RPC returns no work or fails.

Production evidence: Sentinel source is merged at
`37bfaa5913e08ecc588fe4b34badb512e2abda79`; Wrangler deployed Worker version
`c3329a0e-888b-4674-9d0e-d0d5fe501b4c`. A read-only Cloudflare API query
confirmed the schedules are still `*/5 * * * *` and
`7,22,37,52 * * * *`. The early RPC's `dispatched=true` means queued, not
completed. The 24-hour slot-reconciliation window is still pending.

Acceptance: compare expected 15-minute slots in Turso with `cron_dispatch_runs`
and GitHub workflow outcomes for at least 24 hours after deployment. If gaps
persist, inspect `pg_cron`, `pg_net`, RPC results and workflow failures. The
45-minute direct path has no `dispatch_id`, so verify it through Sentinel's
`dispatch:recent` KV record and the corresponding GitHub run. Preserve the
no-cross-slot-backfill rule.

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

- Sentinel `node --check` and Wrangler 4.166.0 `deploy --dry-run` passed; the
  production deployment and schedule query also succeeded. The Sentinel repo
  has no automated checks configured.
- Insight `npm run typecheck:fast -- --incremental false`, targeted Knip,
  Prettier and `git diff --check` passed during the original work. This cleanup
  uses the repository's normal `ship` release gate and GitHub CI.
- The Insight worktree helper installed isolated Node 22 dependencies
  (approximately 2.0 GB) because the primary checkout dependency set differed
  from `origin/main`; no package or lockfile changed. No database migration or
  paid Cloudflare plan change was made.
- The Next.js repo pins Node 22.23.2. The current shell lacks the `nvm`
  command, so future Node commands in this task must use the installed
  22.23.2 binary through a command-scoped `PATH`; do not change the machine
  default.
