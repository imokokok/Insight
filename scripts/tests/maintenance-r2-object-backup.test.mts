import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, copyFile, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  assertR2SinglePutSize,
  createAwsCliR2Operations,
  secureAndInspectDownloadedBackup,
  uploadAndVerifyR2Backup,
  validateR2ObjectPath,
  type AwsCliInvocation,
  type R2BackupOptions,
  type R2ObjectOperations,
} from '../maintenance/r2-object-backup.mjs';

const accountId = '0123456789abcdef0123456789abcdef';
const bucket = 'insight-maintenance-backups';
const key = 'dry-run/2026-12-07/database.dump.enc';
const credentials = {
  accessKeyId: 'TESTACCESSKEY123',
  secretAccessKey: 'test-secret-access-key-which-is-long',
};
const magic = Buffer.from('INSR2B01', 'ascii');

async function withTempDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'insight-r2-object-test-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function encryptedFixture(directory: string, name = 'backup.enc'): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, Buffer.concat([magic, Buffer.alloc(12, 7), Buffer.from('ciphertext')]), {
    mode: 0o600,
  });
  await chmod(path, 0o600);
  return path;
}

function options(inputPath: string, overrides: Partial<R2BackupOptions> = {}): R2BackupOptions {
  return {
    accountId,
    bucket,
    key,
    inputPath,
    targetEnvironment: 'non-production',
    credentials,
    dryRun: false,
    ...overrides,
  };
}

test('R2 object path validates account, bucket, key traversal, and UTF-8 byte length', () => {
  assert.equal(
    validateR2ObjectPath(accountId, bucket, key),
    `https://${accountId}.r2.cloudflarestorage.com`
  );
  assert.throws(() => validateR2ObjectPath('bad-account', bucket, key), /account ID/i);
  assert.throws(() => validateR2ObjectPath(accountId, 'UPPERCASE', key), /bucket name/i);
  assert.throws(() => validateR2ObjectPath(accountId, bucket, '../backup.enc'), /unsafe/i);
  assert.throws(
    () => validateR2ObjectPath(accountId, bucket, 'a'.repeat(600) + '雪'.repeat(150)),
    /unsafe/i
  );
});

test('R2 single-PUT size validation enforces the 5 GiB minus 5 MiB maximum', () => {
  const maximumBytes = 5 * 1024 * 1024 * 1024 - 5 * 1024 * 1024;
  assert.doesNotThrow(() => assertR2SinglePutSize(maximumBytes));
  assert.throws(
    () => assertR2SinglePutSize(maximumBytes + 1),
    /5 GiB minus 5 MiB single-PUT safety limit/i
  );
});

test('R2 dry-run hashes only private encrypted files and never invokes transfer operations', async () => {
  await withTempDirectory(async (directory) => {
    const inputPath = await encryptedFixture(directory);
    let calls = 0;
    const operations: R2ObjectOperations = {
      putCreateOnly: async () => {
        calls += 1;
      },
      download: async () => {
        calls += 1;
      },
    };
    const result = await uploadAndVerifyR2Backup(
      options(inputPath, { dryRun: true, credentials: undefined, operations })
    );
    assert.equal(result.status, 'dry-run');
    assert.equal(result.bytes, (await lstat(inputPath)).size);
    assert.equal(
      result.sha256,
      createHash('sha256')
        .update(await readFile(inputPath))
        .digest('hex')
    );
    assert.equal(calls, 0);
  });
});

test('downloaded backup files are secured before inspection under a typical umask', async () => {
  await withTempDirectory(async (directory) => {
    const inputPath = await encryptedFixture(directory);
    const downloadedPath = join(directory, 'aws-output.enc');
    await copyFile(inputPath, downloadedPath);
    await chmod(downloadedPath, 0o644);
    const result = await secureAndInspectDownloadedBackup(downloadedPath);
    assert.equal(result.bytes, (await lstat(inputPath)).size);
    assert.equal(
      result.sha256,
      createHash('sha256')
        .update(await readFile(inputPath))
        .digest('hex')
    );
    assert.equal((await lstat(downloadedPath)).mode & 0o777, 0o600);
  });
});

test('R2 live transfer is fail-closed until a reviewed account and bucket are configured', async () => {
  await withTempDirectory(async (directory) => {
    const inputPath = await encryptedFixture(directory);
    let transferCalls = 0;
    const noTransfer: R2ObjectOperations = {
      putCreateOnly: async () => {
        transferCalls += 1;
      },
      download: async () => {
        transferCalls += 1;
      },
    };
    await assert.rejects(
      uploadAndVerifyR2Backup(options(inputPath, { operations: noTransfer })),
      /No reviewed non-production R2 account and bucket are configured/i
    );
    await assert.rejects(
      uploadAndVerifyR2Backup(
        options(inputPath, { targetEnvironment: 'production', operations: noTransfer })
      ),
      /MAINTENANCE_TARGET_ENV=non-production/i
    );
    const plaintext = join(directory, 'plain.dump');
    await writeFile(plaintext, Buffer.from('plain backup'), { mode: 0o600 });
    await assert.rejects(
      uploadAndVerifyR2Backup(options(plaintext, { dryRun: true })),
      /INSR2B01/i
    );
    assert.equal(transferCalls, 0);
  });
});

test('AWS CLI adapter uses the R2 endpoint, auto region, and conditional create without exposing secrets in argv', async () => {
  const invocations: AwsCliInvocation[] = [];
  const operations = createAwsCliR2Operations(async (invocation) => {
    invocations.push(invocation);
  });
  const request = {
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    region: 'auto' as const,
    bucket,
    key,
    filePath: '/tmp/encrypted-backup.enc',
    credentials,
    timeoutMs: 1000,
  };
  await operations.putCreateOnly(request);
  await operations.download({ ...request, filePath: '/tmp/verified-download.enc' });
  assert.equal(invocations.length, 2);
  const put = invocations[0];
  assert.ok(put.args.includes('--if-none-match'));
  assert.equal(put.args[put.args.indexOf('--if-none-match') + 1], '*');
  assert.equal(put.args[put.args.indexOf('--region') + 1], 'auto');
  assert.equal(put.args[put.args.indexOf('--endpoint-url') + 1], request.endpoint);
  for (const invocation of invocations) {
    assert.ok(!invocation.args.some((argument) => argument.includes(credentials.secretAccessKey)));
    assert.equal(invocation.environment.AWS_ACCESS_KEY_ID, credentials.accessKeyId);
    assert.equal(invocation.environment.AWS_SECRET_ACCESS_KEY, credentials.secretAccessKey);
    assert.equal(invocation.environment.AWS_EC2_METADATA_DISABLED, 'true');
    assert.equal(invocation.environment.AWS_MAX_ATTEMPTS, '1');
  }
});
