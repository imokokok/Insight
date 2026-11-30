# Oracle ML data sources and storage

## Decision

Use the existing stores according to their current role. The scheduled model
training job reads a bounded eight-week window and merges records by
`(timestamp, provider, symbol, chain_id)`:

| Data                                   | Primary location                                                                               | Training use                                                                                     |
| -------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 15-minute raw price observations       | Turso Price `price_snapshots`                                                                  | Fine-grained future-event labels                                                                 |
| Hourly oracle observations             | Turso Ops `hourly_price_snapshots`                                                             | Training features and outcome labels                                                             |
| Cold hourly and 15-minute observations | Archive Supabase project B, `snapshot_archive_exports`                                         | Rebuild the eight-week window beyond Turso's raw retention                                       |
| Feed health                            | Turso Ops `feed_health_snapshots`; primary Supabase project A during the migration window      | Shared ML feed-health features; hourly collection continues independently of the removed product |
| Licensed market reference              | Turso Ops `market_reference_snapshots`; primary Supabase project A during the migration window | Independent market features and Track-B labels; only `vendor-licensed` rows are eligible         |
| Version-compatible live checks         | Primary Supabase project A, `pre_trade_checks`                                                 | De-duplicated flywheel examples                                                                  |

The exporter is `scripts/export-ml-training-data.mts`. It runs only during the
three-day model-retraining workflow. It verifies Archive B chunk checksums and
row counts, applies the same eight-week UTC cutoff, bounds Turso requests with
pages, and writes four temporary runner-local data files plus a SHA-256 source
watermark. The raw exports are not committed, uploaded as artifacts, or copied
into another long-lived store.

The trainer merges Archive B and Turso observations with any still-readable
hot rows in project A. The live project-A row wins a duplicate key during the
migration. When the primary Supabase read is unavailable, Turso plus Archive B
remain sufficient for the oracle snapshot spine; the model still requires
compatible 15-minute rows and market-reference comparability.

## Empty input and unchanged data

An empty hourly or 15-minute export, a corrupt manifest, or a row count below
the training minimum fails the workflow. It cannot write an inactive model as
a successful job. A source watermark identical to the last processed one
returns the explicit no-new-data result; the incumbent model is retained, and
the inspect, regression gate, and publishing steps are skipped.

GitHub Actions cache stores only the small training-watermark state needed to
detect an unchanged source window. The workflow restores the latest matching
state and saves a new immutable key after the candidate passes through the
existing regression gate, whether the gate promotes it or retains the
incumbent. Failed export/training/gate runs do not advance the cache.

## Freshness and native evidence

The existing live-consensus and API3 freshness rules remain consumer-specific.
This change does not label a successful fetch as failed merely because its
source timestamp is old; ML staleness continues to require both age and price
divergence. Native observation metadata adds only two values that can be
recovered without additional requests: the adapter's existing `failureMode`
and the SHA-256 version of the exact active feed-registry snapshot. The
metadata remains bounded by the current schema and is written through the
existing snapshot persistence path.

## Archive transfer cadence

Archive A-to-B transfer now runs once daily at 21:37 UTC (05:37 Asia/Shanghai),
after the existing 21:17 UTC archive-maintenance slot. It continues to verify
the target checksum and row count before deleting source copies. Manual
dispatch remains available for recovery. Archive B backups and the 90-day
archive retention are unchanged.

## Deliberately not added

- No lineage event writer: there is no production reader, so it would create
  rows without a consumer.
- No second incident-label pipeline: the existing `oracle-incident-corpus`
  and safety-outcome backfill remain the label authority.
- No exchange tick firehose, stablecoin reserve feed, or duplicate health
  indicators: these add collection/storage cost without a current feature or
  decision consumer.
- No new Supabase tables, migrations, Cloudflare Worker, or scheduled
  high-frequency archive copy.

## Required Actions secrets

The existing ML workflow must have:

- `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` for project A's live rows and
  flywheel checks;
- `SUPABASE_ARCHIVE_SERVICE_ROLE_KEY` for project B's read-only training
  export;
- `TURSO_PRICE_AUTH_TOKEN` for the shared Turso Price/Ops database.

The project B URL and Turso database URL are the same endpoints already used
by the archive-transfer and collection workflows. No new paid service or
credential is introduced.
