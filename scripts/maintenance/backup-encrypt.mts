import { createCipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const MAGIC = Buffer.from('INSR2B01', 'ascii');
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + IV_BYTES;

export function decodeBackupKey(encoded: string): Buffer {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) {
    throw new Error('BACKUP_ENCRYPTION_KEY_B64 must be canonical base64 for exactly 32 bytes');
  }
  const key = Buffer.from(encoded, 'base64');
  if (key.byteLength !== 32 || key.toString('base64') !== encoded) {
    throw new Error('BACKUP_ENCRYPTION_KEY_B64 must decode to exactly 32 bytes');
  }
  return key;
}

function requiredKey(value = process.env.BACKUP_ENCRYPTION_KEY_B64): Buffer {
  if (!value) throw new Error('Missing BACKUP_ENCRYPTION_KEY_B64');
  return decodeBackupKey(value);
}

async function createPrivateTempPath(outputPath: string): Promise<string> {
  const directory = dirname(resolve(outputPath));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return resolve(
    directory,
    `.${basename(outputPath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  );
}

async function publishWithoutOverwrite(tempPath: string, outputPath: string): Promise<void> {
  const destination = resolve(outputPath);
  await link(tempPath, destination);
  await unlink(tempPath);
}

export async function encryptBackupFile(
  inputPath: string,
  outputPath: string,
  encodedKey?: string
): Promise<void> {
  const source = resolve(inputPath);
  const destination = resolve(outputPath);
  if (source === destination) throw new Error('Input and output paths must differ');
  const sourceStat = await lstat(source);
  if (!sourceStat.isFile()) throw new Error('Backup input must be a regular file');
  if (sourceStat.size === 0) throw new Error('Backup input is empty');

  const tempPath = await createPrivateTempPath(destination);
  const key = requiredKey(encodedKey);

  try {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const header = Buffer.concat([MAGIC, iv]);
    const input = createReadStream(source);
    const output = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
    try {
      await new Promise<void>((resolveWrite, rejectWrite) => {
        output.write(header, (error?: Error | null) =>
          error ? rejectWrite(error) : resolveWrite()
        );
      });
      await pipeline(input, cipher, output);
      const file = await open(tempPath, 'a', 0o600);
      try {
        await file.write(cipher.getAuthTag());
        await file.sync();
      } finally {
        await file.close();
      }
      await publishWithoutOverwrite(tempPath, destination);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    } finally {
      input.destroy();
      output.destroy();
    }
  } finally {
    key.fill(0);
  }
}

async function main(): Promise<void> {
  const inputIndex = process.argv.indexOf('--input');
  const outputIndex = process.argv.indexOf('--output');
  const inputPath = inputIndex >= 0 ? process.argv[inputIndex + 1] : undefined;
  const outputPath = outputIndex >= 0 ? process.argv[outputIndex + 1] : undefined;
  if (!inputPath || !outputPath) throw new Error('Usage: --input <file> --output <encrypted-file>');
  await encryptBackupFile(inputPath, outputPath);
  console.log(`[backup-encrypt] encrypted ${basename(outputPath)} using AES-256-GCM`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(
      '[backup-encrypt] FAILED:',
      error instanceof Error ? error.message : String(error)
    );
    process.exitCode = 1;
  });
}
