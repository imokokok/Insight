import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DATABASE_ID = '393f8622-5292-4709-98f8-300e19502fb2';
export const MIN_PUBLICATION_AGE_MS = 55 * 60_000;
const QUERY = `SELECT v.published_at_ms FROM feed_registry_state s
  JOIN feed_registry_versions v ON v.registry_key = s.registry_key AND v.version = s.active_version
  WHERE s.registry_key = 'active-oracle-feeds'`;

export function publicationDue(nowMs: number, publishedAtMs: number | null): boolean {
  if (
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0 ||
    (publishedAtMs !== null &&
      (!Number.isSafeInteger(publishedAtMs) || publishedAtMs < 0 || publishedAtMs > nowMs))
  ) {
    throw new Error('Invalid publication time');
  }
  return publishedAtMs === null || nowMs - publishedAtMs >= MIN_PUBLICATION_AGE_MS;
}

export function publicationTime(response: unknown): number | null {
  if (!response || typeof response !== 'object') throw new Error('Invalid D1 response');
  const data = response as { success?: unknown; result?: unknown };
  if (data.success !== true || !Array.isArray(data.result) || data.result.length !== 1) {
    throw new Error('Invalid D1 response');
  }
  const item = data.result[0] as { success?: unknown; results?: unknown } | null;
  if (!item || item.success !== true || !Array.isArray(item.results) || item.results.length > 1) {
    throw new Error('Invalid D1 response');
  }
  if (item.results.length === 0) return null;
  const timestamp = item.results[0]?.published_at_ms;
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('Invalid D1 timestamp');
  return timestamp as number;
}

async function main(): Promise<void> {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_API_TOKEN: token,
    GITHUB_OUTPUT: output,
  } = process.env;
  if (!account || !/^[a-f0-9]{32}$/i.test(account) || !token || !output) {
    throw new Error('Missing publication check configuration');
  }
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${DATABASE_ID}/query`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: QUERY }),
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!response.ok) throw new Error('D1 publication check failed');
  const due = publicationDue(Date.now(), publicationTime(await response.json()));
  await appendFile(output, 'publish=' + due + '\n');
  console.log(due ? 'Registry publication is due.' : 'Registry publication is still recent.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error('Registry publication age check failed; publication was not attempted.');
    process.exitCode = 1;
  });
}
