import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';

const baseUrl = requiredUrl('SUPABASE_ARCHIVE_URL');
const serviceKey = requiredEnv('SUPABASE_ARCHIVE_SERVICE_ROLE_KEY');
const destination = process.env.ARCHIVE_BACKUP_PATH;
if (!destination) throw new Error('Missing ARCHIVE_BACKUP_PATH');

const chunkSchema = z.object({
  archive_id: z.number().int().positive().safe(),
  kind: z.enum(['price', 'hourly']),
  archive_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  provider: z.string().min(1),
  symbol: z.string().min(1),
  chain_id: z.number().int().nonnegative(),
  row_count: z.number().int().positive().max(100_000),
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
  payload: z.string().max(8_000_000),
});

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function requiredUrl(name: string): string {
  const value = requiredEnv(name).replace(/\/$/, '');
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:') throw new Error(`${name} must use HTTPS`);
  return value;
}

const gzip = createGzip({ level: 9 });
const output = createWriteStream(destination, { flags: 'wx', mode: 0o600 });
const completed = pipeline(gzip, output);
let cursor = 0;
let rowCount = 0;
try {
  for (;;) {
    const url = new URL('/rest/v1/snapshot_archive_exports', baseUrl);
    url.searchParams.set(
      'select',
      'archive_id,kind,archive_day,provider,symbol,chain_id,row_count,checksum,payload'
    );
    url.searchParams.set('order', 'archive_id.asc');
    url.searchParams.set('archive_id', `gt.${cursor}`);
    url.searchParams.set('limit', '100');
    const response = await fetch(url, {
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`Archive backup read failed with HTTP ${response.status}`);
    const parsed: unknown = await response.json();
    const rows = z.array(chunkSchema).parse(parsed);
    if (rows.length === 0) break;
    for (const row of rows) {
      if (row.archive_id <= cursor) throw new Error('Archive backup cursor did not advance');
      const digest = createHash('sha256').update(row.payload, 'utf8').digest('hex');
      const entries: unknown = JSON.parse(row.payload);
      if (digest !== row.checksum || !Array.isArray(entries) || entries.length !== row.row_count) {
        throw new Error(`Archive backup validation failed at archive ID ${row.archive_id}`);
      }
      const line = JSON.stringify(row) + '\n';
      if (!gzip.write(line)) await once(gzip, 'drain');
      cursor = row.archive_id;
      rowCount++;
    }
  }
  gzip.end();
  await completed;
} catch (error) {
  gzip.destroy(error as Error);
  output.destroy(error as Error);
  await completed.catch(() => undefined);
  throw error;
}

console.log(`Snapshot archive backup complete: ${rowCount} rows, last archive ID ${cursor}.`);
