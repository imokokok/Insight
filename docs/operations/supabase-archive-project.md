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
Source/target table counts are not a cutover signal by themselves: also verify
the checksum manifest and the production release SHA before considering the
migration complete.

## Required secrets and release

- GitHub repository secret `SUPABASE_ARCHIVE_SERVICE_ROLE_KEY` is used by the
  transfer and archive backup workflows.
- GitHub `Production` environment secret with the same name is passed through
  the reviewed Cloudflare Worker secret allowlist. It is never a `NEXT_PUBLIC_*`
  value.
- The production release remains gated by `.github/workflows/deploy-production.yml`.
  After deployment, verify `/api/health/release`, the daily-report history
  path, and the archive transfer run before cleaning source archive copies.

## Retention and physical space

The source and target projects both use a 90-day archive policy, as explicitly
confirmed on 2026-11-29. The transfer job counts target rows older than its UTC
90-day cutoff, deletes in batches, checks every returned `archive_id`, and
requires the total deleted count to match the pre-delete predicate count. The
2026-11-29 source relation size was 132 MB by
`pg_total_relation_size('public.snapshot_archives')`; deleting rows stops
logical accumulation and lets PostgreSQL reuse pages, but does not promise an
immediate filesystem-size decrease.
