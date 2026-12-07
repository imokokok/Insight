# Database maintenance, backups, and watchdog

## Current gate

P4 is prepared in report-only mode. The new workflows publish daily readiness reports and the watchdog reads a bounded Turso slot window plus read-only usage snapshots when they are supplied. They do not run retention deletes, create database dumps, write R2 objects, restore a database, restart a provider, or change provider configuration.

W4 requires at least seven consecutive days of reports before any backup or cleanup is enabled. The first report (`47684995939`) ran on 2026-12-07 at 02:23:47 Asia/Shanghai, and a second manual report (`47754352705`) ran at 13:10:47 the same day. Two runs on one date do not establish daily coverage. Both reports ran before the readiness job referenced the `Production` environment, so their missing-secret lists are not an authoritative configuration inventory and do not qualify for configuration-availability review. The readiness workflow now references `Production` with `deployment: false` and passes only boolean presence flags to the report process; it never exports database, Turso, R2, or encryption secret values. The post-fix report (`47776985070`) completed at 2026-12-07 16:04:59 Asia/Shanghai and remains **BLOCKED**. It identified missing `SUPABASE_NEW_DATABASE_URL`, `NEON_DATABASE_URL`, `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `BACKUP_ENCRYPTION_KEY_B64`; the two Turso operations credentials were present. The job only produced a report artifact: it made no database or R2 requests and scanned no rows. This report does not qualify for the seven-day acceptance window because required backup configuration and complete fresh metrics remain unavailable. Recalculate the earliest W4 review from the first qualifying post-change daily report. Source/restore counts and artifact SHA/object presence remain unknown; no R2 objects or isolated restore evidence exist, so W4 is not passed. The report predates PR #945, which merged at 2026-12-07 16:58:16 Asia/Shanghai as `2ad6469758dededbc8c7491e288aa9f536234cad` and maps the configured `NEON_SETTLEMENT_DATABASE_URL` and `CLOUDFLARE_ACCOUNT_ID` aliases to readiness flags. Production workflow run `47785301254` completed successfully at 16:58:37; impact classification passed and the deploy job was skipped, so no runtime deployment occurred. The report’s missing `NEON_DATABASE_URL` and `R2_ACCOUNT_ID` entries are therefore stale false negatives; no refreshed report has been run. `SUPABASE_NEW_DATABASE_URL`, `R2_BUCKET`, R2 access keys, and the encryption key remain absent.

The old backup and cleanup workflows remain present and unchanged. Do not remove them until W4's report-only review and a separately verified replacement backup are complete. Keep `d1-price-records-retention.yml` until the P2 observation window has passed.

The `Database Watchdog` workflow is active, but the latest GitHub Actions run listing returned no watchdog runs. The repository-variable inventory contains the six Turso rows-read/rows-written snapshot fields; `SNAPSHOT_SLOT_INTERVAL_MS` and the Supabase, Neon, Cloudflare Workers, Durable Objects, and R2 snapshot fields are absent. A name-only Production environment audit at 2026-12-07 16:55 Asia/Shanghai found configured variables, including `CLOUDFLARE_ACCOUNT_ID`; the environment is not empty. The Production secrets also include `NEON_SETTLEMENT_DATABASE_URL`, `TURSO_OPS_DATABASE_URL`, and `TURSO_OPS_AUTH_TOKEN`. These configuration names do not provide the missing slot interval or provider usage snapshots, and do not make the W4 metric set complete. Slot continuity and the non-Turso usage metrics therefore remain unknown; do not count these inputs as a complete W4 metric set.

### P2 retired D1 observer

The Production GitHub environment must provide the `D1_OBSERVATION_API_TOKEN` secret separately from the deployment token. Create a Cloudflare API token with only the account-level `D1 Read` permission for the account containing the retired database; do not grant D1 write permissions. Keep the non-secret account identifier in the existing `CLOUDFLARE_ACCOUNT_ID` environment variable. See [Cloudflare D1 query API permissions](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/query/) and [API token permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/).

PR #940 merged to `main` at 2026-12-07 15:45:15 Asia/Shanghai. Its last observed D1 run (`47700643318`, 04:55:36 the same day) failed with HTTP 403 / Cloudflare error 7403 and returned no row result. The Production secret-name check at 15:28 showed that `D1_OBSERVATION_API_TOKEN` was not configured. No later successful probe has been verified. A Production secret-name recheck at 2026-12-07 16:55 Asia/Shanghai still did not list `D1_OBSERVATION_API_TOKEN`; the 403 / error 7403 remains the latest result.

The scheduled observation executes one read-only `SELECT 1 ... LIMIT 1` presence probe against `price_records`, returning at most one result row and recording Cloudflare's `meta.rows_read`. It does not compute an exact table count or mutate data. The row limit bounds returned results, while `rows_read` remains the measured query metadata; do not treat it as billed bytes or a provider usage total. HTTP failures log only the status code, not the API response body. If the dedicated secret is absent or lacks D1 Read access, the workflow fails closed and the observation window remains unverified.

## Planned backup inventory

The exact production project IDs and relation list must be frozen with the P3 cutover manifest before a backup can run. Never point these jobs at the retired Supabase project or its user data.

| Source               | Planned objects                                                                                                                                                                                           | Cadence | R2 key layout                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------: | ------------------------------------------------------------------ |
| New Supabase project | All live `public` business tables; `auth.users`, `auth.identities`, `auth.sessions`, `auth.refresh_tokens`, `auth.mfa_amr_claims`, `auth.flow_state`, and `auth.one_time_tokens`; required schema objects |   Daily | `insight-maintenance/supabase-new/<UTC-date>/database.dump.enc`    |
| Neon                 | Live public settlement-evidence tables from the P3 manifest; required schema objects                                                                                                                      |   Daily | `insight-maintenance/neon/<UTC-date>/database.dump.enc`            |
| Turso `insight`      | All tables and schema objects emitted by `scripts/turso/dump-ops.ts`                                                                                                                                      |  Weekly | `insight-maintenance/turso-insight/<UTC-date>/database.sql.gz.enc` |

Supabase `public.*` and Neon settlement table names are deliberately catalog-driven until the production manifest is frozen. The maintenance report records these as unresolved inventory items instead of claiming a known table count. Cap catalog enumeration at 200 relations per schema; fail on overflow. Obtain row counts and primary-key-ordered content fingerprints while streaming the dump; avoid unbounded `COUNT(*)` scans.

PostgreSQL database dumps contain Storage metadata, not the bytes held by Supabase Storage. If Storage file contents are introduced, add and review a separate object backup before claiming full recoverability. The current plan does not include the retired Supabase Archive project.

## Encryption and restore acceptance

`backup-encrypt.mts` streams files through AES-256-GCM. Its format is `INSR2B01` (8-byte version marker), a random 12-byte IV, ciphertext, then the 16-byte authentication tag. The key is exactly 32 bytes, encoded as canonical base64 in `BACKUP_ENCRYPTION_KEY_B64`. The tools never print the key. Output files are created with mode `0600`, published without overwriting an existing output, and decrypted plaintext is not published unless GCM authentication passes.

Store the encryption key in an approved secret manager and record only its key version in backup metadata. R2 credentials must be scoped to the one backup bucket and the minimum required object permissions. Keep key escrow and rotation independent from the repository. Do not include secrets, connection strings, decrypted dumps, or customer data in workflow logs or report artifacts.

Before a backup can pass acceptance, a separately approved run must:

1. Export the exact source scopes and record source project IDs, per-table source counts, primary-key boundaries, and content fingerprints.
2. Encrypt each dump, write it to the R2 key listed above, and record object key, byte size, SHA-256, format version, key version, and source snapshot time.
3. List and download the object from R2, verify SHA-256 before decryption, decrypt and validate the database archive.
4. Restore into an isolated non-production project, then compare every table count and primary-key-ordered fingerprint with the source. Never restore over production as a drill.
5. Verify application-level Auth configuration and test sign-in using a test identity created for the isolated restore only. The legacy Auth-user migration/password test remains waived per the user's decision; new production Auth data still belongs in future backups.

Merged code implements AES-256-GCM primitives, a report-only plan, a fail-closed PostgreSQL backup-manifest validator, and an ordered JSON row-stream fingerprint helper. It still does not implement PostgreSQL export, R2 upload/download, a live table fingerprint collector, or isolated restore. Those remain gated on the P3 production manifest, provider credentials, and the seven-day W4 report review.

## Read-only watchdog inputs

The watchdog queries only `snapshot_slots.slot_ms`, the Turso integer primary key. The predicate is a primary-key range, the default window is 48 hours (configurable up to 72), the query timeout is 10 seconds, and the result limit is at most 1,000 slots. `SNAPSHOT_SLOT_INTERVAL_MS` is required so the script does not assume a cadence before P1 settles it.

Provider usage values are manually supplied as read-only snapshots with an `*_OBSERVED_AT` timestamp and an explicit positive quota denominator. Snapshots older than 26 hours or more than five minutes in the future, or snapshots with a missing/invalid value, timestamp, or quota, are reported as unknown. The watchdog calls no provider usage APIs and does not require provider API tokens or account identifiers. The report job only needs `TURSO_OPS_DATABASE_URL` and `TURSO_OPS_AUTH_TOKEN` for the bounded slot query; the separate issue job uses GitHub's `github.token`.

| Provider metric                     | Snapshot inputs                                                                           | Notes                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Turso rows read/written             | `TURSO_ROWS_READ`, `TURSO_ROWS_WRITTEN`, limits, and timestamps                           | Manually supplied from `turso db inspect`; not fetched by this workflow.                                 |
| Supabase database egress            | `SUPABASE_EGRESS_BYTES`, limit, and timestamp                                             | Supply the organization Usage-page byte reading. Project API request counts are not byte egress.         |
| Neon compute/network transfer       | `NEON_COMPUTE_UNIT_SECONDS`, `NEON_PUBLIC_NETWORK_TRANSFER_BYTES`, limits, and timestamps | Manually supplied from the read-only consumption-history snapshot. Do not infer quota from a plan label. |
| Cloudflare Worker / Durable Objects | Worker requests, DO requests, DO GB-seconds, limits, and timestamps                       | Keep Worker and DO usage separate; Worker request totals are not a DO quota reading.                     |
| R2                                  | Stored bytes and operation count, limits, and timestamps                                  | Supply a read-only R2 usage snapshot; the script does not assume a Free/paid plan.                       |

An open issue is deduplicated by the title `Insight database watchdog`; a later fully healthy report closes it. Because this report requires fresh, measured values for every quota and slot continuity, an unconfigured or stale metric keeps the issue open.

## Retention reference and cleanup gate

The latest checked local SQL reference is `0138_market_reference_retention_90.sql`, which supersedes some `0133_stagger_and_merge_snapshot_schedule.sql` values: snapshot archives 90 days; fine-grained and hourly prices 120 days; market-reference snapshots 90 days; position lifecycles, Oracle Watch checks/windows, and pre-trade checks 180 days; reputation history 7 days; API-key usage 90 days; feed-health snapshots 60 days; manipulation-cost snapshots 365 days; DEX swap events 35 days; coverage-SLO samples 90 days; dispatch and `cron.job_run_details` history 30 days. `execution_receipts` are explicitly permanent evidence with no delete path. These are repository migration references only; current production schema presence and mappings to Turso or Neon remain unverified, including tables retired by later migrations.

Current Turso cleanup code separately uses 14 days for snapshot-ingest leases and 365 days for settlement-window candles. `price_records` has its own TTL. No cleanup or eligible-row inventory ran in this task; the report lists every historical policy target with `liveMapping: unverified` and `pendingDeleteCount: unknown`. Before enabling cleanup, map each live table to an approved policy and review the mapping against the latest applicable migration, not just 0133. Any mismatch or unmeasured count is a blocker. A later preview must use an indexed cutoff predicate, keyset pages of at most 250 rows, 10-second query timeouts, and a maximum of 10,000 keys per table; report `>=10000 (truncated)` at the ceiling, not an exact total. If no suitable index exists, the count remains unknown until a separately reviewed index/query plan is approved.

## Remaining verification

- Complete the seven-day W4 report-only window; review every day's table list, slot continuity, metric freshness, and unknowns. The two current blocked reports are `47684995939` and `47754352705`; they do not satisfy the consecutive daily coverage gate.
- Freeze the P3 production source IDs and exact table manifest; validate the redirect/production cutover gates in the P3 handoff.
- Provide scoped R2 write/read credentials and encryption-key escrow only after W4 approval; confirm the R2 bucket and object retention policy.
- Implement and run the first encrypted backup, R2 list/download/checksum, and isolated restore; record source and target counts/fingerprints.
- Verify each cleanup policy mapping and eligible-row report; only a later approved change may add retention execution.
- Keep old workflows and production data untouched until those gates pass.
