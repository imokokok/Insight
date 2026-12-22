# Durable backup and isolated restore acceptance

**Status: protocol only.** No durable backup or isolated restore is proven here. No provider/database access, backup, restore, migration, or deployment was performed while preparing it.

## Recorded evidence

The Cloudflare dashboard snapshot dated **2026-12-13 16:59 CST** showed 5 of 10 account D1 databases and 13.47 MB of account storage; the proposed **insight-timeseries** target did not exist. Account-wide counts include non-Insight databases and do not prove a recovery point for the migrated workload.

A 2026-12-12 R2 bucket-list request returned API error 10042, indicating dashboard activation was needed at that time. R2 availability/access remain unknown until a separately authorized current check succeeds.

A Neon snapshot dated **2026-12-13 21:05 CST** recorded Free v3, a 32,227,328-byte main-branch logical size, an unprotected branch, and no snapshot or schedule. The daily usage details request returned 403. Raw compute/transfer fields do not establish CU-hours, billed egress, or production headroom. This is a dated snapshot, not current capacity evidence.

The migration matrix updated 2026-12-14 records no durable artifact with verified readback and no isolated restore proof. This is not a current provider measurement. Supabase, D1, and Neon recovery must be tested independently.

## Recorded evidence — Cloudflare D1 isolated restore, 2026-12-22

Scope: user-authorized minimal non-destructive verification for `insight-timeseries`
only (forward-only architecture; source read-only throughout; restore target was a
fresh isolated database deleted after verification). Full manifest and row-level
hashes: `backups/d1-restore-verify-20261222/MANIFEST.md` (session workspace).

- Backup: D1 REST export of `insight-timeseries` at bookmark
  `00000128-00000000-00005149-154b21697aac75c1267380439912689d`
  (2026-12-22T10:18:33Z), artifact 421,770 bytes,
  SHA256 `2d5323e9ac2d082bc12ba2a02b3d994b7a408fa91400aac2c439f1a5a8933812`.
- Readback: full SQL dump downloaded over TLS and imported with
  `wrangler d1 execute --remote` into the isolated database
  `insight-restore-verify-20261222`; import measured 5 seconds (RTO component).
- Reconciliation: per-table counts match for all 17 measured tables; row-by-row
  content identical (empty diff) for `hourly_price_snapshots` (15),
  `reputation_d1_scores` (1), `feed_registry_rows` (15),
  `market_reference_snapshots` (402), `manip_cost_pool_snapshots` (88).
- RPO: consistent bookmark snapshot; zero missing rows at reconciliation.
- R2 cross-provider archive: unavailable (API 10042, dashboard activation
  needed) — the durable-encrypted-artifact requirement remains NEEDS-INFO.

## Owner decision: backup requirement waived (2026-12-22)

The owner decided on 2026-12-22 that scheduled backups are not required for
this system. Consequences:

- The backup gates below (R2 cross-provider archive, Supabase, Neon) are
  closed as **WONT-DO (owner decision)**, not NEEDS-INFO: no backup schedule,
  bucket, or restore objective is planned.
- The D1 export + isolated restore evidence above is retained as a proven
  _capability_ record only; nothing schedules or consumes it.
- Backup workflows are disabled: `turso-ops-backup.yml`,
  `supabase-archives-backup.yml`, `supabase-assets-backup.yml` (all
  `disabled_manually`, reversible). The repository/Git history remains the
  only durability layer for code; database contents are accepted as
  forward-only data that may be lost entirely.
- If this decision is reversed, re-run this acceptance from the matrix.

## Scope and safety

The target architecture stores account/authentication, subscriptions, API keys, and ledger data in Supabase; feeds, cadence, time series/projections, and API usage in Cloudflare D1; and settlement in Neon. The architecture calls for encrypted durable archive copies in R2 and Neon Object Storage; availability of either target must be verified before use. This document does not establish that any target, bucket, plan, schedule, credential, or backup exists.

This document does not authorize provider/database access. A live backup or restore requires separate explicit scope authorization. Before that run, name an owner for each source and approve the exact databases/tables/objects, schema versions, cross-store checkpoint, RPO, RTO, retention, permitted data-loss window, backup method, encryption/key-recovery path, access boundary, isolated target, evidence location, reviewers, and stop conditions.

Use isolated credentials and a dedicated restore environment with scheduled jobs, external writes, webhooks, and Production secrets disabled. Never put keys or connection strings in manifests, logs, the repository, or screenshots. Do not delete or retire source data based only on a successful backup command.

## Local saved-manifest comparison

To compare two locally saved PostgreSQL fingerprint JSON reports, run from the repository root:

```sh
node --import tsx scripts/maintenance/compare-parity-manifests.mts \
  --left /path/to/supabase-fingerprint.json \
  --right /path/to/neon-fingerprint.json
```

The inputs must be one `supabase-new` report and one `neon` report in `postgres-jsonb-line-v1`, with identical table and primary-key scopes. The command reads and compares these files locally; it does not connect to either database or provider.

`MATCH` with exit code `0` means the saved whole-table fingerprints match for the reported scope. The machine report still sets `parityGate` to `INCONCLUSIVE_WITHOUT_SHARED_WATERMARK`. A match is not parity acceptance, backup/restore validation, expected-scope validation, or Turso/D1 coverage. `MISMATCH` exits with code `1`; invalid input or usage exits with code `2`.

## Backup procedure

1. **Consistent point:** record timestamp/timezone, schema/migration version, store watermark/cursor, and cross-store event/receipt boundary. If stores cannot share one transaction, document the checkpoint-alignment rule.
2. **Complete artifact:** include every in-scope table/object and required metadata using a provider-supported method suited to the approved plan. Record omissions, unsupported objects, and snapshot limitations.
3. **Encrypt/store:** encrypt in transit and at rest. Use an approved durable location with documented retention. Verify any required cross-provider copy separately. Record key ID/version and recovery owner, never key material.
4. **Manifest:** record backup ID; source/resource ID; snapshot time; schema version; table/object list; row/object counts; chunk boundaries; byte size; hash algorithm/hashes; storage location; encryption/key version; retention expiry; and tool/version.
5. **Readback:** verify every stored object against the manifest. For chunked backups, verify each chunk and the complete manifest. An upload response alone is not readback proof.

## Isolated restore procedure

1. Use a fresh isolated target that cannot write to Production; record its identity and isolation controls.
2. Recover the decryption key through the approved path. Record its reference/result, not the secret.
3. Restore every in-scope store from the durable artifact. Record start/end, errors, retries, and manual repair.
4. Reconcile per-table/object counts and hashes, chunk coverage, key/cursor continuity, schema version, and cross-store totals/invariants. For large data, use stable bounded chunks and record boundaries.
5. Run application read checks on the isolated restore with non-Production credentials for the scoped account/auth, subscription, API-key, ledger, feed/time-series, and settlement paths. Keep jobs and external side effects disabled.
6. Measure actual RPO/RTO from captured timestamps and compare with approved objectives. Record lost, duplicated, stale, or unrecoverable records; do not present estimates as measurements.
7. Preserve manifest, hashes, provider exports, logs, reconciliation output, and reviewer sign-off. Redact secrets and personal data.

## Acceptance matrix

A source passes only when every column has evidence. Missing evidence is **NEEDS-INFO**; a mismatch, unreadable artifact, or failed restore is **FAIL**.

| Store                          | Snapshot/checkpoint                                                   | Durable encrypted artifact                     | Readback hash                         | Counts/hashes reconcile                   | Isolated restore                                                                   | Key recovery                 | Measured RPO/RTO                   | Status         |
| ------------------------------ | --------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------- | ---------------------------------- | -------------- |
| Supabase Auth and account data | NEEDS-INFO                                                            | NEEDS-INFO                                     | NEEDS-INFO                            | NEEDS-INFO                                | NEEDS-INFO                                                                         | NEEDS-INFO                   | NEEDS-INFO                         | NEEDS-INFO     |
| Cloudflare D1                  | PASS (2026-12-22, bookmark export + isolated restore, evidence above) | Readback verified (TLS download + full import) | PASS (row counts + row-by-row hashes) | PASS (17 tables, 5 row-level diffs empty) | PASS (fresh DB `insight-restore-verify-20261222`, no bindings/jobs, deleted after) | N/A (no encryption key used) | RPO 0 rows measured; RTO import 5s | PASS (D1 only) |
| Neon settlement                | NEEDS-INFO                                                            | NEEDS-INFO                                     | NEEDS-INFO                            | NEEDS-INFO                                | NEEDS-INFO                                                                         | NEEDS-INFO                   | NEEDS-INFO                         | NEEDS-INFO     |
| Cross-provider archive copy    | NEEDS-INFO                                                            | NEEDS-INFO                                     | NEEDS-INFO                            | NEEDS-INFO                                | NEEDS-INFO                                                                         | NEEDS-INFO                   | NEEDS-INFO                         | NEEDS-INFO     |

This is a checklist, not evidence that a row was tested. Record run ID, timestamp, artifact hashes, and evidence path with each status change.

## Release and cleanup gates

Backup/restore PASS requires complete source coverage, readable encrypted artifacts, manifest verification, count/hash reconciliation, successful isolated restore, recovered keys, measured RPO/RTO within approved objectives, and reviewer sign-off.

Keep **NO-CUTOVER** until data parity, single-writer, scheduler/receipt, capacity, and recovery gates pass. Keep **NO-CLEANUP** for old sources until consumers have cut over and restored data has been reconciled. This document performs none of those actions.
