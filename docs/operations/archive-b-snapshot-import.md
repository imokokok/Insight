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

Run from the repository root with no import authorization flags:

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

| Guard               |                           Limit | Meaning                                                                                     |
| ------------------- | ------------------------------: | ------------------------------------------------------------------------------------------- |
| Compressed artifact |                          64 MiB | Checked before and during reading.                                                          |
| Decompressed JSONL  |                           2 GiB | Counted while streaming.                                                                    |
| Rows                |                         250,000 | Hard per-run row limit.                                                                     |
| Payload             | 8,000,000 JS code units per row | Matches the exporter schema.                                                                |
| JSONL line          |                64,004,096 bytes | Conservative estimated 8x payload escape expansion plus 4,096 bytes of metadata allowance.  |
| Manifest            |                     4,096 bytes | Exactly one newline-terminated SHA256SUMS record.                                           |
| Validation batches  |         100 rows, concurrency 1 | Metadata-only validation windows; the Staging sink stores the compressed package in chunks. |
| Staging chunk write |      256 KiB, 4 per transaction | Serial encrypted chunk writes with bounded readback and recovery.                           |
| Stream pass         |                      15 minutes | Separate timeout for hashing and validation passes.                                         |

For context only, the W0 GitHub artifact metadata supplied on 2026-12-09 listed
run `46913227973` at 19,616,261 compressed bytes. The artifact itself was not
downloaded or read for this change. The 64 MiB guard is a policy limit, not a
projection of future archive growth; a larger artifact must be reviewed before
the limit is changed.

The validator enforces strictly increasing `archive_id` order, but does not
write archive rows individually. Validation batch windows are descriptive
only. The Staging writer stores the original compressed package as encrypted
opaque chunks; it does not flatten the archive into destination rows. Before
any database call, the writer copies the complete source into a function-local
snapshot capped at 64 MiB and verifies the exact byte count and SHA-256. A bad
source therefore creates no manifest or chunks. The writer's source snapshot
is capped at 64 MiB; each copied input part is capped at 64 KiB, and each
encrypted write batch contains at most four 256 KiB chunks (1 MiB of plaintext
payload), plus bounded cipher output and client serialization overhead. The
artifact SHA-256 is the package idempotency key, and
`(artifact_sha256, chunk_index)` identifies each chunk. Writes run serially in
batches of at most four chunks. An
interrupted package stays `staging`; rerunning verifies existing chunks before
adding missing ones. Before setting `complete`, the writer reads every stored
chunk back, authenticates AES-GCM, checks each plaintext length and SHA-256,
and verifies the reconstructed package SHA-256 and byte count. Errors fail
closed without returning archive payloads.

## Turso Staging package schema v11

The explicit v11 schema contains `archive_b_artifacts` and
`archive_b_chunks`, with no secondary indexes. The repository encrypts each
256 KiB chunk with AES-256-GCM, a random 12-byte nonce, a 16-byte authentication
tag, and associated data binding the artifact SHA-256, chunk index, and chunk
count. The encryption key stays outside Turso; only a caller-supplied key ID
is stored in the manifest. Runtime schema initialization remains at v10. The
separate migration command requires `--target staging
--enable-staging-migration`, dedicated Staging credentials, and the exact
`insight-staging-imokokok.aws-ap-southeast-1.turso.io` host check; it never
falls back to generic, ops, or price database credentials.

Using the handoff's 19,616,261-byte package metadata and a 256 KiB chunk target,
the estimated logical mutation count is 75 chunk inserts, one artifact
manifest insert, and one completion update: 77 row mutations. This is an
estimate from package metadata, not a measured Turso write or storage cost.
Exact SQLite/storage overhead, encryption framing, and the inner payload size
remain unknown. The schema and repository were tested only with synthetic
local data. No remote migration or live database write has been run.

## Import release gates

The CLI defaults to `dry-run`, reports `databaseWrites: disabled`, and does not
read Staging credentials or construct a client. Write intent requires all
three explicit options:

```sh
--apply --target staging --enable-staging-import
```

The CLI rejects any other target, including `production`, and requires the
manual enable flag. A Staging run also requires these dedicated environment
variables; no generic or Production fallback is read:

```text
ARCHIVE_B_STAGING_TURSO_DATABASE_URL
ARCHIVE_B_STAGING_TURSO_AUTH_TOKEN
ARCHIVE_B_STAGING_ENCRYPTION_KEY_ID
ARCHIVE_B_STAGING_ENCRYPTION_KEY_BASE64
```

The URL must match the exact
`insight-staging-imokokok.aws-ap-southeast-1.turso.io` Staging host. The
repository checks that v11 is already installed and never runs migrations automatically. The
manual migration command is
`node --import tsx scripts/turso/migrate-ops.mts --target staging --enable-staging-migration`;
it is Staging-only and was not run for this change. The source schema in
`0064_compressed_snapshot_history.sql` remains the Supabase export source.

Do not run the Staging writer or migration until the P3 migration/backfill gate
and W4/W5 Staging gates are complete and separately reviewed. Production
import is rejected by the code. No schedule or workflow was added.

## Synthetic tests

The tests create tiny synthetic JSONL rows and compressed bytes at runtime
under the OS temporary directory. They cover invalid manifests, changed file
hashes, corrupt gzip, payload checksum failures, duplicate and out-of-order
IDs, exact/over-limit boundaries, dry-run and manual Staging gates, migration
target rejection, encrypted storage/restore, idempotency, interrupted recovery,
and tampered-chunk readback failures. No real artifact data is used in
fixtures or logs.
