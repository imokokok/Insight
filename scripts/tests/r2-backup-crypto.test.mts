import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { decodeBackupKey, encryptBackupFile } from '../maintenance/backup-encrypt.mjs';
import { decryptBackupFile } from '../maintenance/backup-decrypt.mjs';

async function withTempDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'insight-r2-backup-test-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function hash(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

test('AES-256-GCM backup roundtrip preserves the source bytes', async () => {
  await withTempDirectory(async (directory) => {
    const key = randomBytes(32).toString('base64');
    const source = randomBytes(256 * 1024 + 37);
    const inputPath = join(directory, 'source.dump');
    const encryptedPath = join(directory, 'source.dump.enc');
    const restoredPath = join(directory, 'restored.dump');
    await writeFile(inputPath, source);

    await encryptBackupFile(inputPath, encryptedPath, key);
    await decryptBackupFile(encryptedPath, restoredPath, key);

    const restored = await readFile(restoredPath);
    assert.equal(hash(restored), hash(source));
  });
});

test('decryption rejects modified ciphertext and leaves no published plaintext', async () => {
  await withTempDirectory(async (directory) => {
    const key = randomBytes(32).toString('base64');
    const inputPath = join(directory, 'source.dump');
    const encryptedPath = join(directory, 'source.dump.enc');
    const tamperedPath = join(directory, 'tampered.dump.enc');
    const restoredPath = join(directory, 'restored.dump');
    await writeFile(inputPath, Buffer.from('backup payload'));
    await encryptBackupFile(inputPath, encryptedPath, key);
    const encrypted = await readFile(encryptedPath);
    encrypted[encrypted.length - 17] ^= 0x01;
    await writeFile(tamperedPath, encrypted);

    await assert.rejects(
      decryptBackupFile(tamperedPath, restoredPath, key),
      /authentication failed/i
    );
    await assert.rejects(readFile(restoredPath), { code: 'ENOENT' });
  });
});

test('decryption rejects a wrong key and encrypted files are never overwritten', async () => {
  await withTempDirectory(async (directory) => {
    const key = randomBytes(32).toString('base64');
    const wrongKey = randomBytes(32).toString('base64');
    const inputPath = join(directory, 'source.dump');
    const encryptedPath = join(directory, 'source.dump.enc');
    const restoredPath = join(directory, 'restored.dump');
    await writeFile(inputPath, Buffer.from('backup payload'));
    await encryptBackupFile(inputPath, encryptedPath, key);

    await assert.rejects(
      decryptBackupFile(encryptedPath, restoredPath, wrongKey),
      /authentication failed/i
    );
    await encryptBackupFile(inputPath, encryptedPath, key).then(
      () => assert.fail('existing destination should not be overwritten'),
      (error: NodeJS.ErrnoException) => assert.equal(error.code, 'EEXIST')
    );
  });
});

test('backup key must be canonical base64 encoding of exactly 32 bytes', () => {
  assert.throws(() => decodeBackupKey('not-a-key'), /32 bytes/i);
  assert.throws(() => decodeBackupKey(randomBytes(31).toString('base64')), /32 bytes/i);
  assert.equal(decodeBackupKey(randomBytes(32).toString('base64')).byteLength, 32);
});
