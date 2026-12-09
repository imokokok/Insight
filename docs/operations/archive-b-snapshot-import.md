# Archive B artifact validation and import gates

## Artifact format

The Archive B artifact `snapshot-archive-project-backup` is a gzip-compressed
JSONL export from `snapshot_archive_exports`, ordered by `archive_id`. Each row
contains `archive_id`, `kind`, `archive_day`, `provider`, `symbol`, `chain_id`,
`row_count`, `checksum`, and `payload`. `payload` is the JSONB text from
`entries`; its checksum is SHA-256 over that exact UTF-8 text, and its parsed
array length must equal `row_count`.

The separate `snapshot-archives-backup` artifact is a PostgreSQL custom-format
dump for the older project. This validator rejects `.dump` files and accepts
only the Archive B `snapshot-archives-<run-id>.jsonl.gz` filename together with
the workflow's single-record `SHA256SUMS` file.

## Local dry run

Run from the repository root:

```sh
node --import tsx scripts/import-archive-b-snapshot-backup.mts \
  --archive /path/to/snapshot-archives-<run-id>.jsonl.gz \
  --manifest /path/to/SHA256SUMS
```

The command verifies the manifest record and compressed file SHA-256, streams
gzip and JSONL input, validates each strict row schema, checks strictly
increasing unique IDs, verifies payload checksums and array row counts, then
prints a metadata-only plan. It never prints or stores payloads. A failed check
returns a non-zero exit code without a partial plan. The manifest provides
integrity checking; it is not a signature or independent proof of artifact
origin.

All limits below are operational fail-closed policies, not measured capacity
claims:

| Guard               |                           Limit | Meaning                                                                                    |
| ------------------- | ------------------------------: | ------------------------------------------------------------------------------------------ |
| Compressed artifact |                          64 MiB | Checked before and during reading.                                                         |
| Decompressed JSONL  |                           2 GiB | Counted while streaming.                                                                   |
| Rows                |                         250,000 | Hard per-run row limit.                                                                    |
| Payload             | 8,000,000 JS code units per row | Matches the exporter schema.                                                               |
| JSONL line          |                64,004,096 bytes | Conservative estimated 8x payload escape expansion plus 4,096 bytes of metadata allowance. |
| Manifest            |                     4,096 bytes | Exactly one newline-terminated SHA256SUMS record.                                          |
| Batch plan          |         100 rows, concurrency 1 | Batches are descriptive only; there is no writer.                                          |
| Stream pass         |                      15 minutes | Separate timeout for hashing and validation passes.                                        |

For context only, the W0 GitHub artifact metadata supplied on 2026-12-09 listed
run `46913227973` at 19,616,261 compressed bytes. The artifact itself was not
downloaded or read for this change. The 64 MiB guard is a policy limit, not a
projection of future archive growth; a larger artifact must be reviewed before
the limit is changed.

Each planned row uses the stable key `archive-b:<archive_id>`. Re-running the
validator over identical local files produces the same batch windows and keys;
it does not write or checkpoint anything. An error exits without partial
state; reruns start from the beginning. A future staging writer must store a
batch's rows and its last committed `archive_id` in the same Staging transaction.
If transaction outcome is uncertain, retry that batch serially with the same
idempotency keys. This bounds recovery to at most one 100-row batch and avoids
skipping a committed cursor or duplicating rows.

## Import release gates

This change has no database or R2 client, target URL, credentials, or write
path. The CLI always reports `dry-run` and `databaseWrites: disabled`. The
authorization helper for a future writer requires both an explicit `staging`
target and a manual enable flag; `production` cannot pass that gate. Passing
the gate alone does not enable a writer.

Do not add or run a writer until the P3 migration/backfill gate and W4/W5
Staging gates are complete and separately reviewed. Production import remains
off by default and is outside this implementation. No schedule or workflow was
added.

## Synthetic tests

The test creates tiny synthetic JSONL rows at runtime under the OS temporary
directory. It covers invalid manifests, changed file hashes, corrupt gzip,
payload checksum failures, duplicate and out-of-order IDs, strict schema and
row-count failures, exact/over-limit boundaries, rerun determinism, and the
Staging authorization gate. No real artifact data is used in fixtures or logs.
