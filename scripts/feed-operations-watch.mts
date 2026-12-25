import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DATABASE_ID = '393f8622-5292-4709-98f8-300e19502fb2';
const QUERY = `SELECT v.published_at_ms, v.source_cutoff_utc,
  (SELECT snapshot_hour FROM hourly_price_snapshots ORDER BY snapshot_hour DESC LIMIT 1) AS snapshot_hour
  FROM feed_registry_state s JOIN feed_registry_versions v
    ON v.registry_key = s.registry_key AND v.version = s.active_version
  WHERE s.registry_key = 'active-oracle-feeds'`;

export function feedHealth(response: unknown, nowMs: number) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !response || typeof response !== 'object')
    throw new Error('Invalid health response');
  const data = response as { success?: unknown; result?: unknown };
  if (data.success !== true || !Array.isArray(data.result) || data.result.length !== 1)
    throw new Error('Invalid health response');
  const result = data.result[0] as { success?: unknown; results?: unknown } | null;
  if (
    !result ||
    result.success !== true ||
    !Array.isArray(result.results) ||
    result.results.length > 1
  )
    throw new Error('Invalid health response');
  const row = result.results[0] as
    | { published_at_ms?: unknown; source_cutoff_utc?: unknown; snapshot_hour?: unknown }
    | undefined;
  const published = row?.published_at_ms;
  const snapshot = typeof row?.snapshot_hour === 'string' ? Date.parse(row.snapshot_hour) : null;
  const age = (value: unknown): number | null => {
    if (value == null) return null;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > nowMs)
      throw new Error('Invalid health timestamp');
    return Math.floor((nowMs - value) / 1000);
  };
  const sourceCutoff =
    typeof row?.source_cutoff_utc === 'string' ? Date.parse(row.source_cutoff_utc) : null;
  const publicationAgeSeconds = age(published);
  const sourceAgeSeconds = age(sourceCutoff);
  const snapshotAgeSeconds = age(snapshot);
  const registryStale =
    publicationAgeSeconds === null ||
    publicationAgeSeconds > 7200 ||
    sourceAgeSeconds === null ||
    sourceAgeSeconds > 7200;
  const snapshotStale = snapshotAgeSeconds === null || snapshotAgeSeconds > 10800;
  return {
    status: registryStale || snapshotStale ? 'stale' : 'healthy',
    publicationAgeSeconds,
    sourceAgeSeconds,
    snapshotAgeSeconds,
    registryStale,
    snapshotStale,
  };
}

async function main() {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_API_TOKEN: token,
    GITHUB_OUTPUT: output,
  } = process.env;
  if (!account || !/^[a-f0-9]{32}$/i.test(account) || !token || !output)
    throw new Error('Missing configuration');
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${DATABASE_ID}/query`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: QUERY }),
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!response.ok) throw new Error('D1 check failed');
  const health = feedHealth(await response.json(), Date.now());
  await appendFile(output, 'status=' + health.status + '\n');
  console.log(JSON.stringify(health));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error('Feed health could not be determined.');
    process.exitCode = 1;
  });
}
