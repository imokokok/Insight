# D1 hourly snapshot history cutover (2026-12-23)

## What changed

The analysis surfaces that used to read the frozen Supabase/Turso snapshot
history now read exclusively from the insight-timeseries D1 archive
(`hourly_price_snapshots`, database `393f8622-5292-4709-98f8-300e19502fb2`):

- `/api/v1/hourly-snapshots` (D1-backed, same response contract)
- `/api/v1/deviation`, `/api/demo/deviation`, `/api/v1/correlation`,
  `/api/v1/latency`, `/api/v1/risk/summary` and their MCP tool equivalents
- Oracle Watch 30h baseline / pre-trade ML temporal features
  (`oracleWatchHistory.ts`, previously the Supabase RPC
  `get_oracle_history_baseline` or the Turso ops projection)
- The user price-history export (`/api/price-records/export`, settings
  DataManagementPanel) now exports the last 24h of D1 hourly snapshots.

Removed with the same cutover:

- `/api/v1/price-snapshots` (15/30-minute fine-grained archive; the raw stream
  only ever had a 30-day Turso retention and stopped accumulating)
- `/api/v1/price-records/export` (duplicated the user export route)
- the `safety-outcome-cron.yml` 2-hourly GitHub Actions job and its
  `safety-outcome` cron bundle (it joined frozen snapshot history every run)
- `src/lib/supabase/snapshotHistory.ts` and `snapshotArchives.ts` (the
  Supabase/Turso dual-source paging layer)

The D1-backed reads require `CLOUDFLARE_ACCOUNT_ID` and a D1-capable
`CLOUDFLARE_API_TOKEN` in the app runtime (or the Worker D1 binding).

## Historical backfill

Pre-cutover hourly history is imported from the frozen Turso ops projection by
the one-time **`backfill-hourly-snapshots-d1.yml`** workflow:

1. Set repository variable `HOURLY_SNAPSHOTS_BACKFILL_ENABLED=true`.
2. Dispatch the workflow from `main` with `expected_sha` = the HEAD SHA,
   `before_at` = the exclusive ISO upper bound (use the D1 pipeline start so
   overlapping rows are never re-imported; the conflict rule keeps existing
   D1 successes), and optionally `dry_run` for a count-only pass.
3. Check the run summary: `read=` counts Turso rows, `written=` counts D1
   upserts. Reruns are idempotent.

The script reads with `TURSO_OPS_DATABASE_URL` / `TURSO_OPS_AUTH_TOKEN` and
writes with `CLOUDFLARE_D1_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` (all present in
the Production environment secrets).

## Runtime verification

After deploy, confirm:

- `/api/v1/hourly-snapshots?limit=5` returns rows with a recent `snapshot_hour`.
- `/api/v1/deviation?symbol=ETH` returns a timeline whose last bucket is recent.
- The settings page price-history export downloads hourly snapshots.

Until the backfill runs, only post-D1-pipeline history is available; the
analysis endpoints will show a shorter window, not an error.
