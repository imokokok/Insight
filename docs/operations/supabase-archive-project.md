# Supabase snapshot archive project

Insight keeps hot relational data and application auth in `Insight`
(`naevwrexybqodxinkrug`) and stores cold `snapshot_archives` rows in
`Insight Archive` (`oikujlppvmbpaucxgelv`). Both projects are in the same
organization and `ap-south-1` region.

## Data path

- `archive_snapshot_day` remains in the source project. It atomically packs
  snapshots and deletes the matching hot rows only after its database-side
  count and checksum checks pass.
- `supabase-archive-transfer.yml` runs every 15 minutes. It reads the exact
  JSONB text through `snapshot_archive_exports`, checks the SHA-256 and row
  count, upserts by `(kind, archive_day, provider, symbol, chain_id)`, then
  deletes only the corresponding source `archive_id` values after the target
  write succeeds. A failed delete is safe to retry because the upsert is
  idempotent.
- Server-side history reads use `SUPABASE_ARCHIVE_URL` and
  `SUPABASE_ARCHIVE_SERVICE_ROLE_KEY`. The old project remains the source for
  hot rows; its newest archive day is queried as a fallback until transfer
  catches up.
- The normal monthly backup workflow retains the source dump and also exports
  the archive project as checksum-verified gzip JSONL. A manual target backup is
  available through `workflow_dispatch`.

## Verified seed

On 2026-11-29, read-only manifests on both projects matched:

| Kind   | Archive chunks | Snapshots | Archive days             |
| ------ | -------------: | --------: | ------------------------ |
| hourly |          9,729 |   181,094 | 2026-10-09 to 2026-11-09 |
| price  |          6,700 |   450,041 | 2026-10-09 to 2026-10-31 |
| Total  |         16,429 |   631,135 | 2026-10-09 to 2026-11-09 |

The matched manifest SHA-256 was
`5b6710aace9f5a1826c26d7ae37e1151c1c3a2bcb3909886921b93fcbe5afaf0`.

## Verified migration completion

The production migration is complete. PR #789 deployed the archive read path,
transfer workflow, and backup path; PR #791 fixed the target insert to omit the
generated `row_count` column. Both production releases passed their release
gates.

GitHub Actions transfer run `46236761394` moved all 16,429 source rows in 165
batches. Final SQL verification found 0 source archive chunks and 16,429 target
chunks containing 631,135 snapshots. Target counts by kind and date range match
the verified seed table above. `row_count` and checksum mismatches were both 0.
The 90-day cleanup checked rows older than the UTC cutoff `2026-08-31` and
deleted 0 of 0 expired rows. Source archive fallback is no longer needed after
the verified transfer; the recurring 15-minute transfer remains enabled for
new archives, and target expiration cleanup follows the same 90-day policy.

## Required secrets and release

- GitHub repository secret `SUPABASE_ARCHIVE_SERVICE_ROLE_KEY` is used by the
  transfer and archive backup workflows.
- GitHub `Production` environment secret with the same name is passed through
  the reviewed Cloudflare Worker secret allowlist. It is never a `NEXT_PUBLIC_*`
  value.
- The production release remains gated by `.github/workflows/deploy-production.yml`.
  The `/api/health/release`, daily-report history path, and archive transfer
  run were verified during the completed migration.

## Retention and physical space

The source and target projects both use a 90-day archive policy, as explicitly
confirmed on 2026-11-29. The transfer job counts target rows older than its UTC
90-day cutoff, deletes in batches, checks every returned `archive_id`, and
requires the total deleted count to match the pre-delete predicate count.
Before migration, the source relation measured 132 MB. After transfer, the
2026-11-29 `pg_total_relation_size('public.snapshot_archives')` reading was
8,224,768 bytes. This is a table-relation measurement; it does not establish
that the entire source project released an equivalent amount of disk space.
