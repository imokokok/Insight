# P4 local archive contracts

This folder contains an offline archive protocol, private SQL persistence
implementation, and versioned Turso and Neon schema files. It does not
construct a provider client, read credentials, connect to a database, or
execute migrations. The SQL implementation has no exported driver type, write
adapter class, or construction factory. A private runtime gate fails closed
unless a future SQL driver declares
`cancellationContract: hard-cancel-rollback-before-settle-v1` before adapter
construction. That declaration may be set only after provider
integration tests prove parameter binding, transaction atomicity, server-side
timeouts, hard cancellation of active SQL on abort, rollback before the
transaction promise settles, and safe connection reuse. `AbortSignal` is a
cooperative request and does not itself terminate an active database query. A
caller-side `Promise.race` only bounds caller waiting; it is not proof of SQL
cancellation.

## Worktree lock recovery

The worktree manager keeps the repository mutation lock at
`.git/insight-wt.lock`. A competing command waits up to two minutes, then exits
with a recovery hint. It does not keep waiting indefinitely. The manager
automatically reaps complete main locks with valid metadata proving the owner
is dead, and complete dead acquisition gates, after the 10-minute stale
threshold. A main lock with missing or malformed metadata is never reaped
automatically. Fresh locks and locks with live recorded PIDs are preserved.

Use the controlled recovery command only after stopping every worktree manager
process and every affected task process. First inspect the repository lock
state:

```sh
npm run wt -- lock-recover show repo
```

Review `lock`, `gate`, and `marker` separately. The output includes each
directory's ISO modification time and calculated age, plus the metadata file's
time and age when that file exists. A missing metadata file is shown as
`metadataMtime: null`; its directory age is the available age evidence.
`manualStale` must be `true` for each object you plan to clear. Match the
identity from that output exactly. Use `--lock-token` or `--gate-token` when a
token is shown; otherwise use the corresponding `--lock-id`, `--gate-id`, or
`--marker-id` `dev:ino` value. For example, to recover only an old ownerless
main lock:

```sh
npm run wt -- lock-recover apply repo --lock-id '<lock dev:ino>' --confirm-quiesced
```

To recover a dead acquisition gate, include its marker identity if `show`
reports a marker:

```sh
npm run wt -- lock-recover apply repo --gate-token '<gate token>' --marker-token '<marker token>' --confirm-quiesced
```

Use the exact `--gate-id` or `--marker-id` forms instead when those objects
have no token. The command checks that the selected objects are stale, rejects
live recorded PIDs, verifies the displayed identities and directory contents
again, and clears only those selected objects. It refuses fresh ownerless
directories too; `--confirm-quiesced` alone is never enough. Main-lock apply
also creates and holds the normal `.acquire` gate while it rechecks the lock
identity, owner, age, and contents and removes the stale lock. If an acquisition
gate or marker already exists, recover that state first; do not combine main
lock and gate recovery in one apply command. Recovery of a gate requires the
gate and any marker to each report `manualStale: true`. Creating a recovery
marker updates the gate directory's modification time, so wait for the gate to
pass the stale threshold and run `show` again before applying recovery. For a
missing metadata file, the directory age must be past the stale threshold. For a malformed metadata file,
both the directory and present metadata file must be past the threshold. In
either case, the operator must confirm all related processes are stopped and
supply the exact identity shown: use its token when the output includes one,
and otherwise use its `dev:ino`. A malformed but parseable metadata object may
still contain a token, so follow the identity field in `show` instead of
assuming `dev:ino`. Do not remove lock directories manually. If an object is
fresh or its identity changed, stop and inspect again after the stale threshold.

## Boundary with the Archive B importer

This P4 adapter persists and reads back generic encrypted archive generations
through its separate `p4_archive_*` schema. It does not implement the Archive B
importer's dedicated export, JSONL validation, source-run identifier, or staging
import. Those remain separate importer requirements covered by the current
importer documentation, CLI, and tests; this adapter does not complete them.
The importer uses Turso ops schema v11. Both paths consume the same Turso
capacity, so any capacity review must account for the importer and P4 archive
workloads together. Changes to the Turso ops schema or the separately claimed
P3 migration path are outside this adapter's scope.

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
| Gzip output                      |                                                                      160 MiB/archive |
| Encrypted block                  |                                                             64 KiB + 16-byte GCM tag |
| Blocks                           |                                                                        2,560/archive |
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

These API audit values describe the proposed offline contract only. No
production queue or Neon adapter is wired, and the public enqueue/flush
coordinators currently fail closed. The bounds do not prove available storage,
row-write quota, compute, or egress capacity.

The 90-day retention for the new Neon per-request audit design is a proposed target only. An older migration defines a cleanup function with a 90-day cutoff, but whether it is mapped to and running against production data and which existing raw `api_key_usage` rows are eligible for migration remain unverified. This function alone does not establish live retention. Hourly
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
Offline fake tests cover visible `full` results, transient acknowledgement
retry, and lease expiry followed by reclaim of the same event. They also run
an in-memory transpiled copy of the coordinator with only its capacity gate
opened for fake-adapter tests: a partial Neon insert is released without queue
acknowledgement and replayed through an idempotent duplicate; an acknowledgement
retry after the queue delete committed but its response was lost succeeds
idempotently. Separate tests verify the checked-in public coordinator still
fails closed before inspecting its inputs. No real Durable Object or Neon
adapter is exercised, so their lease/ack and idempotent-insert behavior still
needs integration testing before that gate can open.

## Encrypted persistence and read-back

Private Turso SQL code uses SQLite/libSQL statements for encrypted
Supabase/Neon generations. Private Neon SQL code uses PostgreSQL statements for
encrypted Turso generations. The adapter classes and SQL driver interfaces are
module-private and cannot be constructed by importing this production module.
The public `ReadableEncryptedArchiveTarget` contract contains manifest and
chunk reads only. The SQL migration files are:

- `migrations/turso/0001_encrypted_archive.sql`
- `migrations/neon/0001_encrypted_archive.sql`

These are provider-local schema version `0001` files, following the isolated
Turso schema convention; they do not consume Supabase's global migration
sequence. The managed worktree claim serializes changes under this P4 provider
migration scope. There is no P4 provider migration executor wired to these
files yet, and the Supabase migration-drift checker does not apply or track
them. Adding and reviewing the Turso/Neon execution path is a release gate;
these SQL definitions remain unapplied.

Each target stores one generation row with a public manifest, one row per
ciphertext block, and only the latest health snapshot in the generation row.
The schema has no source identifier, plaintext hash, or plaintext payload
column. Block keys are `<archiveId>:<sequence>`. Generation metadata is
immutable; a reused archive ID with a different key, chunk count, or manifest
hash fails closed. A chunk batch inserts ciphertext rows and advances its
checkpoint in the same transaction. A retry compares the persisted key, hash,
and bytes before it returns success. The adapters never select or update a
current-generation pointer and never mark a generation committed.

The private adapter logic is designed for single-flight use. At the
2,560-block bound, a future authorized uploader would use at most 160 chunk
batches. A successful maximum-size upload without retries performs at most
968 SQL statements when no expired stage is found: four to begin (expired-
stage lookup, insert, readback, and worker-fence advance), four per chunk
batch, two for each of 161 health reports (generation select and health update),
and two for the manifest (generation select and manifest update). Cleaning an
expired stage adds two deletes, for a 970-statement bound. Retryable failures
could repeat statements up to four attempts per logical operation; the designed
run cap is 15 minutes. These count adapter `execute` statements in its
transaction callbacks, not provider-billed row-write measurements or any
future driver's transaction-control overhead. No production uploader
currently invokes this write logic.
Each chunk transaction receives the 10-second timeout and abort signal. Each
batch holds at most 1,048,832 ciphertext bytes; each encrypted generation is
bounded by 160 MiB of gzip data plus one 16-byte GCM tag per block and a
manifest of at most 1 MiB.

## Staging retention and recovery

Each provider target allows at most one `staging` generation, bounded by the
per-generation archive and manifest limits above. The original archive ID and
matching immutable metadata are recoverable for 24 hours after
`beginArchive`. This is a recovery window, not a deletion SLA: expiry makes the
generation non-resumable but does not itself delete its rows. Cleanup occurs
only when a later `beginArchive` runs on that same target. If no later begin
occurs, the expired ciphertext and generation may remain indefinitely.
Reusing the old ID after cleanup is allowed and starts at checkpoint zero with
no old manifest or chunks. Cleanup checks that the deleted chunk count equals
the durable checkpoint and returns both deleted row counts; a mismatch aborts
the transaction. There is no cleanup job or schedule.

`maxGenerationsPerTarget: 1` and `maxBytesPerGeneration` bound staging state
per target. They do not establish a global storage bound: this module does not
cap or register the number of physical database targets. With `N` targets,
the protocol's staging bound is at most `N * maxBytesPerGeneration`, but `N`
is not bounded here; long-inactive targets can retain one expired generation
each. The public uploader remains fail-closed, and target count plus retained
staging bytes must be included in capacity evidence before any future write
gate can open. The current P4 contract defines recovery and lazy cleanup, not a
hard-TTL deletion requirement. If policy later requires physical deletion by a
deadline, it needs a separate bounded cleanup interface and accepted driver
gate with per-run target, row/byte, and time limits plus measured deletion
counts; no such executor or SLA is implemented here.

Each newly inserted generation receives a random generation token. Every
`beginArchive` call also advances a database-ordered worker fence and resets
that worker's health revision. Chunk, manifest, and health writes must present
the current fence, so a prior worker in the same generation cannot mutate the
checkpoint after a newer worker resumes it. Health writes also carry a
monotonic revision and event hash; the SQL compare-and-set rejects delayed
revisions and backward checkpoints while allowing an identical retry. Health
updates check the recovery deadline against both application and database
time. A new token after expiry denotes a fresh empty generation. The public
uploader remains fail-closed until a live binding preserves run identity and
obtains a fresh worker fence for each resume.

The `readBackAndVerifyEncryptedArchive` helper fetches the public manifest
and ciphertext in ordered keyset pages of at most 16 chunks, checks every
chunk and manifest hash, then calls the existing authenticated decryptor. It
returns a private plaintext file only after the encrypted bytes, sealed
private manifest, gzip hash, plaintext length, and plaintext hash pass
verification. This is cryptographic read-back verification; it does not
import data into a database and does not satisfy an isolated restore gate.
The helper enforces a deadline even when a target ignores `AbortSignal`. Its
bundle staging directory is removed on success or failure; the caller owns
and must discard the returned verified-file handle.

A maximum-size read-back uses at most 162 SQL queries without retries
(manifest, 160 pages, and one trailing-row check), or at most 648 attempts
under the four-attempt ceiling. It uses single-flight behavior, the 10-second
per-operation deadline, and 15-minute run cap.

The statement, attempt, and byte figures in this section are code-derived
upper bounds from this 2026-12-10 adapter/schema, the 2,560-block protocol cap,
and 16-chunk pages. They are not observed provider query counts, storage,
egress, compute, or billing measurements.

The migration tests inspect SQL shape and bounds without executing either
migration. Persistence tests use a test-local fake write target and a separate
read-only fake target with temporary local files. They do not construct a SQL
driver, create a SQL database, or contact Turso or Neon. These fakes validate
the offline contract; they do not prove that a future configured provider
client supports hard cancellation or a 10-second server-side timeout. The SQL
adapter holds its single-operation lease until the driver's transaction
promise settles, even if the caller's deadline has already fired. A
non-cooperative driver can therefore leave that adapter unavailable; a
caller-side timeout must never release the lease or be represented as database
cancellation. Any real binding needs the acceptance tests and separate review
before live use. The test-only driver contract marker is not integration
evidence.

`resourceBudget.mts` calculates peak capacity formulas and rejects missing,
stale, malformed, or explicitly estimated measurements. For an incoming
archive with `C` chunks and `B = ceil(C / 16)` batches, it reports the
code-derived application-level row-operation estimate `C + 2B + 4`: one row
insert per ciphertext chunk, one generation insert, one worker-fence update,
`B` checkpoint updates, `B + 1` health updates, and one manifest update. At
2,560 chunks this estimate is 2,884 operations on the successful no-retry path,
excluding expired-staging cleanup. If cleanup removes an expired staging
generation with `p` ciphertext chunks, add up to `p + 1` application-level
row operations for those chunk rows and the generation row. This estimate is
not observed usage and is not treated as the provider-billed
`rows_written` metric. With no validated conversion between application row
operations and that provider metric, the billable peak remains unknown and the
Turso monthly-write check stays blocked. The calculator does not collect
measurements or authenticate their source. No trusted provider-specific
capacity reader or independent evidence verifier is configured, so
caller-provided `kind: measured` records and source identifiers cannot
authorize production writes.

The public `uploadEncryptedArchive` currently fails closed with
`P4_CAPACITY_UNAVAILABLE` before inspecting caller arguments. It accepts no
writer interface or evidence token. The public API audit persistence
coordinators, `enqueueApiUsageAuditEvent` and `flushApiUsageAuditToNeon`, also
fail closed before inspecting caller arguments or invoking queue/Neon methods.
Their internal capacity gate is fixed closed because no trusted provider
capacity reader or independent evidence verifier is configured; caller-supplied
`kind: measured` data cannot enable them. The production module exports no
constructible SQL write adapter, SQL driver, write permission factory, or
internal archive uploader. Read-back accepts only the read-only target
contract. The in-memory upload harness and fake writer exist only inside the
offline persistence test. Archive upload and API audit persistence remain
disabled until trusted provider measurements and an independent evidence
verifier are implemented and reviewed.

## Historical Turso full-export baseline

A previously completed, approved read-only full export recorded an unencrypted
raw size of **783,155,232 bytes** and a gzip size of **145,727,713 bytes**.
These historical values are cited in the approved v2 plan's 2026-12-09 20:57
China-time addendum; the original export timestamp and elapsed time remain in
the source measurement history. This update does not repeat the export. Treat
the values only as an unencrypted historical baseline.

The gzip baseline is about **139 MiB**, below the revised **160 MiB** protocol
cap and requires **2,224** 64 KiB chunks. The cap change makes that historical
artifact compatible with the local protocol; it does not measure the encrypted
artifact or establish Turso storage, row-write, embedded-sync or read reserve,
90-day audit storage, Neon CU-hours or egress, or the persisted audit-queue
quota. Capacity guard inputs remain fail-closed until fresh measured evidence
is supplied. A separate failed measurement attempt was cleaned up and was not
repeated.

## Target state and release gates

The SQL schema and offline persistence adapter code are present, but no live
database driver binding or P4 provider migration executor is wired. No schema
application, upload, hash read-back, isolated database restore, or W4
observation has run. The public uploader fails closed before staging until
trusted provider capacity measurement and verification are available; it
never commits a current-generation pointer.

An isolated restore acceptance run must use an authorized provider driver and
a separate empty target database or schema, import the verified plaintext
through the actual target restore path, and capture target identity, schema
version, imported row counts, and restore invariants. Only that evidence can
establish database restore success; this offline helper's decryption and hash
checks cannot.

Audit route templates are declared once from router definitions with the
declareApiUsageAuditRouteTemplate helper, and the resulting opaque handle is
passed to the event factory. Raw request paths are not accepted by the event
factory or by queue-event validation. Every runtime that creates or flushes
audit events must declare the same route templates before processing persisted
queue records.

Before any live operation, review a future driver binding, confirm both
provider schemas and their request/row/blob constraints against current target
limits, and pass resourceBudget.mts with fresh measured evidence. A later
authorized execution must read back all chunks, verify their hashes, decrypt
and restore into an isolated target, and pass W4 before any generation pointer
can move. No full export/import can run until encrypted-artifact, API audit,
and Neon resource measurements support the required capacity reserve.

Archive ID is the immutable generation id; chunk idempotency is
<archiveId>:<sequence>; API audit idempotency is the deterministic SHA-256
event ID derived from the unique request ID, time, route, method, status, and
latency. This code change includes local SQL migration definitions, but no
migration execution, schedule, cleanup job, provider client construction,
production data export, provider connection, or live write.
