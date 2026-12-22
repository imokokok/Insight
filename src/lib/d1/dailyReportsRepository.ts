import { z } from 'zod';

import type { DailyReportData, ReportSummary } from '@/lib/reports/types';
import { OracleProvider } from '@/types/oracle/enums';

// Minimal D1 interface shared by a database and a session.
interface Result<T> {
  success?: boolean;
  results?: T[];
  meta?: { changes?: number };
}
interface Statement {
  bind(...values: unknown[]): Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<Result<T>>;
  run(): Promise<Result<never>>;
}
interface Database {
  prepare(sql: string): Statement;
}

let dailyReportsWorkerBindingResolver: (() => unknown | Promise<unknown>) | undefined;

/** Install the Worker-only D1 binding lookup from the Worker entrypoint. */
export function installDailyReportsWorkerBindingResolver(
  resolver: () => unknown | Promise<unknown>
): void {
  if (typeof resolver !== 'function') throw new TypeError('Invalid D1 binding resolver');
  dailyReportsWorkerBindingResolver = resolver;
}

/** Reading from D1 is opt-in. Other runtimes retain the existing read path by default. */
export function isDailyReportsD1ReadEnabled(): boolean {
  return process.env.DAILY_REPORTS_READ_MODE === 'd1';
}

export async function resolveDailyReportsWorkerBinding(): Promise<Database | null> {
  const binding = dailyReportsWorkerBindingResolver
    ? await dailyReportsWorkerBindingResolver()
    : null;
  return binding &&
    typeof binding === 'object' &&
    typeof (binding as Database).prepare === 'function'
    ? (binding as Database)
    : null;
}

// The Node scheduler has no Worker binding. Resolve the same fixed D1 database
// through the Cloudflare query API when the scheduler supplies D1 credentials.
const DAILY_REPORTS_D1_DATABASE_ID = '393f8622-5292-4709-98f8-300e19502fb2';
const DAILY_REPORTS_D1_RESPONSE_LIMIT = 32 * 1024 * 1024;

type D1Query = { sql: string; params: Array<string | number | null> };

class DailyReportHttpStatement implements Statement {
  constructor(
    private readonly db: DailyReportsD1Http,
    readonly sql: string,
    readonly params: Array<string | number | null> = []
  ) {}
  bind(...values: Array<string | number | null>): DailyReportHttpStatement {
    return new DailyReportHttpStatement(this.db, this.sql, values);
  }
  async all<T = Record<string, unknown>>(): Promise<Result<T>> {
    return (await this.db.query<T>([{ sql: this.sql, params: this.params }]))[0]!;
  }
  async first<T = Record<string, unknown>>(): Promise<T | null> {
    return (await this.all<T>()).results?.[0] ?? null;
  }
  async run(): Promise<Result<never>> {
    return this.all();
  }
}

class DailyReportsD1Http implements Database {
  constructor(
    private readonly accountId: string,
    private readonly token: string
  ) {
    if (!/^[0-9a-f]{32}$/i.test(accountId) || !token) {
      throw new Error('DAILY_REPORTS_D1_HTTP_CONFIGURATION_MISSING');
    }
  }
  prepare(sql: string): DailyReportHttpStatement {
    return new DailyReportHttpStatement(this, sql);
  }
  async query<T>(queries: D1Query[]): Promise<Array<Result<T>>> {
    if (
      queries.length < 1 ||
      queries.length > 50 ||
      queries.some(
        ({ sql, params }) =>
          !sql ||
          sql.length > 32768 ||
          params.some(
            (value) =>
              value !== null &&
              (typeof value === 'number'
                ? !Number.isFinite(value)
                : typeof value !== 'string' || new TextEncoder().encode(value).length > 262144)
          )
      )
    ) {
      throw new Error('DAILY_REPORTS_D1_HTTP_QUERY_INVALID');
    }
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/d1/database/${DAILY_REPORTS_D1_DATABASE_ID}/query`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(queries.length === 1 ? queries[0] : { batch: queries }),
        signal: AbortSignal.timeout(20_000),
      }
    );
    if (!response.ok || !response.body) throw new Error('DAILY_REPORTS_D1_HTTP_FAILED');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > DAILY_REPORTS_D1_RESPONSE_LIMIT) {
        await reader.cancel();
        throw new Error('DAILY_REPORTS_D1_HTTP_RESPONSE_TOO_LARGE');
      }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (
      typeof body !== 'object' ||
      body === null ||
      Array.isArray(body) ||
      (body as Record<string, unknown>).success !== true ||
      !Array.isArray((body as Record<string, unknown>).result) ||
      ((body as Record<string, unknown>).result as unknown[]).length !== queries.length
    ) {
      throw new Error('DAILY_REPORTS_D1_HTTP_RESPONSE_INVALID');
    }
    return ((body as Record<string, unknown>).result as unknown[]).map((result) => {
      if (
        typeof result !== 'object' ||
        result === null ||
        Array.isArray(result) ||
        (result as Record<string, unknown>).success !== true ||
        !Array.isArray((result as Record<string, unknown>).results) ||
        typeof (result as Record<string, unknown>).meta !== 'object' ||
        (result as Record<string, unknown>).meta === null ||
        (result as Record<string, { served_by_primary?: unknown }>).meta.served_by_primary !== true
      ) {
        throw new Error('DAILY_REPORTS_D1_HTTP_RESULT_INVALID');
      }
      return result as Result<T>;
    });
  }
}

/** Resolve the Worker binding when present, otherwise the Node HTTP adapter. */
export async function resolveDailyReportsD1Database(): Promise<Database> {
  const binding = await resolveDailyReportsWorkerBinding();
  if (binding) return binding;
  return new DailyReportsD1Http(
    process.env.CLOUDFLARE_ACCOUNT_ID ?? '',
    process.env.CLOUDFLARE_API_TOKEN ?? ''
  );
}

const MAX_PAYLOAD_BYTES = 1_048_576;
const MAX_SUMMARY_BYTES = 65_536;
const MAX_REPORT_PAGE = 10;
const MAX_SUMMARY_PAGE = 100;
const encoder = new TextEncoder();
const number = z.number().finite();
const severity = z.enum(['low', 'medium', 'high', 'critical']);
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const ms = Date.parse(value + 'T00:00:00.000Z');
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
  });
const event = z
  .object({
    provider: z.enum(OracleProvider),
    symbol: z.string(),
    hour: z.string(),
    price: number,
    consensusPrice: number,
    deviationPct: number,
    severity,
  })
  .passthrough();
const optionalNumber = number.optional();
const nullableNumber = number.nullable();
const optionalNullableNumber = nullableNumber.optional();
const strings = z.array(z.string());
const riskLevel = z.enum(['normal', 'warning', 'critical', 'severe']);
const pegSummary = z
  .object({
    symbol: z.string(),
    maxDeviationPercent: number,
    riskLevel,
    affectedProtocols: strings,
  })
  .passthrough();
const riskImpact = z
  .object({
    category: z.enum([
      'liquidation',
      'stablecoin_depeg',
      'wrapped_asset',
      'oracle_reliability',
      'systemic',
    ]),
    severity,
    title: z.string(),
    affectedEntities: strings,
    description: z.string(),
    relatedAssets: strings,
    relatedProviders: strings,
  })
  .passthrough();
const position = z
  .object({
    symbol: z.string(),
    amount: number,
    price: number,
    value: number,
  })
  .passthrough();
const liquidationScenario = z
  .object({
    label: z.string(),
    deviationPercent: number,
    isJoint: z.boolean(),
    healthFactor: number,
    collateralRatio: number,
    status: z.enum(['safe', 'warning', 'critical', 'liquidated']),
    distanceToLiquidationPercent: number,
  })
  .passthrough();
const liquidationRisk = z
  .object({
    protocolId: z.string(),
    protocolName: z.string(),
    chain: z.string(),
    collaterals: z.array(position),
    borrows: z.array(position),
    totalCollateralValue: number,
    totalBorrowValue: number,
    currentHealthFactor: number,
    currentCollateralRatio: number,
    liquidationThreshold: number,
    jointCriticalDeviationPercent: number,
    worstSingleAssetDeviation: z
      .object({
        symbol: z.string(),
        criticalDeviationPercent: number,
        direction: z.enum(['down', 'up']),
      })
      .passthrough()
      .nullable(),
    scenarios: z.array(liquidationScenario),
  })
  .passthrough();
const horizonAccuracy = z
  .object({
    labeled: number,
    positives: number,
    baseRate: nullableNumber,
    auc: nullableNumber,
  })
  .passthrough();
const mlModelHealth = z
  .object({
    active: z.boolean(),
    trainedAt: z.string().nullable(),
    ageDays: optionalNullableNumber,
    reviewAfterDays: optionalNumber,
    freshness: z.enum(['current', 'stale', 'unknown']).optional(),
    horizons: z.array(
      z
        .object({
          name: z.string(),
          verified: z.boolean(),
          auc: nullableNumber,
          precision: nullableNumber,
          recall: nullableNumber,
          mediumThreshold: optionalNullableNumber,
          highThreshold: optionalNullableNumber,
          trainSamples: optionalNullableNumber,
          validationSamples: optionalNullableNumber,
          testSamples: optionalNullableNumber,
          testPositives: optionalNullableNumber,
          testPositiveEpisodes: optionalNullableNumber,
          marketReferenceTestSamples: optionalNullableNumber,
          marketDivergenceTestPositives: optionalNullableNumber,
        })
        .passthrough()
    ),
    realized: z
      .object({
        windowHours: optionalNumber,
        labeled: number,
        positives: number,
        auc: nullableNumber,
        byHorizon: z
          .object({
            '1h': horizonAccuracy.nullable(),
            '6h': horizonAccuracy.nullable(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .nullable(),
  })
  .passthrough();
const settlementEvidence = z
  .object({
    packsCreated: number,
    grades: z.record(z.string(), number),
    inconsistent: z.array(
      z
        .object({
          marketSlug: z.string(),
          asset: z.string(),
          declaredOutcome: z.string().nullable(),
          independentOutcome: z.string().nullable(),
          priceChangeBps: nullableNumber,
          windowStartMs: number,
          windowEndMs: number,
        })
        .passthrough()
    ),
  })
  .passthrough();

const metrics = z
  .object({
    totalSnapshots: number,
    successfulSnapshots: number,
    failedSnapshots: number,
    overallSuccessRate: number,
    avgDeviationPct: number,
    maxDeviationPct: number,
    totalAnomalies: number,
    criticalEvents: number,
    highEvents: number,
    avgLatencyMs: number,
    activeProviders: number,
    activeAssets: number,
    activeHours: number,
    mlModelHealth: mlModelHealth.optional(),
  })
  .passthrough();
const reportSchema = z
  .object({
    reportDate: date,
    reportTitle: z.string(),
    summary: z.string(),
    recommendations: z.array(z.string()),
    metrics,
    topAssets: z.array(
      z
        .object({
          symbol: z.string(),
          minPrice: number,
          maxPrice: number,
          avgPrice: number,
          avgConsensusPrice: number,
          maxDeviationPct: number,
          avgDeviationPct: number,
          volatilityPct: number,
          sampleCount: number,
        })
        .passthrough()
    ),
    providerRankings: z.array(
      z
        .object({
          provider: z.enum(OracleProvider),
          totalQueries: number,
          successQueries: number,
          successRate: number,
          avgLatencyMs: number,
          avgDeviationPct: number,
          maxDeviationPct: number,
          anomalyCount: number,
          score: number,
        })
        .passthrough()
    ),
    deviationEvents: z.array(event),
    anomalySummary: z
      .object({
        total: number,
        bySeverity: z.object({ low: number, medium: number, high: number, critical: number }),
        byProvider: z.record(z.string(), number),
        byAsset: z.record(z.string(), number),
      })
      .passthrough(),
    coverageMatrix: z.array(
      z
        .object({
          provider: z.enum(OracleProvider),
          symbol: z.string(),
          total: number,
          success: number,
          failed: number,
          avgDeviationPct: number,
          maxDeviationPct: number,
        })
        .passthrough()
    ),
    failureBreakdown: z.array(
      z
        .object({
          provider: z.enum(OracleProvider),
          symbol: z.string(),
          failureCount: number,
          topError: z.string().optional(),
        })
        .passthrough()
    ),
    previousDayComparison: z
      .object({
        reportAvailable: z.boolean(),
        successRateChangePct: number,
        avgDeviationChangePct: number,
        anomalyChangePct: number,
        failedSnapshotsChangePct: number,
      })
      .passthrough(),
    riskImpacts: z.array(riskImpact),
    protocolLiquidationRisks: z.array(liquidationRisk),
    stablecoinDepeg: z.array(pegSummary),
    wrappedAssetPeg: z.array(pegSummary),
    settlementEvidence: settlementEvidence.optional(),
  })
  .passthrough();
const summarySchema = z.object({
  reportDate: date,
  summary: z.string(),
  metrics: z.object({
    criticalEvents: number,
    highEvents: number,
    overallSuccessRate: number,
    avgDeviationPct: number,
    activeProviders: number,
    activeAssets: number,
  }),
  topDeviationEvent: event.nullable(),
});

function encode(value: unknown, maxBytes: number): string {
  const json = JSON.stringify(value);
  if (typeof json !== 'string' || encoder.encode(json).byteLength > maxBytes) {
    throw new Error('Daily report exceeds storage bound');
  }
  return json;
}

function summarize(report: DailyReportData): ReportSummary {
  const { metrics } = report;
  return {
    reportDate: report.reportDate,
    summary: report.summary,
    metrics: {
      criticalEvents: metrics.criticalEvents,
      highEvents: metrics.highEvents,
      overallSuccessRate: metrics.overallSuccessRate,
      avgDeviationPct: metrics.avgDeviationPct,
      activeProviders: metrics.activeProviders,
      activeAssets: metrics.activeAssets,
    },
    topDeviationEvent: report.deviationEvents[0] ?? null,
  };
}

function decodeReport(row: Record<string, unknown>): DailyReportData {
  if (
    typeof row.payload_json !== 'string' ||
    encoder.encode(row.payload_json).byteLength > MAX_PAYLOAD_BYTES
  ) {
    throw new Error('Invalid stored daily report');
  }
  const report = reportSchema.parse(JSON.parse(row.payload_json));
  if (report.reportDate !== row.report_date) throw new Error('Daily report date mismatch');
  return report;
}

export async function writeDailyReport(db: Database, report: DailyReportData): Promise<void> {
  const payload = encode(report, MAX_PAYLOAD_BYTES);
  const parsed = reportSchema.parse(JSON.parse(payload));
  const summary = encode(summarize(parsed), MAX_SUMMARY_BYTES);
  const result = await db
    .prepare(
      `INSERT INTO daily_report_artifacts (report_date, payload_json, summary_json, updated_at_ms)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(report_date) DO UPDATE SET payload_json = excluded.payload_json,
       summary_json = excluded.summary_json, updated_at_ms = excluded.updated_at_ms
     WHERE daily_report_artifacts.payload_json <> excluded.payload_json`
    )
    .bind(parsed.reportDate, payload, summary, Date.now())
    .run();
  if (result.success !== true) throw new Error('Daily report write failed');
}

export async function readDailyReport(
  db: Database,
  reportDate: string
): Promise<DailyReportData | null> {
  const key = date.parse(reportDate);
  const row = await db
    .prepare('SELECT report_date, payload_json FROM daily_report_artifacts WHERE report_date = ?')
    .bind(key)
    .first<Record<string, unknown>>();
  return row ? decodeReport(row) : null;
}

function pageLimit(limit: number, maximum: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw new Error('Invalid daily report page size');
  }
  return limit;
}

async function readPage(
  db: Database,
  columns: string,
  limit: number,
  beforeDate?: string
): Promise<Record<string, unknown>[]> {
  const before = beforeDate === undefined ? null : date.parse(beforeDate);
  const statement =
    before === null
      ? db
          .prepare(
            `SELECT report_date, ${columns} FROM daily_report_artifacts ORDER BY report_date DESC LIMIT ?`
          )
          .bind(limit)
      : db
          .prepare(
            `SELECT report_date, ${columns} FROM daily_report_artifacts WHERE report_date < ? ORDER BY report_date DESC LIMIT ?`
          )
          .bind(before, limit);
  const result = await statement.all<Record<string, unknown>>();
  if (result.success !== true || !Array.isArray(result.results) || result.results.length > limit) {
    throw new Error('Daily report page read failed');
  }
  let previousDate = before;
  for (const row of result.results) {
    const parsedDate = date.safeParse(row.report_date);
    if (!parsedDate.success || (previousDate !== null && parsedDate.data >= previousDate)) {
      throw new Error('Invalid daily report page order');
    }
    previousDate = parsedDate.data;
  }
  return result.results;
}

export async function listDailyReports(
  db: Database,
  limit: number,
  beforeDate?: string
): Promise<DailyReportData[]> {
  const rows = await readPage(db, 'payload_json', pageLimit(limit, MAX_REPORT_PAGE), beforeDate);
  return rows.map(decodeReport);
}

export async function listDailyReportSummaries(
  db: Database,
  limit: number,
  beforeDate?: string
): Promise<ReportSummary[]> {
  const rows = await readPage(db, 'summary_json', pageLimit(limit, MAX_SUMMARY_PAGE), beforeDate);
  return rows.map((row) => {
    if (
      typeof row.summary_json !== 'string' ||
      encoder.encode(row.summary_json).byteLength > MAX_SUMMARY_BYTES
    ) {
      throw new Error('Invalid stored daily report summary');
    }
    const summary = summarySchema.parse(JSON.parse(row.summary_json));
    if (summary.reportDate !== row.report_date)
      throw new Error('Daily report summary date mismatch');
    return summary;
  });
}
