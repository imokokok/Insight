# New Supabase migration track

This directory contains nine timestamped migration files: five fixed P3
migrations, three later S6/ACL migrations (0160–0162), and the local-only
credit-purchase constraint-validation candidate (0163). The account-domain baseline is
`20261206103658_p3_account_domain_baseline`; the Auth profile-trigger follow-up
is `20261206110852_p3_auth_user_profile_trigger`. A 2026-12-09 read-only
Supabase inventory found the five P3 versions in production-candidate
`gwzrvltwlannxiqriegq`. A read-only Staging ledger check on 2026-12-11
(Asia/Shanghai) found six versions through 0160 in `Insight Staging`
(`xrcgknyremzuaibvmkoz`), which is `ACTIVE_HEALTHY` on PostgreSQL 17.12. Neither
0161 nor 0162 is recorded in either project. A 2026-12-13 read-only ledger
recheck confirms version `20261206103658` / name `p3_account_domain_baseline`
is recorded in Staging. The ledger provides version/name metadata, not the
applied SQL body or hash; this proves ledger identity only and does not establish
source/applied-body identity. No migration was replayed. See
`RESTORE-2026-12-06.md` for the time-bounded project history and migration facts.

These five timestamp versions are a fixed historical migration track and
must remain unchanged. The S6 ledger adds
`20261209192651_0160_s6_attempt_ledger.sql`: Supabase CLI timestamp version
`20261209192651`, repository sequence suffix `0160`, following the merged
`0159` collector migration. The drift checker explicitly approves this exact
new file. The CLI-generated `20261211112732_0161_s6_ledger_snapshot_integrity.sql`
is a separate, local forward repair for the S6 snapshot response contract. It
exposes PostgreSQL's normalized `verification_payload::text` as
`receiptPayloadText` and hashes those exact UTF-8 bytes as `summarySha256`; the
contract uses the JSONB textual representation, not the original incoming JSON
bytes. It does not rewrite 0160 and is not recorded as applied in Staging or
production-candidate.
Its timestamp is explicitly allowlisted for repository checks; it remains
unapplied pending independent review and a release decision. Any further
timestamped migration needs a new reviewed sequence assignment and allowlist
entry; do not rewrite or replay versions already recorded in a project ledger.

The CLI-generated `20261211162149_0162_credit_ledger_wallet_acl_hardening.sql` is an independent, local forward-only ACL repair; it does not rewrite 0160 or depend on 0161. Read-only catalog checks found the same broad `anon`/`authenticated` grants in Staging and the production-candidate project. The candidate revokes `PUBLIC`, `anon`, and `authenticated` table privileges on `credit_ledger` and `credit_wallet`, then grants `SELECT` only to `authenticated`; the existing own-row RLS policies and service-role/RPC privileges remain intact. It has not been applied to either project. The two project IDs, ledger heads, observed ACLs, compatibility scope, and local test evidence are recorded in `RESTORE-2026-12-06.md`.

Before any later apply decision, use read-only catalog checks on the exact target
to confirm effective `public` schema `USAGE`/`CREATE` privileges and the owner,
fixed `search_path`, and effective `EXECUTE` grants of relevant
`SECURITY DEFINER` functions. Migration 0162 changes table ACLs only; it does
not modify schema privileges or function definitions/grants. The local PGlite
test checks the table privilege matrix and a service-role-only `SECURITY
DEFINER` RPC path, but is not evidence of either remote project's current
schema/function catalog state.

### S6 bootstrap evidence boundary

The 0160 migration supports only `schema_absent_verified`; it does not import a
legacy budget. Its bootstrap JSON fields are owner attestations. The database
normalizes the payload and stores a SHA-256 digest bound to the source identity,
cutover ID, plan ID, and generation ID. That digest detects payload changes; it
does not independently prove that the source schema was absent, that no
alternative ledger or payment exists, or that a write fence was effective.

The 2026-12-11 Staging ledger recheck records version 0160 by timestamp/name,
but supplies no SQL hash; source equivalence is unverified. Do not replay 0160.
Before applying the local 0161 repair or invoking the owner-only bootstrap,
obtain external read-only evidence and complete human review for the exact writer database
identity; absence of `s6_attempt_ledger_schema`, `s6_attempt_plans`,
`s6_attempt_reservations`, `s6_attempt_outcomes`,
`s6_attempt_ledger_schema_v2`, `s6_asset_attempt_plans_v2`,
`s6_asset_attempt_reservations_v2`, and `s6_asset_attempt_outcomes_v2`; no
alternate database, branch, ledger, or local journal; no external or ledgerless
attempts/payments; no prior ledger deletion in recovery/version history; no
partial target S6 objects; and a frozen legacy writer with in-flight work
drained. The review must
support every corresponding attestation. If any item is unknown, do not
bootstrap and keep the S6 runner disabled. The migration digest and bootstrap
payload are integrity records, not evidence that these checks occurred.

Do not run the legacy migration directory against the new project. The new
project is built from a reviewed baseline, not by replaying every historical
migration. Supabase migration identity is the version timestamp; the ledger
name is descriptive metadata and does not prove content drift. Check SQL
fingerprints separately when provenance matters. Before applying an approved
migration, compare its files with the target project's migration ledger:

```sh
node --import tsx scripts/check-migration-drift.mts \
  --migrations-dir supabase-new/migrations \
  --ledger /path/to/new-project-ledger.json
```

The old statement that this project remains Staging is superseded by the 2026-12-08 inventory: `gwzrvltwlannxiqriegq` is the active Production project, and `xrcgknyremzuaibvmkoz` is the separate current Staging project. The 2026-12-11 read-only ledger check found the six timestamp versions listed in Staging; it did not inspect their SQL bodies or verify a backfill. The user waived migrated-password verification because there are no real legacy users; the historical account-cleanup entry above is not proof that accounts were deleted from the separate current Staging project.

Historical notes attribute the paired timestamp-trigger migrations
`20261206112820_p3_restore_profile_timestamp_trigger_pause` and
`20261206114941_p3_restore_profile_timestamp_trigger_resume` to a Staging
restore. The 2026-12-11 ledger check confirms both versions are listed in
current Staging as well as the earlier Production inventory. The current
Staging trigger/catalog state was not inspected during that ledger-only check.
See `RESTORE-2026-12-06.md` for the project-target correction and evidence limits.

The Supabase account cutover is separate from the Turso feed/reputation source
cutover. Do not release the normalized Turso feed reader until the legacy feed
snapshot has been explicitly backfilled into a staging database and its row
count and content hash have been verified. The production Supabase cutover
remains blocked on the credential, redirect allowlist, and final source
backup/integrity gates recorded in `RESTORE-2026-12-06.md`.
