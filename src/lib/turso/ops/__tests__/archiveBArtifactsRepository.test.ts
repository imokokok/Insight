import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient, type Client } from '@libsql/client';

import {
  ARCHIVE_B_CHUNK_BYTES,
  ArchiveBArtifactStoreError,
  restoreArchiveBArtifact,
  storeArchiveBArtifact,
} from '@/lib/turso/ops/archiveBArtifactsRepository';
import {
  ensureArchiveBStagingSchema,
  ensureTursoOpsSchema,
  isArchiveBStagingSchemaCurrent,
  isTursoOpsSchemaCurrent,
  TURSO_OPS_SCHEMA_VERSION,
} from '@/lib/turso/ops/schema';

const AUTHORIZATION = { target: 'staging', manuallyEnabled: true } as const;
const KEY_ID = 'synthetic-test-key-v1';
const KEY = Buffer.alloc(32, 0x5a);

async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = createClient({ url: 'file::memory:' });
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

function syntheticArtifact(size = ARCHIVE_B_CHUNK_BYTES * 2 + 173): Buffer {
  const bytes = Buffer.alloc(size);
  for (let index = 0; index < bytes.length; index++) bytes[index] = (index * 31 + 7) % 251;
  return bytes;
}

function descriptor(bytes: Buffer) {
  return {
    artifactSha256: createHash('sha256').update(bytes).digest('hex'),
    sourceRunId: '46913227973',
    artifactName: 'snapshot-archives-46913227973.jsonl.gz',
    compressedBytes: bytes.length,
    uncompressedBytes: 32,
    archiveRowCount: 2,
    encryptionKeyId: KEY_ID,
  };
}

async function* sourceParts(bytes: Buffer, partSize = 65_536): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += partSize) {
    yield bytes.subarray(offset, Math.min(offset + partSize, bytes.length));
  }
}

async function prepareArchiveBSchema(client: Client): Promise<void> {
  await ensureTursoOpsSchema(client);
  await ensureArchiveBStagingSchema(client);
}

describe('Turso ops schema v11', () => {
  it('keeps the runtime ensure at v10 until the explicit Archive B migration runs', async () => {
    await withClient(async (client) => {
      await ensureTursoOpsSchema(client);

      expect(await isTursoOpsSchemaCurrent(client)).toBe(true);
      expect(await isArchiveBStagingSchemaCurrent(client)).toBe(false);
      const marker = await client.execute(
        `SELECT value FROM ops_schema_meta WHERE key = 'schema_version'`
      );
      expect(Number(marker.rows[0]?.value)).toBe(10);
      const tables = await client.execute(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'archive_b_%'`
      );
      expect(tables.rows).toHaveLength(0);
    });
  });

  it('installs both Archive B tables only through the explicit v11 migration', async () => {
    await withClient(async (client) => {
      await prepareArchiveBSchema(client);

      expect(TURSO_OPS_SCHEMA_VERSION).toBe(11);
      expect(await isArchiveBStagingSchemaCurrent(client)).toBe(true);
      const tables = await client.execute(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'archive_b_%' ORDER BY name`
      );
      expect(tables.rows.map((row) => String(row.name))).toEqual([
        'archive_b_artifacts',
        'archive_b_chunks',
      ]);
      const indexes = await client.execute(
        `SELECT name FROM sqlite_master
         WHERE type = 'index' AND tbl_name IN ('archive_b_artifacts', 'archive_b_chunks')
           AND name NOT LIKE 'sqlite_autoindex_%'`
      );
      expect(indexes.rows).toHaveLength(0);
    });
  });
});

describe('Archive B encrypted package repository', () => {
  it('stores bounded encrypted chunks and restores only after GCM and whole-file hash checks', async () => {
    await withClient(async (client) => {
      await prepareArchiveBSchema(client);
      const bytes = syntheticArtifact();
      const details = descriptor(bytes);
      const stored = await storeArchiveBArtifact(
        client,
        details,
        sourceParts(bytes),
        KEY,
        AUTHORIZATION,
        () => '2026-12-09T00:00:00.000Z'
      );

      expect(stored).toMatchObject({
        artifactSha256: details.artifactSha256,
        status: 'complete',
        compressedBytes: bytes.length,
        chunkCount: 3,
        manifestInserted: 1,
        insertedChunks: 3,
        existingChunksVerified: 0,
        completionUpdated: 1,
        concurrency: 1,
      });
      expect(stored).not.toHaveProperty('ciphertext');
      expect(stored).not.toHaveProperty('payload');

      const cipherRow = await client.execute({
        sql: 'SELECT ciphertext FROM archive_b_chunks WHERE artifact_sha256 = ? AND chunk_index = 0',
        args: [details.artifactSha256],
      });
      expect(Buffer.from(cipherRow.rows[0].ciphertext as unknown as Uint8Array)).not.toEqual(
        bytes.subarray(0, ARCHIVE_B_CHUNK_BYTES)
      );

      const directory = await mkdtemp(join(tmpdir(), 'archive-b-restore-'));
      try {
        const destination = join(directory, 'restored.jsonl.gz');
        const restored = await restoreArchiveBArtifact(
          client,
          details.artifactSha256,
          KEY_ID,
          KEY,
          destination,
          AUTHORIZATION
        );
        expect(restored).toEqual({
          artifactSha256: details.artifactSha256,
          restoredBytes: bytes.length,
          chunkCount: 3,
        });
        expect(await readFile(destination)).toEqual(bytes);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  });

  it('is idempotent across reruns with fresh nonces and verifies existing chunk metadata', async () => {
    await withClient(async (client) => {
      await prepareArchiveBSchema(client);
      const bytes = syntheticArtifact(ARCHIVE_B_CHUNK_BYTES + 19);
      const details = descriptor(bytes);
      await storeArchiveBArtifact(client, details, sourceParts(bytes), KEY, AUTHORIZATION);

      const repeated = await storeArchiveBArtifact(
        client,
        details,
        sourceParts(bytes),
        KEY,
        AUTHORIZATION
      );
      expect(repeated).toMatchObject({
        manifestInserted: 0,
        insertedChunks: 0,
        existingChunksVerified: 2,
        completionUpdated: 0,
        status: 'complete',
      });
      const counts = await client.execute({
        sql: 'SELECT COUNT(*) AS chunks FROM archive_b_chunks WHERE artifact_sha256 = ?',
        args: [details.artifactSha256],
      });
      expect(Number(counts.rows[0].chunks)).toBe(2);
    });
  });

  it('leaves a transaction-interrupted package staging and resumes without duplicate chunks', async () => {
    await withClient(async (client) => {
      await prepareArchiveBSchema(client);
      const bytes = syntheticArtifact(ARCHIVE_B_CHUNK_BYTES * 5 + 11);
      const details = descriptor(bytes);
      const beginTransaction = client.transaction.bind(client);
      let transactionCount = 0;
      const clientWithInterruptedTransaction = new Proxy(client, {
        get(target, property) {
          if (property === 'transaction') {
            return () => {
              transactionCount++;
              if (transactionCount === 2) throw new Error('synthetic storage interruption');
              return beginTransaction('write');
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as Client;

      await expect(
        storeArchiveBArtifact(
          clientWithInterruptedTransaction,
          details,
          sourceParts(bytes),
          KEY,
          AUTHORIZATION
        )
      ).rejects.toThrow('synthetic storage interruption');
      const partialManifest = await client.execute({
        sql: 'SELECT status FROM archive_b_artifacts WHERE artifact_sha256 = ?',
        args: [details.artifactSha256],
      });
      const partialChunks = await client.execute({
        sql: 'SELECT COUNT(*) AS chunks FROM archive_b_chunks WHERE artifact_sha256 = ?',
        args: [details.artifactSha256],
      });
      expect(partialManifest.rows[0].status).toBe('staging');
      expect(Number(partialChunks.rows[0].chunks)).toBe(4);

      const resumed = await storeArchiveBArtifact(
        client,
        details,
        sourceParts(bytes),
        KEY,
        AUTHORIZATION
      );
      expect(resumed).toMatchObject({
        status: 'complete',
        insertedChunks: 2,
        existingChunksVerified: 4,
        completionUpdated: 1,
      });
    });
  });

  it('recovers when a committed chunk batch loses its response before idempotent retry', async () => {
    await withClient(async (client) => {
      await prepareArchiveBSchema(client);
      const bytes = syntheticArtifact(ARCHIVE_B_CHUNK_BYTES * 5 + 11);
      const details = descriptor(bytes);
      const beginTransaction = client.transaction.bind(client);
      let commitCount = 0;
      const clientWithLostCommitResponse = new Proxy(client, {
        get(target, property) {
          if (property === 'transaction') {
            return async (...args: Parameters<Client['transaction']>) => {
              const transaction = await beginTransaction(...args);
              return new Proxy(transaction, {
                get(transactionTarget, transactionProperty) {
                  if (transactionProperty === 'commit') {
                    return async () => {
                      commitCount++;
                      await transactionTarget.commit();
                      if (commitCount === 1) {
                        throw new Error('synthetic timeout after remote commit');
                      }
                    };
                  }
                  const value = Reflect.get(transactionTarget, transactionProperty);
                  return typeof value === 'function' ? value.bind(transactionTarget) : value;
                },
              });
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as Client;

      await expect(
        storeArchiveBArtifact(
          clientWithLostCommitResponse,
          details,
          sourceParts(bytes),
          KEY,
          AUTHORIZATION
        )
      ).rejects.toThrow(/archive remains recoverable/);
      const chunksAfterLostResponse = await client.execute({
        sql: 'SELECT COUNT(*) AS chunks FROM archive_b_chunks WHERE artifact_sha256 = ?',
        args: [details.artifactSha256],
      });
      expect(Number(chunksAfterLostResponse.rows[0].chunks)).toBe(4);

      const retried = await storeArchiveBArtifact(
        client,
        details,
        sourceParts(bytes),
        KEY,
        AUTHORIZATION
      );
      expect(retried).toMatchObject({
        status: 'complete',
        chunkCount: 6,
        manifestInserted: 0,
        insertedChunks: 2,
        existingChunksVerified: 4,
        completionUpdated: 1,
      });
    });
  });

  it('rejects a corrupt source over four chunks before persistence, then accepts the correct retry', async () => {
    await withClient(async (client) => {
      await prepareArchiveBSchema(client);
      const bytes = syntheticArtifact(ARCHIVE_B_CHUNK_BYTES * 5 + 11);
      const corruptBytes = Buffer.from(bytes);
      corruptBytes[ARCHIVE_B_CHUNK_BYTES * 4 + 3] ^= 0xff;
      const details = descriptor(bytes);
      let databaseCalls = 0;
      const execute = client.execute.bind(client);
      const clientCountingCalls = new Proxy(client, {
        get(target, property) {
          if (property === 'execute') {
            return async (statement: Parameters<Client['execute']>[0]) => {
              databaseCalls++;
              return execute(statement);
            };
          }
          if (property === 'transaction') {
            return (...args: Parameters<Client['transaction']>) => {
              databaseCalls++;
              return client.transaction(...args);
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as Client;

      await expect(
        storeArchiveBArtifact(
          clientCountingCalls,
          details,
          sourceParts(corruptBytes),
          KEY,
          AUTHORIZATION
        )
      ).rejects.toThrow(/SHA-256 verification before persistence/);
      expect(databaseCalls).toBe(0);

      const manifestBeforeRetry = await execute({
        sql: 'SELECT status FROM archive_b_artifacts WHERE artifact_sha256 = ?',
        args: [details.artifactSha256],
      });
      const chunksBeforeRetry = await execute({
        sql: 'SELECT COUNT(*) AS chunks FROM archive_b_chunks WHERE artifact_sha256 = ?',
        args: [details.artifactSha256],
      });
      expect(manifestBeforeRetry.rows).toHaveLength(0);
      expect(Number(chunksBeforeRetry.rows[0].chunks)).toBe(0);

      const correctRetry = await storeArchiveBArtifact(
        client,
        details,
        sourceParts(bytes),
        KEY,
        AUTHORIZATION
      );
      expect(correctRetry).toMatchObject({
        status: 'complete',
        chunkCount: 6,
        manifestInserted: 1,
        insertedChunks: 6,
        existingChunksVerified: 0,
        completionUpdated: 1,
      });
    });
  });

  it('rejects an oversized source part before copying or persistence', async () => {
    await withClient(async (client) => {
      const bytes = syntheticArtifact(65_537);
      let databaseCalls = 0;
      const execute = client.execute.bind(client);
      const clientCountingCalls = new Proxy(client, {
        get(target, property) {
          if (property === 'execute') {
            return async (statement: Parameters<Client['execute']>[0]) => {
              databaseCalls++;
              return execute(statement);
            };
          }
          if (property === 'transaction') {
            return (...args: Parameters<Client['transaction']>) => {
              databaseCalls++;
              return client.transaction(...args);
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as Client;

      await expect(
        storeArchiveBArtifact(
          clientCountingCalls,
          descriptor(bytes),
          sourceParts(bytes, bytes.length),
          KEY,
          AUTHORIZATION
        )
      ).rejects.toThrow(/exceeded its validated byte limit/);
      expect(databaseCalls).toBe(0);
    });
  });

  it('does not complete a package until stored ciphertext passes full readback verification', async () => {
    await withClient(async (client) => {
      await prepareArchiveBSchema(client);
      const bytes = syntheticArtifact(ARCHIVE_B_CHUNK_BYTES + 19);
      const details = descriptor(bytes);
      const execute = client.execute.bind(client);
      let corrupted = false;
      const clientWithCorruptedReadback = new Proxy(client, {
        get(target, property) {
          if (property === 'execute') {
            return async (statement: Parameters<Client['execute']>[0]) => {
              const sql =
                typeof statement === 'string'
                  ? statement
                  : ((statement as unknown as { sql?: string }).sql ?? '');
              if (!corrupted && sql.includes('SELECT COUNT(*) AS chunk_count')) {
                corrupted = true;
                await execute({
                  sql: `UPDATE archive_b_chunks SET auth_tag = zeroblob(16)
                        WHERE artifact_sha256 = ? AND chunk_index = 0`,
                  args: [details.artifactSha256],
                });
              }
              return execute(statement);
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as Client;

      await expect(
        storeArchiveBArtifact(
          clientWithCorruptedReadback,
          details,
          sourceParts(bytes),
          KEY,
          AUTHORIZATION
        )
      ).rejects.toThrow(/chunk authentication failed/);

      const status = await execute({
        sql: 'SELECT status FROM archive_b_artifacts WHERE artifact_sha256 = ?',
        args: [details.artifactSha256],
      });
      expect(status.rows[0].status).toBe('staging');
    });
  });

  it('rejects Production and missing manual enablement before touching the client', async () => {
    const client = {
      execute: jest.fn(),
      transaction: jest.fn(),
    } as unknown as Client;
    const bytes = syntheticArtifact(64);
    const details = descriptor(bytes);

    await expect(
      storeArchiveBArtifact(client, details, sourceParts(bytes), KEY, {
        target: 'production',
        manuallyEnabled: true,
      })
    ).rejects.toThrow(ArchiveBArtifactStoreError);
    await expect(
      storeArchiveBArtifact(client, details, sourceParts(bytes), KEY, {
        target: 'staging',
        manuallyEnabled: false,
      })
    ).rejects.toThrow(/manual enablement/);
    expect(client.execute).not.toHaveBeenCalled();
    expect(client.transaction).not.toHaveBeenCalled();
  });

  it('fails closed on missing v11 schema and tampered ciphertext', async () => {
    await withClient(async (client) => {
      const bytes = syntheticArtifact(128);
      const details = descriptor(bytes);
      await expect(
        storeArchiveBArtifact(client, details, sourceParts(bytes), KEY, AUTHORIZATION)
      ).rejects.toThrow(/schema v11 is not installed/);

      await prepareArchiveBSchema(client);
      await storeArchiveBArtifact(client, details, sourceParts(bytes), KEY, AUTHORIZATION);
      await client.execute({
        sql: 'UPDATE archive_b_chunks SET auth_tag = zeroblob(16) WHERE artifact_sha256 = ? AND chunk_index = 0',
        args: [details.artifactSha256],
      });

      await expect(
        storeArchiveBArtifact(client, details, sourceParts(bytes), KEY, AUTHORIZATION)
      ).rejects.toThrow(/chunk authentication failed/);

      const directory = await mkdtemp(join(tmpdir(), 'archive-b-tamper-'));
      try {
        const destination = join(directory, 'must-not-exist.jsonl.gz');
        await expect(
          restoreArchiveBArtifact(
            client,
            details.artifactSha256,
            KEY_ID,
            KEY,
            destination,
            AUTHORIZATION
          )
        ).rejects.toThrow(/authentication|integrity/);
        await expect(readFile(destination)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  });
});
