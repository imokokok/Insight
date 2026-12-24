# D1 ops-plane cutover (2026-12-23)

The last three runtime subsystems still on the legacy Turso/Supabase ops plane
now read and write the insight-timeseries D1 database
(`393f8622-5292-4709-98f8-300e19502fb2`). With this cutover the Worker runtime
has no Turso imports or Turso environment bindings.

## What changed

### API-key hourly usage (D1)

- New forward-only migration `0174_api_key_usage.sql`:
  `api_key_usage_hourly`, `api_key_usage_capacity_drops`, and the one-row
  `api_key_usage_retention_state` lease table.
- `src/lib/d1/apiKeyUsageRepository.ts` replaces the deleted Turso repository:
  the Durable Object flushes closed hours through one atomic D1 batch (at most
  25 hourly + 25 drop rows), then deletes only the exact local outbox rows that
  were read (a newer local version is kept for the next alarm).
- The 90-day retention cleanup runs from the same DO alarm under a D1 lease, so
  exactly one shard runs a bounded batch (100 rows per table per minute while a
  backlog exists; one batch per day when idle). Deleted counts are logged as
  cleanup evidence.
- `/api/user/api-keys/[id]/usage` and `/ops/usage` read D1. The Turso API-usage
  repository, client, schema, tests, and staging migration hook were removed.

### Provider reputation (D1-only)

- `reputationService` no longer reads or writes Supabase or Turso. Removed
  `reputationHistoryPersistence.ts`, the Turso reputation repository and its
  service branch, the `REPUTATION_STORAGE` mode flag, and the placeholder
  `seedInitialReputations` writes (75-score placeholder rows are not written
  into the forward-only D1 scores). Empty D1 means the directory returns an
  empty list until the next reputation cron slot calculates real scores.
- Runtime reads use the Worker D1 binding; the cron uses the existing Node D1
  HTTP adapter. Trend windows are clamped to the D1 30-day maximum and the
  service still validates the window is a positive integer.
- `reputation-cron.yml` no longer needs a storage-mode variable.

### Coverage SLO (D1-only)

- Coverage collection, summaries, history, retention (90 days), and incident
  transitions read/write D1 via `src/lib/d1/coverageSloRepository.ts`.
- Migration `0175_coverage_slo_d1_rollout.sql` activates the 1800-second
  ledger for the active `strict-300s.v5` policy
  (`0x633ca10530e5e042cdb31518afc4e02891adcc22e072011f52891a708cafe54f`);
  `0176_coverage_slo_d1_start_slot.sql` moves its start slot from the
  provisional `1798027200` (2026-12-23T12:00:00Z) to `1798023600`
  (2026-12-23T11:00:00Z) so the 11:30Z slot after deploy is accepted.
  Enrollment timestamps still bound expected counts, so pre-enrollment slots
  are not counted as missing.
- All five coverage targets are enrolled, including `HYPE` on chain `999`.
  The D1 summary/history read guards now allow five targets.
- The GitHub coverage runner resolves D1 via `CLOUDFLARE_ACCOUNT_ID` /
  `CLOUDFLARE_API_TOKEN`; it installs the D1 coverage binding and a read-only
  D1 feed-registry binding so `assessCoverage` reads the same D1 registry and
  reputation scores. Supabase/Turso coverage branches and env flags were
  removed from the collector and workflow.
- The Worker installs the coverage D1 binding resolver at
  `src/worker.ts`; `/api/cron/coverage-slo`, `/api/v1/coverage/slo`, and
  `/ops/coverage` use it.

### Retired runtime wiring

- `src/lib/runtime/insightEnvironment.ts`, `deploy-production.yml`, and
  `scripts/write-cloudflare-worker-secrets.mts` no longer carry `TURSO_*`
  build variables or Worker secrets. The legacy Turso price/feed/ops clients
  are still present only for offline archive maintenance; the one-time hourly
  backfill was cancelled and its workflow/script were removed in PR #1218. No
  Worker or Next.js route imports them.
- `AGENTS.md` records the D1-only operational-store policy.

## Applying and verifying

1. Merge the change to `main`.
2. Dispatch `d1-feed-registry-migration.yml` from `main` with the merged
   `expected_sha`. It applies pending migrations `0174`, `0175` and `0176` and
   verifies the schema readback (including the new API usage, reputation, and
   coverage tables).
3. Let `deploy-production.yml` deploy the merged SHA, then verify:
   - `/api/health/release` reports the merged SHA.
   - `/api/v1/reputation` returns rows calculated from D1.
   - `/api/v1/coverage/slo?hours=24` returns five targets (no
     `COVERAGE_D1_ROLLOUT_UNAVAILABLE`).
   - The next `coverage-slo.yml` and `reputation-cron.yml` runs succeed from
     `main`, and `/ops/usage` reads the D1 usage tables.
4. Historical hourly backfill is cancelled; its workflow and script no longer
   exist. Do not run or recreate them. See
   `docs/operations/d1-hourly-history-cutover.md`.

## Production execution record (2026-12-23)

- **Merge and deploy:** PR #1204 merged by rebase as `52e2cdbe`; production
  deploy run `51321312367` succeeded and
  `https://oracleinsight.xyz/api/health/release` returned
  `{"releaseSha":"52e2cdbebb4113cde318dcb41f171914210f8a32"}`.
- **D1 migrations:** `d1-feed-registry-migration.yml` run `51321377753`
  succeeded and verified the schema readback with the new API usage,
  reputation and coverage tables.
- **Reputation production run:** manual `reputation-cron.yml` run
  `51322037484` succeeded on `main`; it calculated and persisted D1 scores.
- **Coverage D1 adapter fix:** PR #1207 added `withSession().batch()` over the
  D1 HTTP query API in `InsightTimeseriesD1Http` so the Node coverage runner
  can read the schema-v2 D1 feed registry. It was squash-merged as `ced863d9`;
  deploy run `51369344619` succeeded and the release endpoint returned
  `{"releaseSha":"ced863d977d6ff6b7b747148b1d70d3459f4bfa2"}`.
- **Coverage production run:** `coverage-slo.yml` had been
  `disabled_manually`; it is active again. After `0176` moved the start slot to
  11:00Z, manual run `51369480703` on `main` (`ced863d9`, slot
  `2026-12-23T15:30:00Z`) succeeded end to end: it read the D1 feed registry
  and reputation scores, evaluated all five targets (including HYPE:999), and
  persisted the D1 samples and summaries. All five targets evaluated as
  `INSUFFICIENT_COVERAGE` (provider freshness / chain-match and independence
  reasons, for example Chainlink/Api3 `SOURCE_TOO_OLD` on ETH and
  Pyth/Redstone `CHAIN_MISMATCH`), so the rolling ledger reports
  `MEASUREMENT_GAP`; this is provider coverage evidence, not a D1 or runner
  failure.
- **Pre-existing verification gap:** `/api/v1/reputation` and
  `/api/v1/coverage/slo` return 401 to unauthenticated probes, so their data
  bodies require an authorized API key or the scheduled workflow evidence.

## Historical backfill status (2026-12-23)

The enabled workflow dry-run `51318147158` (run from `main` at `f6b0d6f8`,
`before_at=2026-12-22T09:25:00Z`) failed before reading any row:

```
[backfill] failed: BLOCKED: Operation was blocked: SQL read operations are forbidden
(reads are blocked, do you need to upgrade your plan?)
```

The frozen Turso ops database is read-blocked on its current plan, so the
one-time backfill cannot run without an owner change to that database's read
capability (or a previously exported copy). No Turso rows were read and no
D1 rows were written by that run. Historical hourly analysis remains limited
to the post-2026-12-22 D1 pipeline window until the owner resolves this.

## Change record — 2026-12-23 historical backfill cancelled

The owner decided historical data is not needed: the one-time hourly-history
backfill is cancelled and pre-2026-12-22 historical rows are intentionally
abandoned. Repository variable `HOURLY_SNAPSHOTS_BACKFILL_ENABLED` was deleted
on 2026-12-23, leaving the backfill workflow inert. This supersedes the
pending owner decision described above; no Turso ops credentials are required
for any pending work. Analysis history intentionally starts from D1 data
produced on or after 2026-12-22. Offline `src/lib/turso` scripts remain only
for archive maintenance, not runtime or backfill.

## Change record — 2026-12-24 post-cutover cleanup

- **Historical backfill workflow/script removed:** PR #1218 (`e4354e2c`)
  deleted `backfill-hourly-snapshots-d1.yml`,
  `scripts/backfill-hourly-snapshots-d1.mts`, its `tsconfig.scripts.json`
  entry, and marked `src/lib/turso/ops/client.ts` as a retained archive entry
  in `knip.json`.
- **Legacy Supabase cron-control ledger retired:** PR #1218 removed
  `scripts/cron-control.mjs`, its timeout test, and guard/start/finish steps
  from `coverage-slo.yml`, `reputation-cron.yml`, and `billing-cron.yml`.
  Coverage and reputation run directly through native GitHub schedules and
  direct D1 runners; billing keeps Supabase only for its billing data path.
  `SUPABASE_*`, `CRON_WORKFLOW`, `CRON_DISPATCH_ID`, and the legacy
  `dispatch_id` inputs were removed from the coverage/reputation workflows.
- **Retired scheduler experiment removed:** PR #1218 deleted the never-deployed
  `workers/collect-scheduler`, `workers/insight-scheduler`, and
  `src/lib/cloudflareScheduler/__tests__/scheduler.test.ts`.
- **Earlier cleanup in the same series:** PR #1214 (`e9cf6103`) reduced
  non-Telegram scheduled load (manip-cost/market-reference to hourly,
  reputation to 6-hourly, settlement evidence to hourly, provenance audit to
  daily) and switched coverage/settlement to cron bundles; PR #1216
  (`c4c6d012`) bundled the hourly feed-registry publisher, removed dead legacy
  Turso modules, and removed the retired `/api/cron/sync-feeds` route.
- **Production verification:** deploy run `51393024873` succeeded for
  `e4354e2c`; `/api/health/release` returned
  `{"releaseSha":"e4354e2cd84e0ad6590f84e39cc08ebb977f2ee5"}`. Manual
  `reputation-cron.yml` run `51393101710` succeeded (`56/65` providers) without
  the legacy ledger. Hourly publisher bundle run `51388484650` succeeded after
  PR #1216.
