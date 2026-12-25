import { execFile } from 'node:child_process';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const HOUR_MS = 3_600_000;
const LIMIT = 100;

type Row = Record<string, unknown>;
export type QueryResult = {
  success: boolean;
  results: Row[];
  meta?: { rows_read?: number; rows_written?: number; duration?: number };
};

export function windowStart(input: string | undefined, nowMs: number): string {
  const ms = input === undefined ? nowMs - 24 * HOUR_MS : Date.parse(input);
  if (!Number.isFinite(ms) || ms > nowMs || ms < nowMs - 168 * HOUR_MS) {
    throw new Error('Use a timestamp within the past 7 days');
  }
  return new Date(ms).toISOString();
}

export function reportQueries(start: string): string {
  if (new Date(start).toISOString() !== start) throw new Error('Invalid window');
  const receipt = (status: 'published' | 'failed' | 'started') =>
    `SELECT run_id, scheduled_for_utc, status, started_at_ms, finished_at_ms, error_code FROM feed_registry_run_receipts WHERE status = '${status}' AND scheduled_for_utc >= '${start}' ORDER BY scheduled_for_utc DESC LIMIT ${LIMIT + 1}`;
  return [
    "SELECT v.version, v.source_cutoff_utc, v.published_at_ms, v.provider_count, v.row_count, v.excluded_count FROM feed_registry_state s JOIN feed_registry_versions v ON v.registry_key = s.registry_key AND v.version = s.active_version WHERE s.registry_key = 'active-oracle-feeds'",
    receipt('published'),
    receipt('failed'),
    receipt('started'),
    'SELECT snapshot_hour FROM hourly_price_snapshots ORDER BY snapshot_hour DESC LIMIT 1',
    'SELECT timestamp_ms FROM price_records ORDER BY timestamp_ms DESC LIMIT 1',
    'SELECT provider_id, network_id, natural_key, sample_count, calculated_at_ms FROM feed_cadence_baselines ORDER BY provider_id, network_id, natural_key LIMIT 10',
  ].join(';');
}

export function summarize(results: QueryResult[], start: string, nowMs: number) {
  if (results.length !== 7 || results.some((r) => !r.success || !Array.isArray(r.results))) {
    throw new Error('Unexpected D1 response');
  }
  const receipts = (index: number) => ({
    countInReturnedRows: Math.min(LIMIT, results[index].results.length),
    truncated: results[index].results.length > LIMIT,
    latest: results[index].results[0] ?? null,
  });
  const ageSeconds = (value: unknown): number | null => {
    if (typeof value !== 'string') return null;
    const time = Date.parse(value);
    return Number.isFinite(time) && time <= nowMs ? Math.floor((nowMs - time) / 1000) : null;
  };
  // Two hours is an operational warning threshold for the hourly jobs.
  const registryAge = ageSeconds(results[1].results[0]?.scheduled_for_utc);
  const snapshotAge = ageSeconds(results[4].results[0]?.snapshot_hour);
  const warnings: string[] = [];
  if (registryAge === null || registryAge > 7200)
    warnings.push('No recent registry publication in window');
  if (snapshotAge === null || snapshotAge > 7200)
    warnings.push('Hourly snapshot is missing or delayed');
  if (results[2].results.length) warnings.push('Registry publication failures in window');
  if (results[3].results.length) warnings.push('Started registry runs require review');
  const notes: string[] = [];
  if (
    results[6].results.some((row) => typeof row.sample_count === 'number' && row.sample_count < 12)
  ) {
    notes.push(
      'Cadence sample includes keys below 12 observations; optional cadence evidence is insufficient.'
    );
  }
  return {
    asOfUtc: new Date(nowMs).toISOString(),
    diagnostics: {
      latestPublicationAgeSeconds: registryAge,
      latestSnapshotAgeSeconds: snapshotAge,
      warnings,
      notes,
    },
    windowStartUtc: start,
    registry: results[0].results[0] ?? null,
    receipts: { published: receipts(1), failed: receipts(2), started: receipts(3) },
    latestHourlySnapshot: results[4].results[0] ?? null,
    latestPriceRecord: results[5].results[0] ?? null,
    cadenceSample: results[6].results,
    cadenceSampleNote: 'First 10 keys only, not a population estimate.',
    queryUsage: results.map((r) => ({
      rowsRead: r.meta?.rows_read ?? null,
      rowsWritten: r.meta?.rows_written ?? null,
      durationMs: r.meta?.duration ?? null,
    })),
  };
}

async function localProxyAvailable(): Promise<boolean> {
  return new Promise((resolveAvailable) => {
    const socket = connect(7890, '127.0.0.1');
    const done = (available: boolean) => {
      socket.destroy();
      resolveAvailable(available);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once('error', () => done(false));
    socket.once('connect', () => done(true));
  });
}

async function queryD1(sql: string): Promise<QueryResult[]> {
  const direct: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(direct)) {
    if (/^(https?|all)_proxy$/i.test(key)) delete direct[key];
  }
  const args = [
    resolve('node_modules/.bin/wrangler'),
    'd1',
    'execute',
    'insight-timeseries',
    '--config',
    'wrangler.d1-feed-registry.jsonc',
    '--remote',
    '--json',
    '--command',
    sql,
  ];
  const run = (env: NodeJS.ProcessEnv) =>
    execute(args[0], args.slice(1), {
      env,
      timeout: 60_000,
      maxBuffer: 1_048_576,
    });
  let output: { stdout: string; stderr: string };
  try {
    output = await run(direct);
  } catch {
    if (!(await localProxyAvailable())) throw new Error('D1 read failed');
    const proxy = 'http://127.0.0.1:7890';
    try {
      output = await run({ ...direct, HTTPS_PROXY: proxy, HTTP_PROXY: proxy });
    } catch {
      throw new Error('D1 read failed with local proxy');
    }
  }
  const parsed: unknown = JSON.parse(output.stdout);
  if (!Array.isArray(parsed)) throw new Error('Unexpected D1 response');
  return parsed as QueryResult[];
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(
      'Usage: node --import tsx scripts/feed-acceptance-report.mts [--since ISO_TIMESTAMP]'
    );
    return;
  }
  if (args.length && (args.length !== 2 || args[0] !== '--since')) {
    throw new Error('Expected --since ISO_TIMESTAMP');
  }
  const now = Date.now();
  const start = windowStart(args[1], now);
  const results = await queryD1(reportQueries(start));
  console.log(JSON.stringify(summarize(results, start, now), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error('Feed acceptance report failed. Check the time window and D1 read access.');
    process.exitCode = 1;
  });
}
