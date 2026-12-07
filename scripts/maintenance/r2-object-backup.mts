import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ENCRYPTED_BACKUP_MAGIC = Buffer.from('INSR2B01', 'ascii');
const MAX_SINGLE_PUT_BYTES = 5 * 1024 * 1024 * 1024 - 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

interface TrustedNonProductionR2Target {
  readonly accountId: string;
  readonly bucket: string;
}

// Keep empty until the approved non-production account and bucket are independently verified.
const TRUSTED_NON_PRODUCTION_R2_TARGETS: readonly TrustedNonProductionR2Target[] = Object.freeze(
  []
);

export interface R2Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export interface R2ObjectRequest {
  readonly endpoint: string;
  readonly region: 'auto';
  readonly bucket: string;
  readonly key: string;
  readonly filePath: string;
  readonly credentials: R2Credentials;
  readonly timeoutMs: number;
}

export interface R2ObjectOperations {
  putCreateOnly(request: R2ObjectRequest): Promise<void>;
  download(request: R2ObjectRequest): Promise<void>;
}

export interface R2BackupOptions {
  readonly targetEnvironment?: string;
  readonly accountId: string;
  readonly bucket: string;
  readonly key: string;
  readonly inputPath: string;
  readonly outputPath?: string;
  readonly credentials?: R2Credentials;
  readonly expectedSha256?: string;
  readonly dryRun?: boolean;
  readonly timeoutMs?: number;
  readonly operations?: R2ObjectOperations;
}

export interface R2BackupResult {
  readonly status: 'dry-run' | 'verified';
  readonly accountId: string;
  readonly bucket: string;
  readonly key: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly verifiedDownload?: string;
}

export interface AwsCliInvocation {
  readonly args: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly command?: string;
}

export type AwsCliRunner = (invocation: AwsCliInvocation) => Promise<void>;

export function validateR2ObjectPath(accountId: string, bucket: string, key: string): string {
  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    throw new Error('R2 account ID must be a 32-character hexadecimal identifier');
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(bucket)) {
    throw new Error('R2 bucket name must be 3 to 63 lowercase letters, digits, or hyphens');
  }
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    Buffer.byteLength(key, 'utf8') > 1024 ||
    key.startsWith('/') ||
    key.endsWith('/') ||
    key.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(key) ||
    key.split('/').some((segment) => segment.length === 0 || segment === '.' || segment === '..')
  ) {
    throw new Error('R2 object key contains an empty, unsafe, or oversized path segment');
  }
  return `https://${accountId.toLowerCase()}.r2.cloudflarestorage.com`;
}

export function assertR2SinglePutSize(bytes: number): void {
  if (bytes > MAX_SINGLE_PUT_BYTES) {
    throw new Error('Encrypted backup exceeds the 5 GiB minus 5 MiB single-PUT safety limit');
  }
}

export async function uploadAndVerifyR2Backup(options: R2BackupOptions): Promise<R2BackupResult> {
  const endpoint = validateR2ObjectPath(options.accountId, options.bucket, options.key);
  const dryRun = options.dryRun ?? true;
  let credentials: R2Credentials | undefined;
  if (!dryRun) {
    if (options.targetEnvironment !== 'non-production') {
      throw new Error('R2 backup execution requires MAINTENANCE_TARGET_ENV=non-production');
    }
    if (
      !TRUSTED_NON_PRODUCTION_R2_TARGETS.some(
        (target) =>
          target.accountId === options.accountId.toLowerCase() && target.bucket === options.bucket
      )
    ) {
      throw new Error(
        'No reviewed non-production R2 account and bucket are configured; live execution is fail-closed'
      );
    }
    credentials = validateCredentials(options.credentials);
  }
  const inputPath = resolve(options.inputPath);
  const source = await inspectEncryptedBackup(inputPath);
  assertR2SinglePutSize(source.bytes);
  if (options.expectedSha256 !== undefined) {
    assertSha256(options.expectedSha256);
    if (source.sha256 !== options.expectedSha256) {
      throw new Error('Local encrypted backup does not match the expected SHA-256');
    }
  }

  if (dryRun) {
    return Object.freeze({
      status: 'dry-run',
      accountId: options.accountId.toLowerCase(),
      bucket: options.bucket,
      key: options.key,
      sha256: source.sha256,
      bytes: source.bytes,
    });
  }
  if (!credentials) throw new Error('R2 transfer credentials are unavailable');
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > DEFAULT_TIMEOUT_MS) {
    throw new Error('R2 operation timeout must be between 1 second and 30 minutes');
  }
  const operations = options.operations ?? createAwsCliR2Operations();
  const outputPath = options.outputPath
    ? resolve(options.outputPath)
    : resolve(dirname(inputPath), `${basename(inputPath)}.verified-download`);
  if (options.outputPath !== undefined && options.outputPath.trim() !== options.outputPath) {
    throw new Error('R2 download output path is invalid');
  }
  if (options.outputPath !== undefined && options.outputPath.length === 0) {
    throw new Error('R2 download output path is invalid');
  }
  await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
  await assertDestinationDoesNotExist(outputPath);

  const request: R2ObjectRequest = Object.freeze({
    endpoint,
    region: 'auto',
    bucket: options.bucket,
    key: options.key,
    filePath: inputPath,
    credentials,
    timeoutMs,
  });
  await operations.putCreateOnly(request);

  const downloadDirectory = await mkdtemp(join(dirname(outputPath), '.insight-r2-download-'));
  await chmod(downloadDirectory, 0o700);
  const downloadedPath = join(downloadDirectory, 'backup.enc');
  try {
    await operations.download({ ...request, filePath: downloadedPath });
    const downloaded = await secureAndInspectDownloadedBackup(downloadedPath);
    if (downloaded.sha256 !== source.sha256 || downloaded.bytes !== source.bytes) {
      throw new Error(
        'R2 object was uploaded, but the downloaded object failed SHA-256 verification; preserve it for review'
      );
    }
    await link(downloadedPath, outputPath);
    return Object.freeze({
      status: 'verified',
      accountId: options.accountId.toLowerCase(),
      bucket: options.bucket,
      key: options.key,
      sha256: source.sha256,
      bytes: source.bytes,
      verifiedDownload: basename(outputPath),
    });
  } finally {
    await rm(downloadDirectory, { recursive: true, force: true });
  }
}

export async function secureAndInspectDownloadedBackup(
  path: string
): Promise<{ readonly sha256: string; readonly bytes: number }> {
  const downloadedFile = await lstat(path);
  if (!downloadedFile.isFile()) {
    throw new Error('R2 download must be a regular encrypted backup file');
  }
  await chmod(path, 0o600);
  return await inspectEncryptedBackup(path);
}

export function createAwsCliR2Operations(runner: AwsCliRunner = runAwsCli): R2ObjectOperations {
  return Object.freeze({
    async putCreateOnly(request: R2ObjectRequest): Promise<void> {
      const environment = awsEnvironment(request.credentials);
      await runner({
        args: [
          's3api',
          'put-object',
          '--bucket',
          request.bucket,
          '--key',
          request.key,
          '--body',
          request.filePath,
          '--endpoint-url',
          request.endpoint,
          '--region',
          request.region,
          '--if-none-match',
          '*',
          '--content-type',
          'application/octet-stream',
          '--no-cli-pager',
        ],
        environment,
        timeoutMs: request.timeoutMs,
      });
    },
    async download(request: R2ObjectRequest): Promise<void> {
      const environment = awsEnvironment(request.credentials);
      await runner({
        args: [
          's3api',
          'get-object',
          '--bucket',
          request.bucket,
          '--key',
          request.key,
          '--endpoint-url',
          request.endpoint,
          '--region',
          request.region,
          request.filePath,
          '--no-cli-pager',
        ],
        environment,
        timeoutMs: request.timeoutMs,
      });
    },
  });
}

async function inspectEncryptedBackup(path: string): Promise<{ sha256: string; bytes: number }> {
  const file = await lstat(path);
  if (!file.isFile() || file.size <= ENCRYPTED_BACKUP_MAGIC.byteLength) {
    throw new Error('R2 input must be a non-empty regular encrypted backup file');
  }
  if ((file.mode & 0o077) !== 0) {
    throw new Error('Encrypted backup files must not be accessible by group or other users');
  }
  const stream = createReadStream(path, { start: 0, end: ENCRYPTED_BACKUP_MAGIC.length - 1 });
  let header: Buffer<ArrayBufferLike> | undefined;
  for await (const chunk of stream) {
    header = Buffer.from(chunk);
  }
  if (!header?.equals(ENCRYPTED_BACKUP_MAGIC)) {
    throw new Error('R2 input is not an INSR2B01 encrypted backup');
  }

  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { sha256: hash.digest('hex'), bytes: file.size };
}

function validateCredentials(credentials: R2Credentials | undefined): R2Credentials {
  if (
    !credentials ||
    typeof credentials.accessKeyId !== 'string' ||
    credentials.accessKeyId.length < 8 ||
    typeof credentials.secretAccessKey !== 'string' ||
    credentials.secretAccessKey.length < 16 ||
    /[\r\n]/.test(credentials.accessKeyId) ||
    /[\r\n]/.test(credentials.secretAccessKey)
  ) {
    throw new Error(
      'Missing or invalid MAINTENANCE_R2_ACCESS_KEY_ID / MAINTENANCE_R2_SECRET_ACCESS_KEY'
    );
  }
  return credentials;
}

function awsEnvironment(credentials: R2Credentials): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? tmpdir(),
    AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
    AWS_DEFAULT_REGION: 'auto',
    AWS_REGION: 'auto',
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_RETRY_MODE: 'standard',
    AWS_MAX_ATTEMPTS: '1',
  };
}

async function runAwsCli(invocation: AwsCliInvocation): Promise<void> {
  await new Promise<void>((resolveRun, rejectRun) => {
    const child = spawn(invocation.command ?? 'aws', [...invocation.args], {
      env: invocation.environment,
      stdio: 'ignore',
    });
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
    }, invocation.timeoutMs);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      if (error) rejectRun(error);
      else resolveRun();
    };
    child.once('error', () => finish(new Error('Unable to start the AWS CLI')));
    child.once('close', (code, signal) => {
      if (timedOut || signal !== null) {
        finish(new Error('R2 operation exceeded its time limit or was interrupted'));
      } else if (code !== 0) {
        finish(new Error(`R2 operation failed with AWS CLI status ${String(code)}`));
      } else {
        finish();
      }
    });
  });
}

async function assertDestinationDoesNotExist(path: string): Promise<void> {
  try {
    await lstat(path);
    throw new Error('Verified R2 download already exists; refusing to overwrite it');
  } catch (error) {
    if (error instanceof Error && error.message.includes('already exists')) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Verified R2 download path is not available');
    }
  }
}

function assertSha256(value: string): void {
  if (!/^[a-f0-9]{64}$/.test(value)) {
    throw new Error('Expected SHA-256 must be 64 lowercase hexadecimal characters');
  }
}

function readFlag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

async function main(): Promise<void> {
  const accountId = process.env.MAINTENANCE_R2_ACCOUNT_ID ?? '';
  const bucket = process.env.MAINTENANCE_R2_BUCKET ?? '';
  const inputPath = readFlag('--input');
  const key = readFlag('--key');
  if (!inputPath || !key || !accountId || !bucket) {
    throw new Error(
      'Usage: MAINTENANCE_R2_ACCOUNT_ID=... MAINTENANCE_R2_BUCKET=... --input <file.enc> --key <object-key> [--execute-non-production]'
    );
  }
  const execute = process.argv.includes('--execute-non-production');
  const credentials = execute
    ? {
        accessKeyId: process.env.MAINTENANCE_R2_ACCESS_KEY_ID ?? '',
        secretAccessKey: process.env.MAINTENANCE_R2_SECRET_ACCESS_KEY ?? '',
      }
    : undefined;
  const result = await uploadAndVerifyR2Backup({
    accountId,
    bucket,
    key,
    inputPath,
    outputPath: readFlag('--download-to'),
    targetEnvironment: process.env.MAINTENANCE_TARGET_ENV,
    credentials,
    dryRun: !execute,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(
      '[r2-object-backup] FAILED:',
      error instanceof Error ? error.message : 'unknown error'
    );
    process.exitCode = 1;
  });
}
