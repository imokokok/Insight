import {
  API_USAGE_HISTOGRAM_BIN_COUNT,
  readApiKeyUsageWindowWithDrops,
  type ApiKeyUsageHourlyRow,
} from '@/lib/turso/ops/apiKeyUsageRepository';
import { getTursoOpsClient } from '@/lib/turso/ops/client';
import { TTLCache } from '@/lib/utils/cache';
import { roundTo } from '@/lib/utils/format';
import { createLogger } from '@/lib/utils/logger';

const logger = createLogger('ops-api-usage-queries');
const API_USAGE_WINDOW_CACHE = new TTLCache({ maxSize: 64 });
const API_USAGE_WINDOW_CACHE_TTL_MS = 60_000;
const apiUsageWindowInFlight = new Map<string, Promise<ApiUsage>>();

export interface UsageByHour {
  hour: string;
  requests: number;
  errors: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

export interface UsageByEndpoint {
  endpoint: string;
  requests: number;
  errors: number;
  avgMs: number | null;
}

export interface ApiUsage {
  windowHours: number;
  /** End of the latest complete UTC hour included in these aggregates. */
  finalizedThrough: string;
  totalRequests: number;
  totalErrors: number;
  /** Requests served but omitted from telemetry after the DO backlog cap. */
  capacityDroppedRequests: number;
  errorRatePct: number | null;
  byHour: UsageByHour[];
  byEndpoint: UsageByEndpoint[];
  /** Percentiles are estimates from a 24-bin log-spaced histogram. */
  latencyPercentilesApproximate: true;
  /** True when the underlying query failed — totals above are incomplete or unreliable. */
  errored?: boolean;
}

/** Cached for one minute with in-flight dedup; failed reads are never cached. */
export function getApiUsage(windowHours = 24): Promise<ApiUsage> {
  const key = `api-usage:${windowHours}`;
  const cached = API_USAGE_WINDOW_CACHE.get<ApiUsage>(key);
  if (cached !== null) return Promise.resolve(cached);
  const pending = apiUsageWindowInFlight.get(key);
  if (pending) return pending;

  const promise = computeApiUsage(windowHours)
    .then((value) => {
      if (!value.errored) API_USAGE_WINDOW_CACHE.set(key, value, API_USAGE_WINDOW_CACHE_TTL_MS);
      return value;
    })
    .finally(() => apiUsageWindowInFlight.delete(key));
  apiUsageWindowInFlight.set(key, promise);
  return promise;
}

async function computeApiUsage(windowHours: number): Promise<ApiUsage> {
  const finalizedThroughMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const finalizedThrough = new Date(finalizedThroughMs).toISOString();
  const since = new Date(finalizedThroughMs - windowHours * 3_600_000).toISOString();
  let data: ApiKeyUsageHourlyRow[];
  let capacityDroppedRequests: number;
  try {
    const window = await readApiKeyUsageWindowWithDrops(
      getTursoOpsClient(),
      since,
      finalizedThrough
    );
    data = window.rows;
    capacityDroppedRequests = window.droppedCount;
  } catch (error) {
    logger.warn('Failed to read bounded Turso API usage window', {
      error: error instanceof Error ? error.message : String(error),
      windowHours,
    });
    return {
      windowHours,
      finalizedThrough,
      totalRequests: 0,
      totalErrors: 0,
      capacityDroppedRequests: 0,
      errorRatePct: null,
      byHour: [],
      byEndpoint: [],
      errored: true,
      latencyPercentilesApproximate: true,
    };
  }

  const hours = new Map<string, { requests: number; errors: number; histogram: number[] }>();
  const endpoints = new Map<string, { requests: number; errors: number; latencySumMs: number }>();
  let totalRequests = 0;
  let totalErrors = 0;

  for (const row of data) {
    const hour = row.hourStart.slice(0, 13);
    const hourly = hours.get(hour) ?? {
      requests: 0,
      errors: 0,
      histogram: Array.from({ length: API_USAGE_HISTOGRAM_BIN_COUNT }, () => 0),
    };
    for (const [endpoint, aggregate] of Object.entries(row.metrics)) {
      totalRequests += aggregate.requests;
      totalErrors += aggregate.errors;
      hourly.requests += aggregate.requests;
      hourly.errors += aggregate.errors;
      for (let index = 0; index < hourly.histogram.length; index++) {
        hourly.histogram[index] += aggregate.latencyHistogram[index];
      }
      const endpointTotal = endpoints.get(endpoint) ?? {
        requests: 0,
        errors: 0,
        latencySumMs: 0,
      };
      endpointTotal.requests += aggregate.requests;
      endpointTotal.errors += aggregate.errors;
      endpointTotal.latencySumMs += aggregate.latencySumMs;
      endpoints.set(endpoint, endpointTotal);
    }
    hours.set(hour, hourly);
  }

  const byHour: UsageByHour[] = Array.from(hours.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([hour, value]) => ({
      hour,
      requests: value.requests,
      errors: value.errors,
      p50: histogramPercentile(value.histogram, 50),
      p95: histogramPercentile(value.histogram, 95),
      p99: histogramPercentile(value.histogram, 99),
    }));
  const byEndpoint: UsageByEndpoint[] = Array.from(endpoints.entries())
    .map(([endpoint, value]) => ({
      endpoint,
      requests: value.requests,
      errors: value.errors,
      avgMs: value.requests ? roundTo(value.latencySumMs / value.requests, 1) : null,
    }))
    .sort((a, b) => b.requests - a.requests);

  return {
    windowHours,
    finalizedThrough,
    totalRequests,
    totalErrors,
    capacityDroppedRequests,
    errorRatePct: totalRequests > 0 ? roundTo((totalErrors / totalRequests) * 100, 2) : null,
    byHour,
    byEndpoint,
    latencyPercentilesApproximate: true,
  };
}

function histogramPercentile(histogram: readonly number[], p: number): number | null {
  const total = histogram.reduce((sum, count) => sum + count, 0);
  if (total === 0) return null;
  const target = Math.max(1, Math.ceil((p / 100) * total));
  let seen = 0;
  for (let index = 0; index < histogram.length; index++) {
    seen += histogram[index];
    if (seen < target) continue;
    if (index === 0) return 0;
    if (index === 1) return 1;
    const low = Math.min(2 ** (index - 1), 3_600_000);
    const high = Math.max(low, Math.min(2 ** index - 1, 3_600_000));
    return Math.round((low + high) / 2);
  }
  return null;
}
