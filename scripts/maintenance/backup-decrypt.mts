import { createDecipheriv, randomBytes, type DecipherGCM } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

import { decodeBackupKey } from './backup-encrypt.mjs';

const MAGIC = Buffer.from('INSR2B01', 'ascii');
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + IV_BYTES;

class AuthenticatedDecryptTransform extends Transform {
  private tail: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  constructor(private readonly decipher: DecipherGCM) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    const data = this.tail.length > 0 ? Buffer.concat([this.tail, chunk]) : chunk;
    if (data.length <= AUTH_TAG_BYTES) {
      this.tail = data;
      callback();
      return;
    }

    const ciphertextLength = data.length - AUTH_TAG_BYTES;
    this.tail = Buffer.alloc(AUTH_TAG_BYTES);
    data.copy(this.tail, 0, ciphertextLength);
    try {
      const plaintext = this.decipher.update(data.subarray(0, ciphertextLength));
      if (plaintext.length > 0) this.push(plaintext);
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : new Error('Unable to decrypt backup'));
    }
  }

  override _flush(callback: TransformCallback): void {
    if (this.tail.length !== AUTH_TAG_BYTES) {
      callback(new Error('Encrypted backup is truncated or has no authentication tag'));
      return;
    }
    try {
      this.decipher.setAuthTag(this.tail);
      const final = this.decipher.final();
      if (final.length > 0) this.push(final);
      callback();
    } catch {
      callback(new Error('Backup authentication failed; plaintext was not published'));
    }
  }
}

async function publishWithoutOverwrite(tempPath: string, outputPath: string): Promise<void> {
  await link(tempPath, resolve(outputPath));
  await unlink(tempPath);
}

export async function decryptBackupFile(
  inputPath: string,
  outputPath: string,
  encodedKey = process.env.BACKUP_ENCRYPTION_KEY_B64
): Promise<void> {
  if (!encodedKey) throw new Error('Missing BACKUP_ENCRYPTION_KEY_B64');
  const source = resolve(inputPath);
  const destination = resolve(outputPath);
  if (source === destination) throw new Error('Input and output paths must differ');
  const sourceStat = await lstat(source);
  if (!sourceStat.isFile()) throw new Error('Encrypted backup input must be a regular file');
  if (sourceStat.size <= HEADER_BYTES + AUTH_TAG_BYTES)
    throw new Error('Encrypted backup is truncated');

  const headerFile = await open(source, 'r');
  let header: Buffer;
  try {
    header = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await headerFile.read(header, 0, HEADER_BYTES, 0);
    if (bytesRead !== HEADER_BYTES || !header.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new Error('Unsupported or invalid encrypted backup format');
    }
  } finally {
    await headerFile.close();
  }

  const key = decodeBackupKey(encodedKey);
  try {
    const iv = header.subarray(MAGIC.length);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    const tempPath = resolve(
      dirname(destination),
      `.${basename(destination)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    );
    const decryptor = new AuthenticatedDecryptTransform(decipher);
    try {
      await pipeline(
        createReadStream(source, { start: HEADER_BYTES }),
        decryptor,
        createWriteStream(tempPath, { flags: 'wx', mode: 0o600 })
      );
      const output = await open(tempPath, 'r+');
      try {
        await output.sync();
      } finally {
        await output.close();
      }
      await publishWithoutOverwrite(tempPath, destination);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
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
  if (!inputPath || !outputPath)
    throw new Error('Usage: --input <encrypted-file> --output <restored-file>');
  await decryptBackupFile(inputPath, outputPath);
  console.log(`[backup-decrypt] authenticated and restored ${basename(outputPath)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(
      '[backup-decrypt] FAILED:',
      error instanceof Error ? error.message : String(error)
    );
    process.exitCode = 1;
  });
}
