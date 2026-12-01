# Settlement storage monitoring and recovery

## Current routing

- Writes use Neon as the primary backend. A Neon configuration or write failure routes that batch to Turso.
- With NEON_SETTLEMENT_READ_ENABLED=true, settlement reads query Neon directly. A Neon read error is not caught here and does not automatically read Turso.
- Successful Neon writes are not mirrored to Turso. Turso can therefore be stale after cutover; changing the read flag is not a complete rollback.
- Do not add a recurring dual-write or database health probe for monitoring. They would add writes or compute activity.

## Writer attribution

The scheduled collect-settlement-evidence job emits one writerMetrics JSON summary per run. It groups batches by logical writer, backend, and fallback reason. The on-demand grade API emits one structured writerMetrics event only when it persists a new evidence pack; cached responses add no event.

- requestedRows counts statements submitted by the application. It is not the database's actual insert/update count and does not account for conflict no-ops.
- fallback=true means a configured Neon connection or write failed and the batch was sent to Turso. neon_unconfigured is intentionally classified as a Turso-only path, not an outage fallback.
- elapsedMs is the sum of batch durations in that group. The summary adds no database rows.
- Use at least seven complete days of deployed logs and compare the same window with Turso plan deltas. Do not infer historical per-writer counts from current row totals.

## Bounded reconciliation utility

Run locally from an approved environment with the Turso and Neon credentials already available as environment variables. The script does not print connection strings or row payloads.

    node --env-file-if-exists=.env.local --import tsx scripts/reconcile-settlement-neon.mts

The default is a dry run. It makes no writes and reports row counts, canonical SHA-256 digests, planned row upserts, and conflict counts. Each store is limited to 250 rows per table by default; --max-rows=N can raise the cap to at most 2,000. Apply mode also stops above 500 total row upserts. A snapshot over 8 MiB aborts. No DDL or deletes are issued.

Apply mode requires an explicit assertion that the settlement writer is paused:

    node --env-file-if-exists=.env.local --import tsx scripts/reconcile-settlement-neon.mts --apply --writers-paused

The tool reads both stores, validates rows and evidence payloads, computes the full plan before writing, rechecks that the snapshots have not changed, performs one bounded transaction per store, and reads both stores again to verify parity. The two database transactions are not atomic together. If one side succeeds and the other fails, leave the writer paused, rerun dry-run, inspect the updated plan, then apply again only after its results are understood. The upserts are idempotent; there are no delete operations.

## Merge rules and stop conditions

- Watch rows use the later updated_at_ms, retain the earliest first_seen_ms, and preserve a non-null declared outcome when the other side is null. Same-time field differences or conflicting non-null outcomes at the same timestamp stop the entire plan.
- Candle rows are immutable by their composite primary key. A same-key value difference stops the entire plan; no candle is overwritten.
- If either evidence pack is signed, any row difference stops the entire plan to protect the signed artifact. For unsigned packs, the later created_at_ms wins; same-time differences stop.
- Any validation failure, row-cap overflow, byte-cap overflow, or conflict means no writes are attempted. Do not bypass the stop with ad-hoc SQL.

## Controlled read cutback

1. During a Neon read outage, keep the Neon read flag enabled. Let the current error path surface the failure; do not serve possibly stale Turso evidence.
2. After Neon recovers, pause the settlement writer and record the production release SHA and variable state.
3. Run the dry-run tool and inspect all three tables. Resolve any conflict before applying.
4. Apply reconciliation only with the explicit writer-pause flag. Verify the final digests and row counts.
5. If switching reads to Turso, only do so after reconciliation has copied Neon-only changes to Turso and the post-apply parity check passes. If keeping Neon reads, the same pass copies Turso fallback writes back to Neon.
6. Confirm the actual release SHA and run the settlement read smoke before resuming the writer.

Until this tool has been exercised against an isolated dataset and the production recovery path has been rehearsed, it does not establish a production rollback guarantee.
