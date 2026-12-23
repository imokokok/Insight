import { loadHourlyHistoryPage, resolveHourlyHistoryDatabase } from '@/lib/d1/hourlyHistory';
import { addDay } from '@/lib/utils/date';

export interface LatencyServiceInput {
  from: string;
  to: string;
  provider?: string;
  symbol?: string;
}

export interface LatencyEntry {
  provider: string;
  symbol: string;
  sampleSize: number;
  successRate: number;
  min: number | null;
  max: number | null;
  mean: number | null;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
}

export interface LatencyServiceResult {
  from: string;
  to: string;
  observationSource: 'price_snapshots' | 'hourly_price_snapshots';
  latencyDataAvailable: boolean;
  sampleSize: number;
  rowsExamined: number;
  truncated: boolean;
  overall: {
    p50: number | null;
    p90: number | null;
    p95: number | null;
    p99: number | null;
  } | null;
  entries: LatencyEntry[];
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** Bounded client aggregation over the D1 hourly snapshot archive. */
async function getSnapshotFallback(input: LatencyServiceInput): Promise<LatencyServiceResult> {
  const { provider, symbol, from, to } = input;
  const page = await loadHourlyHistoryPage(await resolveHourlyHistoryDatabase(), from, addDay(to), {
    providers: provider ? [provider] : undefined,
    symbol,
    ascending: true,
    limit: 10_001,
  });
  const rows = page.rows.slice(0, 10000);
  const groups = new Map<
    string,
    { provider: string; symbol: string; total: number; successes: number; latencies: number[] }
  >();
  for (const row of rows) {
    const key = `${row.provider}|${row.symbol}`;
    let group = groups.get(key);
    if (!group) {
      group = { provider: row.provider, symbol: row.symbol, total: 0, successes: 0, latencies: [] };
      groups.set(key, group);
    }
    group.total++;
    if (row.is_success) group.successes++;
    if (row.latency_ms != null && Number.isFinite(row.latency_ms) && row.latency_ms >= 0) {
      group.latencies.push(row.latency_ms);
    }
  }
  const entries = [...groups.values()].map((group) => {
    const sorted = group.latencies.sort((a, b) => a - b);
    return {
      provider: group.provider,
      symbol: group.symbol,
      sampleSize: sorted.length,
      successRate: (group.successes / group.total) * 100,
      min: sorted[0] ?? null,
      max: sorted[sorted.length - 1] ?? null,
      mean:
        sorted.length > 0 ? Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length) : null,
      p50: percentile(sorted, 50),
      p90: percentile(sorted, 90),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
    };
  });
  const allLatencies = [...groups.values()]
    .flatMap((group) => group.latencies)
    .sort((a, b) => a - b);
  return {
    from,
    to,
    observationSource: 'hourly_price_snapshots',
    latencyDataAvailable: allLatencies.length > 0,
    sampleSize: allLatencies.length,
    rowsExamined: rows.length,
    truncated: page.truncated,
    overall:
      allLatencies.length > 0
        ? {
            p50: percentile(allLatencies, 50),
            p90: percentile(allLatencies, 90),
            p95: percentile(allLatencies, 95),
            p99: percentile(allLatencies, 99),
          }
        : null,
    entries,
  };
}

/**
 * Hourly snapshot statistics from the D1 archive, aggregated client-side.
 * The former Supabase RPC path (`get_oracle_latency_statistics`) and the
 * Turso fine-grained spine were retired with the legacy feed stores.
 */
export async function getLatencyStatistics(
  input: LatencyServiceInput
): Promise<LatencyServiceResult> {
  return getSnapshotFallback(input);
}
