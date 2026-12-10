# P4 local archive contracts

This folder is an offline protocol and adapter boundary. It does not import a
Turso, Neon, Supabase, Cloudflare, or R2 client, does not read credentials, and
does not connect to a database. The target interfaces are deliberately
transport-neutral until the existing importer/S6 work is clear and a separate
schema/migration task is owned.

## Encrypted archive format v1

1. The input file is the exact source export/dump format selected by the caller.
   It is gzip-compressed at level 6 before encryption. The caller must preserve
   the source format and restore instructions with its generation metadata.
2. Gzip bytes are split in order into blocks of at most 65,536 bytes. Each block
   is encrypted independently with AES-256-GCM, a fresh 96-bit random nonce, and
   a 128-bit tag. AAD binds the format version, archive ID, key ID, sequence,
   and compressed block length. The block file is `ciphertext || tag`.
3. `manifest.json` is a bounded public JSON manifest with stable archive/key
   identifiers, ordered block sequence/lengths, per-ciphertext SHA-256 hashes,
   nonces, and an AES-GCM sealed private manifest. The private manifest binds
   the source ID and timestamp, gzip format, exact source/compressed lengths
   and SHA-256 hashes, and the full ordered block list. Its AAD binds the
   archive ID, key ID, and format version. No source hash or source ID is
   exposed in the public manifest.
4. A retry reuses the exact prepared bundle. Re-encrypting under the same
   archive ID produces fresh nonces and a different manifest hash; a target
   must reject that archive-ID/hash conflict instead of replacing bytes.
5. Decryption first authenticates the private manifest and every ciphertext
   block. It writes only to a private mode-0700 staging directory, verifies the
   compressed hash, decompresses under the plaintext cap, verifies exact source
   length and SHA-256, and only then returns a branded verified file handle.
   Failed validation removes its staging directory. Database import or any
   other publication must wait for that returned verified handle.
6. The discardPreparedArchive helper removes a finished local encrypted bundle
   when it is no longer needed. Restart/resume callers must retain the bundle
   until the target checkpoint and later restore gate are complete.

## Local hard bounds

| Work                             |                                                                                Bound |
| -------------------------------- | -----------------------------------------------------------------------------------: |
| Source plaintext                 |                                                                        2 GiB/archive |
| Gzip output                      |                                                                       64 MiB/archive |
| Encrypted block                  |                                                             64 KiB + 16-byte GCM tag |
| Blocks                           |                                                                        1,024/archive |
| Public and private manifest      |                                                                           1 MiB each |
| Archive upload batch             |                                        16 blocks; at most 1,048,832 ciphertext bytes |
| Archive write concurrency        |                                                                              1 batch |
| Archive transaction timeout      |                                          10 s, passed to and required of the adapter |
| Archive retry ceiling            |                                               4 attempts total (initial + 3 retries) |
| Archive run duration             |                                                                               15 min |
| Audit event                      |                                           Exactly 7 fields; 1 KiB serialized maximum |
| API-key pseudonym                |                           32-byte secret key; one synchronous HKDF-SHA-256 per event |
| Audit enqueue plus health report |                                                                    1 s total maximum |
| Audit health report              |                                                                       200 ms maximum |
| Audit Neon batch                 |                                                         25 events and 32 KiB maximum |
| Audit flush concurrency          |                                                                              1 batch |
| Audit transaction timeout        |                                          10 s, passed to and required of the adapter |
| Audit retry ceiling              |                                               4 attempts total (initial + 3 retries) |
| Audit flush run                  | 40 batches / 1,000 events / 60 s total maximum, including snapshot and health report |
| Audit final snapshot             |                                                                       200 ms maximum |
| Audit lease release              |                                                                       100 ms maximum |
| Audit queue lease                |                                                                                 60 s |
| Audit evidence retention         |                                                                              90 days |

The 90-day retention matches the currently recorded raw evidence window. Hourly
aggregates remain a separate quota/dashboard view and are not an audit-event
substitute. Event records contain only exact UTC time, a stable HKDF API-key
pseudonym keyed by an independent 32-byte secret, validated route template,
method, status, latency, and deterministic event ID. IP, User-Agent, raw
query/path values, request/response bodies, raw API keys, and request IDs are
not accepted by the stored-event schema.

The queue adapter must enforce a persisted per-shard event/byte cap and return
`full` plus backlog/drop metrics visibly. Its production capacity cannot be
chosen here: actual request counts, Durable Object storage use, Neon CU/egress,
and measured audit-row/index/TOAST bytes are still required. A full queue must
surface an explicit audit-gap signal; this contract never silently substitutes
hourly aggregates.

`resourceBudget.mts` calculates the peak formulas for Turso storage and monthly
row writes, Supabase export egress, Neon storage including 90-day audit rows,
Neon CU-hours, and Neon egress. Every usage/limit/artifact value must include
an observation timestamp no older than 24 hours, a canonical UTC sample window
ending no later than that timestamp and spanning at most 90 days, and a source
label. Labels containing estimate/forecast/mock/test markers are rejected.
Missing, stale, future, malformed, or obviously estimated evidence returns
`blocked`; the function does not substitute a source database size, estimated
row size, or assumed CU cost. The calculator checks evidence shape and recency;
the caller must still verify each source label against the actual metric/export
record. The row-write projection assumes one Turso row per encrypted block plus
one manifest row and must be changed if the later owned schema differs.

## Historical Turso full-export baseline

A previously completed, approved read-only full export recorded an unencrypted
raw size of **783,155,232 bytes** and a gzip size of **145,727,713 bytes**.
Elapsed time is retained in the original measurement history; this
documentation update does not repeat the export. Treat these values only as a
historical, unencrypted baseline.

The gzip baseline is about **139 MiB**, above this protocol's current **64 MiB
per-archive gzip-output cap**. It therefore does not demonstrate that the
current archive protocol can prepare that export. The archive size limit and
chunking design need evaluation against the current encrypted artifact before
any full archive or import. This baseline also does not establish final Turso
capacity reserve, 90-day audit storage, Neon CU-hours or egress, or the
persisted audit-queue quota. A separate failed measurement attempt was cleaned
up and was not repeated.

## Target state and release gates

`TursoEncryptedArchiveAdapter` is the destination boundary for encrypted
Supabase/Neon generations. `NeonEncryptedArchiveAdapter` is the destination
boundary for Turso generations. Both adapters receive idempotency keys and a
bounded transaction signal. Each batch and its `nextSequence` checkpoint must
commit atomically; a retry of a committed batch must compare ciphertext hashes
and return the same result. The uploader stops at `staging` and never commits a
current-generation pointer.

Audit route templates are declared once from router definitions with the
declareApiUsageAuditRouteTemplate helper, and the resulting opaque handle is
passed to the event factory. Raw request paths are not accepted by the event
factory or by queue-event validation. Every runtime that creates or flushes
audit events must declare the same route templates before processing persisted
queue records.

Before any remote implementation, a separate task must own the target schema
and migration, verify each target's request/row/blob constraints, and measure
the live database/egress/compute budgets. A later execution must read back all
chunks, verify their hashes, decrypt/restore in isolation, and only then mark a
generation committed. No full export/import can run until encrypted-artifact,
API audit, and Neon resource measurements support the required capacity
reserve.

Archive ID is the immutable generation id; chunk idempotency is
`<archiveId>:<sequence>`; API audit idempotency is the deterministic SHA-256
event ID derived from the unique request ID, time, route,
method, status, and latency. No schema,
migration, schedule, cleanup job, provider client, or live write is included in
this local-only change.
