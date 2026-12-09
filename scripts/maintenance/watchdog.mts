import { createClient } from '@libsql/client';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const MAX_SLOT_ROWS = 1000;
const DEFAULT_WINDOW_HOURS = 48;
const QUERY_TIMEOUT_MS = 10_000;

export interface SlotContinuity {
  status: 'healthy' | 'degraded' | 'unknown';
  source: 'Turso snapshot_slots.slot_ms primary key';
  windowHours: number;
  expectedIntervalMs: number | null;
  sampledRows: number | null;
  expectedSlots: number | null;
  missingSlots: number[] | null;
  newestSlotMs: number | null;
  reason?: string;
}

export interface ProviderMetric {
  provider: string;
  status: 'unknown' | 'observed';
  metric: string;
  value: number | null;
  quota: number | null;
  percent: number | null;
  observedAt: string | null;
  source: string;
  reason: string;
}

export interface WatchdogReport {
  generatedAt: string;
  status: 'blocked' | 'degraded' | 'healthy';
  slotContinuity: SlotContinuity;
  quotas: ProviderMetric[];
  resourceBounds: string[];
}

function positiveInteger(value: string | undefined, fallback?: number): number | undefined {
  if (value === undefined || value.trim() === '') return fallback;
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function nonNegativeInteger(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '' || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function assessSlotContinuity(
  slotsDescending: number[],
  nowMs: number,
  intervalMs: number,
  windowHours = DEFAULT_WINDOW_HOURS
): SlotContinuity {
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs <= 0 ||
    !Number.isSafeInteger(windowHours) ||
    windowHours < 1 ||
    windowHours > 72
  ) {
    return {
      status: 'unknown',
      source: 'Turso snapshot_slots.slot_ms primary key',
      windowHours,
      expectedIntervalMs: null,
      sampledRows: null,
      expectedSlots: null,
      missingSlots: null,
      newestSlotMs: null,
      reason: 'Invalid or unbounded slot interval/window configuration.',
    };
  }
  if (slotsDescending.length === 0) {
    return {
      status: 'degraded',
      source: 'Turso snapshot_slots.slot_ms primary key',
      windowHours,
      expectedIntervalMs: intervalMs,
      sampledRows: 0,
      expectedSlots: null,
      missingSlots: null,
      newestSlotMs: null,
      reason: 'No snapshot slots were returned for the configured window.',
    };
  }

  const uniqueSlots = [...new Set(slotsDescending.filter(Number.isSafeInteger))].sort(
    (a, b) => b - a
  );
  if (uniqueSlots.length !== slotsDescending.length || uniqueSlots.length > MAX_SLOT_ROWS) {
    return {
      status: 'unknown',
      source: 'Turso snapshot_slots.slot_ms primary key',
      windowHours,
      expectedIntervalMs: intervalMs,
      sampledRows: slotsDescending.length,
      expectedSlots: null,
      missingSlots: null,
      newestSlotMs: uniqueSlots[0] ?? null,
      reason: 'The slot sample contains invalid, duplicate, or over-cap values.',
    };
  }

  const windowMs = windowHours * 60 * 60 * 1000;
  const lastDueSlot = Math.floor(nowMs / intervalMs) * intervalMs - intervalMs;
  const firstExpectedSlot = Math.ceil((lastDueSlot - windowMs) / intervalMs) * intervalMs;
  const expected: number[] = [];
  for (let slot = firstExpectedSlot; slot <= lastDueSlot; slot += intervalMs) expected.push(slot);
  if (expected.length > MAX_SLOT_ROWS) {
    return {
      status: 'unknown',
      source: 'Turso snapshot_slots.slot_ms primary key',
      windowHours,
      expectedIntervalMs: intervalMs,
      sampledRows: uniqueSlots.length,
      expectedSlots: expected.length,
      missingSlots: null,
      newestSlotMs: uniqueSlots[0] ?? null,
      reason: `Expected slot count exceeds hard limit ${MAX_SLOT_ROWS}.`,
    };
  }

  const available = new Set(uniqueSlots);
  const missingSlots = expected.filter((slot) => !available.has(slot));
  const newestSlotMs = uniqueSlots[0];
  const stale = lastDueSlot - newestSlotMs > intervalMs;
  return {
    status: missingSlots.length > 0 || stale ? 'degraded' : 'healthy',
    source: 'Turso snapshot_slots.slot_ms primary key',
    windowHours,
    expectedIntervalMs: intervalMs,
    sampledRows: uniqueSlots.length,
    expectedSlots: expected.length,
    missingSlots,
    newestSlotMs,
    reason: stale ? 'Newest stored slot is more than one expected interval behind.' : undefined,
  };
}

function unknownMetric(
  provider: string,
  metric: string,
  source: string,
  reason: string
): ProviderMetric {
  return {
    provider,
    status: 'unknown',
    metric,
    value: null,
    quota: null,
    percent: null,
    observedAt: null,
    source,
    reason,
  };
}

function configuredMetric(
  env: NodeJS.ProcessEnv,
  provider: string,
  metric: string,
  source: string,
  valueName: string,
  limitName: string,
  nowMs: number
): ProviderMetric {
  const observedAt = env[`${valueName}_OBSERVED_AT`];
  const value = nonNegativeInteger(env[valueName]);
  const quota = positiveInteger(env[limitName]);
  if (
    value === undefined ||
    !observedAt ||
    !Number.isFinite(Date.parse(observedAt)) ||
    quota === undefined
  ) {
    return unknownMetric(
      provider,
      metric,
      source,
      `Missing or invalid usage snapshot value, timestamp, or quota: ${valueName}, ${valueName}_OBSERVED_AT, ${limitName}.`
    );
  }
  const observedAtMs = Date.parse(observedAt);
  if (observedAtMs > nowMs + 5 * 60 * 1000 || nowMs - observedAtMs > 26 * 60 * 60 * 1000) {
    return unknownMetric(
      provider,
      metric,
      source,
      `Usage snapshot is outside the 26-hour freshness window: ${valueName}_OBSERVED_AT.`
    );
  }
  return {
    provider,
    status: 'observed',
    metric,
    value,
    quota,
    percent: (value / quota) * 100,
    observedAt,
    source,
    reason:
      'Read-only provider usage snapshot supplied; the script did not call the provider usage API.',
  };
}

function quotaMetrics(env: NodeJS.ProcessEnv, nowMs: number): ProviderMetric[] {
  return [
    configuredMetric(
      env,
      'Turso',
      'rows read this billing period',
      'Turso CLI `turso db inspect <database>` read-only snapshot',
      'TURSO_ROWS_READ',
      'TURSO_ROWS_READ_LIMIT',
      nowMs
    ),
    configuredMetric(
      env,
      'Turso',
      'rows written this billing period',
      'Turso CLI `turso db inspect <database>` read-only snapshot',
      'TURSO_ROWS_WRITTEN',
      'TURSO_ROWS_WRITTEN_LIMIT',
      nowMs
    ),
    configuredMetric(
      env,
      'Supabase',
      'database egress bytes this billing period',
      'Supabase organization Usage read-only snapshot (dashboard/export; API request counts are not byte egress)',
      'SUPABASE_EGRESS_BYTES',
      'SUPABASE_EGRESS_BYTES_LIMIT',
      nowMs
    ),
    configuredMetric(
      env,
      'Neon',
      'compute unit seconds this billing period',
      'Neon consumption history API read-only snapshot',
      'NEON_COMPUTE_UNIT_SECONDS',
      'NEON_COMPUTE_UNIT_SECONDS_LIMIT',
      nowMs
    ),
    configuredMetric(
      env,
      'Neon',
      'public network transfer bytes this billing period',
      'Neon consumption history API read-only snapshot',
      'NEON_PUBLIC_NETWORK_TRANSFER_BYTES',
      'NEON_PUBLIC_NETWORK_TRANSFER_BYTES_LIMIT',
      nowMs
    ),
    configuredMetric(
      env,
      'Cloudflare Workers',
      'requests this UTC day',
      'Cloudflare Analytics GraphQL read-only snapshot',
      'CLOUDFLARE_WORKER_REQUESTS',
      'CLOUDFLARE_WORKER_REQUESTS_LIMIT',
      nowMs
    ),
    configuredMetric(
      env,
      'Cloudflare Durable Objects',
      'requests this UTC day',
      'Cloudflare Analytics GraphQL read-only snapshot',
      'CLOUDFLARE_DO_REQUESTS',
      'CLOUDFLARE_DO_REQUESTS_LIMIT',
      nowMs
    ),
    configuredMetric(
      env,
      'Cloudflare Durable Objects',
      'compute GB-seconds this UTC day',
      'Cloudflare Analytics GraphQL read-only snapshot',
      'CLOUDFLARE_DO_GB_SECONDS',
      'CLOUDFLARE_DO_GB_SECONDS_LIMIT',
      nowMs
    ),
    configuredMetric(
      env,
      'Neon',
      'project storage bytes',
      'Neon project storage read-only usage snapshot',
      'NEON_STORAGE_BYTES',
      'NEON_STORAGE_BYTES_LIMIT',
      nowMs
    ),
    configuredMetric(
      env,
      'API key audit',
      'request events in the 90-day audit window',
      'Read-only API request-volume snapshot; not raw per-request audit evidence',
      'API_KEY_USAGE_REQUESTS_90D',
      'API_KEY_USAGE_REQUESTS_90D_LIMIT',
      nowMs
    ),
  ];
}

async function readSlots(env: NodeJS.ProcessEnv, nowMs: number): Promise<SlotContinuity> {
  const url = env.TURSO_OPS_DATABASE_URL;
  const authToken = env.TURSO_OPS_AUTH_TOKEN;
  const interval = positiveInteger(env.SNAPSHOT_SLOT_INTERVAL_MS);
  const windowHours = positiveInteger(env.WATCHDOG_SLOT_WINDOW_HOURS, DEFAULT_WINDOW_HOURS);
  const base = {
    source: 'Turso snapshot_slots.slot_ms primary key' as const,
    windowHours: windowHours ?? DEFAULT_WINDOW_HOURS,
    expectedIntervalMs: interval ?? null,
    sampledRows: null,
    expectedSlots: null,
    missingSlots: null,
    newestSlotMs: null,
  };
  if (
    !url ||
    !authToken ||
    interval === undefined ||
    windowHours === undefined ||
    windowHours > 72
  ) {
    return {
      ...base,
      status: 'unknown',
      reason:
        'TURSO_OPS_DATABASE_URL, TURSO_OPS_AUTH_TOKEN, and a bounded SNAPSHOT_SLOT_INTERVAL_MS are required.',
    };
  }

  const expectedLimit = Math.ceil((windowHours * 60 * 60 * 1000) / interval) + 2;
  if (expectedLimit > MAX_SLOT_ROWS) {
    return {
      ...base,
      status: 'unknown',
      reason: `Configured slot sample would exceed hard limit ${MAX_SLOT_ROWS}.`,
    };
  }

  const lastDueSlot = Math.floor(nowMs / interval) * interval - interval;
  const firstExpectedSlot =
    Math.ceil((lastDueSlot - windowHours * 60 * 60 * 1000) / interval) * interval;
  const client = createClient({ url, authToken, timeout: QUERY_TIMEOUT_MS });
  try {
    const result = await client.execute({
      sql: 'SELECT slot_ms FROM snapshot_slots WHERE slot_ms >= ? AND slot_ms <= ? ORDER BY slot_ms DESC LIMIT ?',
      args: [firstExpectedSlot, lastDueSlot, expectedLimit],
    });
    const slots = result.rows.map((row) => Number(row.slot_ms));
    if (slots.some((slot) => !Number.isSafeInteger(slot))) {
      return {
        ...base,
        status: 'unknown',
        sampledRows: result.rows.length,
        reason: 'Turso returned a non-integer slot_ms value.',
      };
    }
    return assessSlotContinuity(slots, nowMs, interval, windowHours);
  } catch (error) {
    return {
      ...base,
      status: 'unknown',
      reason: `Turso slot read failed (${error instanceof Error ? error.name : 'unknown error'}).`,
    };
  } finally {
    await client.close();
  }
}

export async function buildWatchdogReport(
  env: NodeJS.ProcessEnv,
  now = new Date()
): Promise<WatchdogReport> {
  const slotContinuity = await readSlots(env, now.getTime());
  const quotas = quotaMetrics(env, now.getTime());
  const missingQuotaCount = quotas.filter(
    (metric) => metric.status === 'unknown' || metric.quota === null
  ).length;
  const status =
    slotContinuity.status === 'degraded'
      ? 'degraded'
      : slotContinuity.status === 'unknown' || missingQuotaCount > 0
        ? 'blocked'
        : 'healthy';
  return {
    generatedAt: now.toISOString(),
    status,
    slotContinuity,
    quotas,
    resourceBounds: [
      'Slot continuity query filters the INTEGER PRIMARY KEY slot_ms and returns at most 1,000 rows.',
      'Slot continuity window is capped at 72 hours; database read timeout is 10 seconds.',
      'Quota values are read-only snapshots supplied by provider metrics jobs; this script does not call quota APIs or modify provider settings.',
      'No full-table counts, pagination scans, writes, restarts, cleanup, or backup operations are performed.',
      'Provider quotas are supplied as timestamped snapshots; unknown or stale Neon storage, CU, egress, or API request metrics keep the report blocked.',
    ],
  };
}

async function main(): Promise<void> {
  if (!process.argv.includes('--report-only')) {
    throw new Error('This command is report-only. Pass --report-only.');
  }
  const report = await buildWatchdogReport(process.env);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.status !== 'healthy') process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error('[watchdog] FAILED:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
