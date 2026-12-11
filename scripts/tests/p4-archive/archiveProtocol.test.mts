import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  ArchiveProtocolError,
  decryptArchiveToVerifiedStage,
  discardPreparedArchive,
  discardVerifiedArchive,
  openPreparedEncryptedArchive,
  prepareEncryptedArchive,
  readPreparedArchiveManifest,
  type PreparedEncryptedArchive,
} from '../../p4-archive/archiveProtocol.mts';

const CREATED_AT = '2026-12-10T00:00:00.000Z';

async function withTemporaryDirectory<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-archive-test-'));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function createBundle(
  root: string,
  plaintext: Buffer,
  key = randomBytes(32)
): Promise<{ archive: PreparedEncryptedArchive; key: Buffer; sourcePath: string }> {
  const sourcePath = join(root, 'source.bin');
  await writeFile(sourcePath, plaintext, { mode: 0o600 });
  const archive = await prepareEncryptedArchive({
    archiveId: 'generation-20261210-0001',
    keyId: 'archive-key-v1',
    sourceId: 'turso:insight-ops',
    key,
    sourcePath,
    outputRoot: join(root, 'bundles'),
    createdAt: CREATED_AT,
  });
  return { archive, key, sourcePath };
}

test('compresses first, exposes only ciphertext hashes, and returns plaintext only after full verification', async () => {
  await withTemporaryDirectory(async (root) => {
    const plaintext = Buffer.concat([
      Buffer.from('private-archive-payload\n'.repeat(10_000)),
      randomBytes(70_000),
    ]);
    const { archive, key } = await createBundle(root, plaintext);
    const manifestBytes = await readPreparedArchiveManifest(archive);
    const publicManifest = JSON.parse(manifestBytes.toString('utf8')) as Record<string, unknown>;

    assert.equal(publicManifest.format, 'insight-encrypted-archive');
    assert.equal(publicManifest.version, 1);
    assert.equal(JSON.stringify(publicManifest).includes('turso:insight-ops'), false);
    assert.equal(
      JSON.stringify(publicManifest).includes(plaintext.toString('utf8').slice(0, 40)),
      false
    );
    assert.equal(Array.isArray(publicManifest.blocks), true);

    const reopened = await openPreparedEncryptedArchive(archive.bundleDirectory, key);
    assert.equal(reopened.archiveId, archive.archiveId);
    assert.equal(reopened.manifestSha256, archive.manifestSha256);
    assert.equal(reopened.chunkCount, archive.chunkCount);

    const verified = await decryptArchiveToVerifiedStage(
      reopened.bundleDirectory,
      key,
      join(root, 'verified')
    );
    try {
      assert.equal(verified.archiveId, archive.archiveId);
      assert.equal(verified.plaintextBytes, plaintext.byteLength);
      assert.deepEqual(await readFile(verified.path), plaintext);
    } finally {
      await discardVerifiedArchive(verified);
    }
    assert.deepEqual(await readdir(join(root, 'verified')), []);
  });
});

test('authenticates the private manifest before creating any plaintext stage', async () => {
  await withTemporaryDirectory(async (root) => {
    const { archive } = await createBundle(root, Buffer.from('opaque sample'));
    await assert.rejects(
      decryptArchiveToVerifiedStage(
        archive.bundleDirectory,
        randomBytes(32),
        join(root, 'wrong-key-stage')
      ),
      ArchiveProtocolError
    );
    await assert.rejects(readdir(join(root, 'wrong-key-stage')));
  });
});

test('rejects changed ciphertext and removes all partially decrypted staging output', async () => {
  await withTemporaryDirectory(async (root) => {
    const { archive, key } = await createBundle(
      root,
      Buffer.from('encrypted and authenticated data '.repeat(5_000))
    );
    const blockPath = join(archive.bundleDirectory, 'chunk-000000.bin');
    const changed = await readFile(blockPath);
    changed[0] ^= 0x01;
    await writeFile(blockPath, changed, { mode: 0o600 });

    const stagingRoot = join(root, 'staging');
    await assert.rejects(
      decryptArchiveToVerifiedStage(archive.bundleDirectory, key, stagingRoot),
      /ciphertext hash mismatch/
    );
    assert.deepEqual(await readdir(stagingRoot), []);
  });
});

test('rejects reordered or tampered public metadata through manifest authentication', async () => {
  await withTemporaryDirectory(async (root) => {
    const { archive, key } = await createBundle(
      root,
      Buffer.from('manifest authentication sample')
    );
    const manifestPath = join(archive.bundleDirectory, 'manifest.json');
    const manifest = JSON.parse((await readFile(manifestPath)).toString('utf8')) as Record<
      string,
      unknown
    >;
    manifest.archiveId = 'different-generation';
    await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });

    await assert.rejects(
      decryptArchiveToVerifiedStage(archive.bundleDirectory, key, join(root, 'tampered-stage')),
      /manifest verification failed/
    );
  });
});

test('rejects invalid keys and source symlinks without making an encrypted bundle', async () => {
  await withTemporaryDirectory(async (root) => {
    const sourcePath = join(root, 'source.bin');
    await writeFile(sourcePath, 'content');
    await assert.rejects(
      prepareEncryptedArchive({
        archiveId: 'generation-20261210-0001',
        keyId: 'archive-key-v1',
        sourceId: 'source',
        key: Buffer.alloc(31),
        sourcePath,
        outputRoot: join(root, 'bundles'),
        createdAt: CREATED_AT,
      }),
      /exactly 32 bytes/
    );
    const aliasPath = join(root, 'source-alias.bin');
    await symlink(sourcePath, aliasPath);
    await assert.rejects(
      prepareEncryptedArchive({
        archiveId: 'generation-20261210-0001',
        keyId: 'archive-key-v1',
        sourceId: 'source',
        key: randomBytes(32),
        sourcePath: aliasPath,
        outputRoot: join(root, 'bundles'),
        createdAt: CREATED_AT,
      }),
      /regular, non-symlink/
    );
    assert.deepEqual(await readdir(root), ['source-alias.bin', 'source.bin']);
  });
});

test('prepared encrypted bundles have an explicit cleanup operation', async () => {
  await withTemporaryDirectory(async (root) => {
    const { archive } = await createBundle(root, Buffer.from('discard after use'));
    const bundleDirectory = archive.bundleDirectory;
    await discardPreparedArchive(archive);
    await assert.rejects(readdir(bundleDirectory));
    await assert.rejects(
      discardPreparedArchive({} as PreparedEncryptedArchive),
      /locally prepared/
    );
  });
});
