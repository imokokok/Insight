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

## Historical backfill (cancelled)

The owner cancelled the one-time pre-cutover Turso backfill on 2026-12-23:
historical data is not needed and pre-2026-12-22 hourly rows are intentionally
not retained. Repository variable `HOURLY_SNAPSHOTS_BACKFILL_ENABLED` was
deleted, and PR #1218 (merged as `e4354e2c`) removed
`.github/workflows/backfill-hourly-snapshots-d1.yml`,
`scripts/backfill-hourly-snapshots-d1.mts`, and its `tsconfig.scripts.json`
entry. Do not recreate or run the backfill.

The earlier dry-run `51318147158` failed closed before reading any row because
the frozen Turso ops database blocks SQL reads on its current plan:

```
[backfill] failed: BLOCKED: Operation was blocked: SQL read operations are forbidden
(reads are blocked, do you need to upgrade your plan?)
```

No Turso rows were read and no D1 rows were written. Offline `src/lib/turso`
scripts remain only for archive maintenance, not runtime or historical
backfill.

## Runtime verification

After deploy, confirm:

- `/api/v1/hourly-snapshots?limit=5` returns rows with a recent `snapshot_hour`.
- `/api/v1/deviation?symbol=ETH` returns a timeline whose last bucket is recent.
- The settings page price-history export downloads hourly snapshots.

Historical hourly analysis intentionally starts with the D1 pipeline data from
2026-12-22 onward; the analysis endpoints show a shorter window, not an error.
