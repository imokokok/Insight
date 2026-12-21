// Forward-only D1 storage primitives. No rollout is enabled by this module.
export interface ReputationD1Result<T = Record<string, unknown>> {
  success?: boolean;
  results?: T[];
  meta?: { changes?: number };
}
export interface ReputationD1Statement {
  bind(...values: (string | number | null)[]): ReputationD1Statement;
  all<T = Record<string, unknown>>(): Promise<ReputationD1Result<T>>;
  run(): Promise<ReputationD1Result>;
}
export interface ReputationD1Database {
  prepare(sql: string): ReputationD1Statement;
}

let reputationBindingResolver: (() => unknown | Promise<unknown>) | undefined;
export function installReputationD1BindingResolver(
  resolver: () => unknown | Promise<unknown>
): void {
  reputationBindingResolver = resolver;
}
export function isReputationD1Enabled(): boolean {
  const mode = process.env.REPUTATION_STORAGE;
  if (!mode || mode === 'legacy') return false;
  if (mode === 'd1') return true;
  throw new Error('REPUTATION_STORAGE_MODE_INVALID');
}
export async function resolveReputationD1Binding(): Promise<ReputationD1Database> {
  const binding = reputationBindingResolver
    ? await reputationBindingResolver()
    : new ReputationD1Http(
        process.env.CLOUDFLARE_ACCOUNT_ID ?? '',
        process.env.CLOUDFLARE_API_TOKEN ?? ''
      );
  if (
    !binding ||
    typeof binding !== 'object' ||
    typeof (binding as ReputationD1Database).prepare !== 'function'
  )
    throw new Error('REPUTATION_D1_BINDING_UNAVAILABLE');
  return binding as ReputationD1Database;
}

// The Node scheduler has no Worker binding. Use the same fixed D1 database
// through its query API when the scheduler supplies its existing D1 credentials.
const REPUTATION_D1_DATABASE_ID = '393f8622-5292-4709-98f8-300e19502fb2';
const REPUTATION_D1_RESPONSE_LIMIT = 32 * 1024 * 1024;

type D1Query = { sql: string; params: Array<string | number | null> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class ReputationHttpStatement implements ReputationD1Statement {
  constructor(
    private readonly db: ReputationD1Http,
    readonly sql: string,
    readonly params: Array<string | number | null> = []
  ) {}
  bind(...values: Array<string | number | null>): ReputationHttpStatement {
    return new ReputationHttpStatement(this.db, this.sql, values);
  }
  async all<T = Record<string, unknown>>(): Promise<ReputationD1Result<T>> {
    return (await this.db.query<T>([{ sql: this.sql, params: this.params }]))[0]!;
  }
  async first<T = Record<string, unknown>>(): Promise<T | null> {
    return (await this.all<T>()).results?.[0] ?? null;
  }
  async run(): Promise<ReputationD1Result> {
    return this.all();
  }
}

class ReputationD1Http implements ReputationD1Database {
  constructor(
    private readonly accountId: string,
    private readonly token: string
  ) {
    if (!/^[0-9a-f]{32}$/i.test(accountId) || !token) {
      throw new Error('REPUTATION_D1_HTTP_CONFIGURATION_MISSING');
    }
  }
  prepare(sql: string): ReputationHttpStatement {
    return new ReputationHttpStatement(this, sql);
  }
  withSession(bookmark?: string): ReputationD1Http {
    if (bookmark !== undefined && bookmark !== 'first-primary') {
      throw new Error('REPUTATION_D1_HTTP_SESSION_INVALID');
    }
    // REST queries use the primary database. Registry pages are also pinned
    // to the immutable version selected by the initial pointer read.
    return this;
  }
  async batch<T = Record<string, unknown>>(
    statements: ReputationD1Statement[]
  ): Promise<Array<ReputationD1Result<T>>> {
    if (
      statements.length < 1 ||
      statements.length > 50 ||
      statements.some((statement) => !(statement instanceof ReputationHttpStatement))
    ) {
      throw new Error('REPUTATION_D1_HTTP_BATCH_INVALID');
    }
    return this.query<T>(
      statements.map((statement) => {
        const { sql, params } = statement as ReputationHttpStatement;
        return { sql, params };
      })
    );
  }
  async query<T>(queries: D1Query[]): Promise<Array<ReputationD1Result<T>>> {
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
      throw new Error('REPUTATION_D1_HTTP_QUERY_INVALID');
    }
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/d1/database/${REPUTATION_D1_DATABASE_ID}/query`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(queries.length === 1 ? queries[0] : { batch: queries }),
        signal: AbortSignal.timeout(20_000),
      }
    );
    if (!response.ok || !response.body) throw new Error('REPUTATION_D1_HTTP_FAILED');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > REPUTATION_D1_RESPONSE_LIMIT) {
        await reader.cancel();
        throw new Error('REPUTATION_D1_HTTP_RESPONSE_TOO_LARGE');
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
      !isRecord(body) ||
      body.success !== true ||
      !Array.isArray(body.result) ||
      body.result.length !== queries.length
    ) {
      throw new Error('REPUTATION_D1_HTTP_RESPONSE_INVALID');
    }
    return body.result.map((result: unknown) => {
      if (
        !isRecord(result) ||
        result.success !== true ||
        !Array.isArray(result.results) ||
        !isRecord(result.meta) ||
        result.meta.served_by_primary !== true ||
        typeof result.meta.changes !== 'number' ||
        !Number.isSafeInteger(result.meta.changes) ||
        result.meta.changes < 0
      ) {
        throw new Error('REPUTATION_D1_HTTP_RESULT_INVALID');
      }
      return result as unknown as ReputationD1Result<T>;
    });
  }
}

export interface ReputationD1HistoryRow {
  provider: string;
  symbol: string;
  price: number | null;
  consensus_price: number | null;
  deviation_pct: number | null;
  latency_ms: number | null;
  confidence: number | null;
  data_age_seconds: number | null;
  is_success: boolean;
  error_message: string | null;
  failure_mode: string;
  signal_vector: Record<string, number> | null;
  consensus_context: Record<string, unknown> | null;
  snapshot_time: string;
}

export interface ReputationD1Score {
  provider: string;
  overall_score: number;
  accuracy_score: number;
  uptime_percentage: number;
  avg_latency_ms: number;
  avg_deviation_pct: number;
  reliability_score: number;
  freshness_score: number;
  total_queries: number;
  failed_queries: number;
  supported_symbols_count: number;
  supported_chains_count: number;
  last_calculated_at: string;
}

export const INSERT_REPUTATION_HISTORY = `INSERT INTO reputation_d1_history
  (provider, symbol, price, consensus_price, deviation_pct, latency_ms, confidence,
   data_age_seconds, is_success, error_message, failure_mode, signal_vector,
   consensus_context, snapshot_time, created_at_ms)
  SELECT json_extract(value, '$.provider'), json_extract(value, '$.symbol'),
    json_extract(value, '$.price'), json_extract(value, '$.consensus_price'),
    json_extract(value, '$.deviation_pct'), json_extract(value, '$.latency_ms'),
    json_extract(value, '$.confidence'), json_extract(value, '$.data_age_seconds'),
    json_extract(value, '$.is_success'), json_extract(value, '$.error_message'),
    json_extract(value, '$.failure_mode'), json_extract(value, '$.signal_vector'),
    json_extract(value, '$.consensus_context'), json_extract(value, '$.snapshot_time'), ?
  FROM json_each(?) WHERE true
  ON CONFLICT(snapshot_time, provider, symbol) DO NOTHING`;
export const READ_REPUTATION_WINDOW = `SELECT id, provider, symbol, is_success, consensus_price,
  deviation_pct, latency_ms, data_age_seconds, snapshot_time
  FROM reputation_d1_history WHERE provider = ? AND snapshot_time >= ? AND snapshot_time <= ?
  ORDER BY snapshot_time DESC, id DESC LIMIT 5001`;
export const READ_REPUTATION_SCORES = `SELECT provider, overall_score, accuracy_score,
  uptime_percentage, avg_latency_ms, avg_deviation_pct, reliability_score, freshness_score,
  total_queries, failed_queries, supported_symbols_count, supported_chains_count, last_calculated_at
  FROM reputation_d1_scores ORDER BY overall_score DESC, provider LIMIT 501`;
export const READ_REPUTATION_SCORE = `SELECT provider, overall_score, accuracy_score,
  uptime_percentage, avg_latency_ms, avg_deviation_pct, reliability_score, freshness_score,
  total_queries, failed_queries, supported_symbols_count, supported_chains_count, last_calculated_at
  FROM reputation_d1_scores WHERE provider = ?`;
export const UPSERT_REPUTATION_SCORE = `INSERT INTO reputation_d1_scores
  (provider, overall_score, accuracy_score, uptime_percentage, avg_latency_ms, avg_deviation_pct,
   reliability_score, freshness_score, total_queries, failed_queries, supported_symbols_count,
   supported_chains_count, last_calculated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(provider) DO UPDATE SET
    overall_score = excluded.overall_score, accuracy_score = excluded.accuracy_score,
    uptime_percentage = excluded.uptime_percentage, avg_latency_ms = excluded.avg_latency_ms,
    avg_deviation_pct = excluded.avg_deviation_pct, reliability_score = excluded.reliability_score,
    freshness_score = excluded.freshness_score, total_queries = excluded.total_queries,
    failed_queries = excluded.failed_queries, supported_symbols_count = excluded.supported_symbols_count,
    supported_chains_count = excluded.supported_chains_count, last_calculated_at = excluded.last_calculated_at
  WHERE excluded.last_calculated_at > reputation_d1_scores.last_calculated_at`;

const encoder = new TextEncoder();
function timestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}
function name(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:/-]{1,80}$/.test(value);
}
function numeric(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function count(value: unknown): value is number {
  return numeric(value) && Number.isSafeInteger(value) && value >= 0;
}
function validHistory(row: ReputationD1HistoryRow): boolean {
  const values = [
    row.price,
    row.consensus_price,
    row.deviation_pct,
    row.latency_ms,
    row.confidence,
    row.data_age_seconds,
  ];
  return (
    name(row.provider) &&
    name(row.symbol) &&
    timestamp(row.snapshot_time) &&
    typeof row.is_success === 'boolean' &&
    name(row.failure_mode) &&
    values.every((v) => v === null || numeric(v)) &&
    (row.error_message === null ||
      (typeof row.error_message === 'string' && row.error_message.length <= 2048)) &&
    (row.signal_vector === null ||
      (typeof row.signal_vector === 'object' &&
        !Array.isArray(row.signal_vector) &&
        Object.values(row.signal_vector).every(numeric))) &&
    (row.consensus_context === null ||
      (typeof row.consensus_context === 'object' && !Array.isArray(row.consensus_context)))
  );
}

/** Each bounded batch is idempotent. A partial run can be retried for the same slot. */
export async function insertReputationHistory(
  db: ReputationD1Database,
  rows: readonly ReputationD1HistoryRow[]
): Promise<number> {
  if (rows.length > 500) throw new Error('REPUTATION_D1_HISTORY_LIMIT');
  if (!rows.length) return 0;
  const slot = rows[0].snapshot_time;
  const keys = new Set<string>();
  const encoded: string[] = [];
  let totalBytes = 0;
  for (const row of rows) {
    const key = JSON.stringify([row.provider, row.symbol]);
    if (!validHistory(row) || row.snapshot_time !== slot || keys.has(key))
      throw new Error('REPUTATION_D1_HISTORY_INVALID');
    keys.add(key);
    const json = JSON.stringify(row);
    const bytes = encoder.encode(json).length;
    if (bytes > 16384 || (totalBytes += bytes) > 4 * 1024 * 1024)
      throw new Error('REPUTATION_D1_HISTORY_LIMIT');
    encoded.push(json);
  }
  let inserted = 0;
  for (let offset = 0; offset < encoded.length; offset += 50) {
    const batch = encoded.slice(offset, offset + 50);
    const result = await db
      .prepare(INSERT_REPUTATION_HISTORY)
      .bind(Date.now(), `[${batch.join(',')}]`)
      .run();
    const changes = result.meta?.changes;
    if (result.success !== true || !count(changes) || changes > batch.length)
      throw new Error('REPUTATION_D1_HISTORY_WRITE_FAILED');
    inserted += changes;
  }
  return inserted;
}

/** Read at most 5000 rows for the existing per-provider aggregation formula. */
export async function readReputationWindow(
  db: ReputationD1Database,
  provider: string,
  since: string,
  through: string
): Promise<Record<string, unknown>[]> {
  if (!name(provider) || !timestamp(since) || !timestamp(through) || since > through)
    throw new Error('REPUTATION_D1_WINDOW_INVALID');
  const result = await db.prepare(READ_REPUTATION_WINDOW).bind(provider, since, through).all();
  if (result.success !== true || !Array.isArray(result.results) || result.results.length > 5000)
    throw new Error('REPUTATION_D1_WINDOW_UNAVAILABLE');
  return result.results;
}

function validScore(row: Record<string, unknown>): boolean {
  const scores = [
    row.overall_score,
    row.accuracy_score,
    row.uptime_percentage,
    row.reliability_score,
    row.freshness_score,
  ];
  return (
    name(row.provider) &&
    timestamp(row.last_calculated_at) &&
    scores.every((v) => numeric(v) && v >= 0 && v <= 100) &&
    numeric(row.avg_latency_ms) &&
    numeric(row.avg_deviation_pct) &&
    count(row.total_queries) &&
    count(row.failed_queries) &&
    row.failed_queries <= row.total_queries &&
    count(row.supported_symbols_count) &&
    count(row.supported_chains_count)
  );
}
export async function readReputationScores(db: ReputationD1Database): Promise<ReputationD1Score[]> {
  const result = await db.prepare(READ_REPUTATION_SCORES).bind().all();
  if (
    result.success !== true ||
    !Array.isArray(result.results) ||
    result.results.length > 500 ||
    !result.results.every(validScore)
  )
    throw new Error('REPUTATION_D1_SCORES_UNAVAILABLE');
  return result.results as unknown as ReputationD1Score[];
}
export async function writeReputationScore(
  db: ReputationD1Database,
  row: ReputationD1Score
): Promise<void> {
  if (!validScore(row as unknown as Record<string, unknown>))
    throw new Error('REPUTATION_D1_SCORE_INVALID');
  const result = await db
    .prepare(UPSERT_REPUTATION_SCORE)
    .bind(
      row.provider,
      row.overall_score,
      row.accuracy_score,
      row.uptime_percentage,
      row.avg_latency_ms,
      row.avg_deviation_pct,
      row.reliability_score,
      row.freshness_score,
      row.total_queries,
      row.failed_queries,
      row.supported_symbols_count,
      row.supported_chains_count,
      row.last_calculated_at
    )
    .run();
  if (result.success !== true || (result.meta?.changes !== 0 && result.meta?.changes !== 1))
    throw new Error('REPUTATION_D1_SCORE_WRITE_FAILED');
  if (result.meta.changes === 0) {
    const existing = await db.prepare(READ_REPUTATION_SCORE).bind(row.provider).all();
    const fields: (keyof ReputationD1Score)[] = [
      'provider',
      'overall_score',
      'accuracy_score',
      'uptime_percentage',
      'avg_latency_ms',
      'avg_deviation_pct',
      'reliability_score',
      'freshness_score',
      'total_queries',
      'failed_queries',
      'supported_symbols_count',
      'supported_chains_count',
      'last_calculated_at',
    ];
    if (
      existing.success !== true ||
      !Array.isArray(existing.results) ||
      existing.results.length !== 1 ||
      !fields.every((field) => existing.results![0][field] === row[field])
    )
      throw new Error('REPUTATION_D1_SCORE_WRITE_STALE_OR_DIFFERENT');
  }
}

/** Convert a decimal to PostgreSQL NUMERIC scale units using half-away rounding. */
function postgresNumericUnitsAtScale(value: number, scale: number): bigint {
  if (!Number.isFinite(value)) throw new Error('Invalid reputation numeric value');
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > 12) {
    throw new Error('Invalid reputation numeric scale');
  }

  const [coefficient, exponentText = '0'] = Math.abs(value).toString().toLowerCase().split('e');
  const exponent = Number(exponentText);
  const [whole, fraction = ''] = coefficient.split('.');
  const digits = BigInt(`${whole}${fraction}` || '0');
  const sourceScale = fraction.length - exponent;
  const targetScale = scale - sourceScale;
  let units: bigint;

  if (targetScale >= 0) {
    units = digits * 10n ** BigInt(targetScale);
  } else {
    const divisor = 10n ** BigInt(-targetScale);
    const quotient = digits / divisor;
    const remainder = digits % divisor;
    units = quotient + (remainder * 2n >= divisor ? 1n : 0n);
  }

  return value < 0 ? -units : units;
}

/** Match assignment to a PostgreSQL NUMERIC(p, scale) variable. */
export function roundPostgresNumericToScale(value: number, scale: number): number {
  const units = postgresNumericUnitsAtScale(value, scale);
  const rounded = Number(units) / 10 ** scale;
  if (!Number.isFinite(rounded)) throw new Error('Reputation numeric value is out of range');
  return rounded;
}

/** Match PostgreSQL AVG(numeric)::numeric(p, scale) without binary-float summation. */
function averagePostgresNumericAtScale(values: readonly number[], scale: number): number {
  if (values.length === 0) throw new Error('Cannot average an empty reputation numeric set');
  const sum = values.reduce(
    (total, value) => total + postgresNumericUnitsAtScale(value, scale),
    0n
  );
  const divisor = BigInt(values.length);
  const magnitude = sum < 0n ? -sum : sum;
  const quotient = magnitude / divisor;
  const remainder = magnitude % divisor;
  const roundedMagnitude = quotient + (remainder * 2n >= divisor ? 1n : 0n);
  const units = sum < 0n ? -roundedMagnitude : roundedMagnitude;
  const average = Number(units) / 10 ** scale;
  if (!Number.isFinite(average)) throw new Error('Reputation numeric average is out of range');
  return average;
}

/** Compute the SQL deviation score from a scale-4 NUMERIC deviation exactly. */
function deviationScoreAtScale4(value: number, slope: number, penaltyCap: number): number {
  const deviationUnits = postgresNumericUnitsAtScale(Math.abs(value), 4);
  const penaltyUnits = deviationUnits * BigInt(slope);
  const capUnits = BigInt(penaltyCap) * 10_000n;
  const scoreUnits = 1_000_000n - (penaltyUnits < capUnits ? penaltyUnits : capUnits);
  const score = Number(scoreUnits < 0n ? 0n : scoreUnits) / 10_000;
  if (!Number.isFinite(score)) throw new Error('Reputation deviation score is out of range');
  return score;
}

function pgRound2(value: number): number {
  return roundPostgresNumericToScale(value, 2);
}

/** Match PostgreSQL numeric AVG(...)::integer rounding, including negative ties. */
export function roundPostgresNumericToInteger(value: number): number {
  if (!Number.isFinite(value)) throw new Error('Invalid reputation latency average');
  const rounded = value < 0 ? -Math.floor(-value + 0.5) : Math.floor(value + 0.5);
  if (!Number.isSafeInteger(rounded) || rounded < -2_147_483_648 || rounded > 2_147_483_647) {
    throw new Error('Reputation latency average is outside the PostgreSQL integer range');
  }
  return rounded;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Calculate the existing seven-day provider score using the bounded D1 window. */
export async function calculateD1ReputationScore(
  db: ReputationD1Database,
  provider: string,
  options: {
    now: Date;
    latencyBaseline: number;
    supportedSymbolsCount: number;
    supportedChainsCount: number;
  }
): Promise<ReputationD1Score> {
  const { now, latencyBaseline, supportedSymbolsCount, supportedChainsCount } = options;
  if (
    !Number.isFinite(now.getTime()) ||
    !numeric(latencyBaseline) ||
    latencyBaseline <= 0 ||
    !count(supportedSymbolsCount) ||
    !count(supportedChainsCount)
  )
    throw new Error('REPUTATION_D1_AGGREGATE_INVALID');
  const through = now.toISOString();
  const since = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const raw = await readReputationWindow(db, provider, since, through);
  const rows = raw.map((row) => {
    const nullableNumber = (value: unknown): value is number | null =>
      value === null || numeric(value);
    if (
      row.provider !== provider ||
      !name(row.symbol) ||
      !timestamp(row.snapshot_time) ||
      (row.is_success !== 0 && row.is_success !== 1) ||
      !nullableNumber(row.deviation_pct) ||
      !nullableNumber(row.consensus_price) ||
      !nullableNumber(row.latency_ms) ||
      !nullableNumber(row.data_age_seconds)
    )
      throw new Error('REPUTATION_D1_AGGREGATE_ROW_INVALID');
    return {
      isSuccess: row.is_success === 1,
      deviationPct:
        row.deviation_pct === null ? null : roundPostgresNumericToScale(row.deviation_pct, 4),
      consensusPrice: row.consensus_price,
      latencyMs: row.latency_ms,
      dataAgeSeconds: row.data_age_seconds,
      snapshotTime: row.snapshot_time,
      symbol: row.symbol,
    };
  });
  const total = rows.length;
  const failed = rows.filter((row) => !row.isSuccess).length;
  const successRows = rows.filter((row) => row.isSuccess);
  const consensusRows = successRows.filter(
    (row) => row.consensusPrice !== null && row.consensusPrice > 0
  );
  // PG's GREATEST/LEAST propagate NULL, so a consensus row with a NULL
  // deviation contributes NULL to the CASE and is ignored by AVG/STDDEV
  // (it still counts toward v_consensus_count, which has no NULL filter).
  const consensusDeviationRows = consensusRows.filter((row) => row.deviationPct !== null);

  // Accuracy: 100 - min(|dev|*15, 85) per consensus row, floored at 0; the
  // v4 default (85) applies when no row qualifies.
  const accuracy =
    consensusDeviationRows.length === 0
      ? 85
      : averagePostgresNumericAtScale(
          consensusDeviationRows.map((row) =>
            deviationScoreAtScale4(row.deviationPct ?? 0, 15, 85)
          ),
          2
        );

  const uptime = roundPostgresNumericToScale(
    total > 0 ? (successRows.length / total) * 100 : 95,
    2
  );

  // Reliability: same shape as accuracy but with the 20/80 slope (v4 uses a
  // separate curve so reliability penalizes deviation harder), default 85.
  const reliability =
    consensusDeviationRows.length === 0
      ? 85
      : averagePostgresNumericAtScale(
          consensusDeviationRows.map((row) =>
            deviationScoreAtScale4(row.deviationPct ?? 0, 20, 80)
          ),
          2
        );

  const avgLatency = (() => {
    const values = successRows
      .map((row) => row.latencyMs)
      .filter((value): value is number => value !== null);
    if (values.length === 0) return 0;
    return roundPostgresNumericToInteger(values.reduce((a, b) => a + b, 0) / values.length);
  })();

  const avgDeviation = roundPostgresNumericToScale(
    (() => {
      if (consensusDeviationRows.length === 0) return 0;
      return averagePostgresNumericAtScale(
        consensusDeviationRows.map((row) => Math.abs(row.deviationPct ?? 0)),
        4
      );
    })(),
    4
  );

  const freshness = roundPostgresNumericToScale(
    (() => {
      const values: number[] = [];
      for (const row of successRows) {
        if (row.dataAgeSeconds !== null) {
          values.push(Math.max(0, 100 - Math.min((row.dataAgeSeconds / 60) * 4, 90)));
        } else {
          const ageMinutes = (now.getTime() - Date.parse(row.snapshotTime)) / 60_000;
          values.push(Math.max(0, 100 - Math.min(ageMinutes * 2.5, 90)));
        }
      }
      if (values.length === 0) return 80;
      return values.reduce((a, b) => a + b, 0) / values.length;
    })(),
    2
  );

  // PG STDDEV is the sample standard deviation (n-1 denominator); a single
  // sample yields NULL which COALESCEs to 0.
  const consistency = roundPostgresNumericToScale(
    (() => {
      const values = consensusDeviationRows.map((row) => Math.abs(row.deviationPct ?? 0));
      if (values.length < 2) return 0;
      const mean = values.reduce((a, b) => a + b, 0) / values.length;
      const variance =
        values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (values.length - 1);
      return Math.sqrt(variance);
    })(),
    2
  );

  const testedSymbols = new Set(rows.map((row) => row.symbol)).size;
  const consensusCount = consensusRows.length;

  const sampleFactor = total < 20 ? 0.85 : total < 50 ? 0.92 : total < 100 ? 0.97 : 1.0;

  const latencyScore = roundPostgresNumericToScale(
    (() => {
      if (avgLatency <= 0) return 85;
      if (avgLatency <= latencyBaseline) {
        return 85 + 15 * (1 - avgLatency / latencyBaseline);
      }
      const excessRatio = (avgLatency - latencyBaseline) / latencyBaseline;
      const penalty = Math.min(excessRatio * 28, 55);
      return Math.max(25, 85 - penalty);
    })(),
    2
  );

  const deviationScore = roundPostgresNumericToScale(
    (() => {
      if (avgDeviation <= 0.1) return 100;
      if (avgDeviation <= 0.5) return 95 - ((avgDeviation - 0.1) / 0.4) * 15;
      if (avgDeviation <= 1.0) return 80 - ((avgDeviation - 0.5) / 0.5) * 25;
      if (avgDeviation <= 2.0) return 55 - ((avgDeviation - 1.0) / 1.0) * 30;
      return Math.max(10, 25 - (avgDeviation - 2.0) * 5);
    })(),
    2
  );

  // Consistency bonus only fires with at least 5 consensus samples.
  const consistencyBonus = (() => {
    if (consensusCount < 5) return 0;
    if (consistency < 0.05) return 4;
    if (consistency < 0.1) return 3;
    if (consistency < 0.2) return 2;
    if (consistency < 0.3) return 1;
    return 0;
  })();

  // Consistency bonus only fires with at least 5 consensus samples, and is
  // added to accuracy AND reliability separately (v4 semantics).
  const accuracyFinal = roundPostgresNumericToScale(Math.min(100, accuracy + consistencyBonus), 2);
  const reliabilityFinal = roundPostgresNumericToScale(
    Math.min(100, reliability + consistencyBonus),
    2
  );

  const overallRaw = pgRound2(
    accuracyFinal * 0.3 +
      uptime * 0.2 +
      reliabilityFinal * 0.2 +
      freshness * 0.15 +
      latencyScore * 0.1 +
      deviationScore * 0.05
  );
  const overallSampled = pgRound2(overallRaw * sampleFactor + 75 * (1 - sampleFactor));
  const coverageBonus =
    testedSymbols >= 9 ? 3 : testedSymbols >= 7 ? 2 : testedSymbols >= 5 ? 1 : 0;
  const overall = clamp(overallSampled + coverageBonus, 0, 100);

  return {
    provider,
    overall_score: overall,
    accuracy_score: accuracyFinal,
    uptime_percentage: uptime,
    avg_latency_ms: avgLatency,
    avg_deviation_pct: avgDeviation,
    reliability_score: reliabilityFinal,
    freshness_score: freshness,
    total_queries: total,
    failed_queries: failed,
    supported_symbols_count: supportedSymbolsCount,
    supported_chains_count: supportedChainsCount,
    last_calculated_at: through,
  };
}

export interface ReputationD1ProviderPolicy {
  provider: string;
  latencyBaseline: number;
  supportedSymbolsCount: number;
  supportedChainsCount: number;
}

/** Persist a single scheduled slot and its scores. Retrying the same slot is idempotent. */
export async function persistReputationD1Batch(
  db: ReputationD1Database,
  rows: readonly ReputationD1HistoryRow[],
  policies: readonly ReputationD1ProviderPolicy[],
  calculatedAt: Date
): Promise<{ inserted: number; scored: number }> {
  if (!Number.isFinite(calculatedAt.getTime()) || rows.length > 500 || policies.length > 32)
    throw new Error('REPUTATION_D1_BATCH_INVALID');
  const through = calculatedAt.toISOString();
  const byProvider = new Map<string, ReputationD1ProviderPolicy>();
  for (const policy of policies) {
    if (
      !name(policy.provider) ||
      byProvider.has(policy.provider) ||
      !numeric(policy.latencyBaseline) ||
      policy.latencyBaseline <= 0 ||
      !count(policy.supportedSymbolsCount) ||
      !count(policy.supportedChainsCount)
    )
      throw new Error('REPUTATION_D1_BATCH_POLICY_INVALID');
    byProvider.set(policy.provider, policy);
  }
  const providers = new Set(rows.map((row) => row.provider));
  if (
    providers.size !== byProvider.size ||
    [...providers].some((provider) => !byProvider.has(provider)) ||
    rows.some((row) => row.snapshot_time > through)
  )
    throw new Error('REPUTATION_D1_BATCH_SCOPE_INVALID');
  const inserted = await insertReputationHistory(db, rows);
  let scored = 0;
  for (const provider of [...providers].sort()) {
    const policy = byProvider.get(provider)!;
    const score = await calculateD1ReputationScore(db, provider, {
      now: calculatedAt,
      latencyBaseline: policy.latencyBaseline,
      supportedSymbolsCount: policy.supportedSymbolsCount,
      supportedChainsCount: policy.supportedChainsCount,
    });
    await writeReputationScore(db, score);
    scored++;
  }
  return { inserted, scored };
}

/** Bounded retention delete mirroring trimTursoReputationHistory(7). */
export const DELETE_REPUTATION_HISTORY_BEFORE = `DELETE FROM reputation_d1_history
  WHERE id IN (SELECT id FROM reputation_d1_history WHERE snapshot_time < ? LIMIT 5000)`;

/**
 * Delete history rows strictly older than the retention cutoff. The legacy
 * Turso path keeps the same seven-day window; the delete is chunked through
 * a subquery limit so one run can never exceed a bounded statement and remaining rows
 * are processed on subsequent scheduled slots.
 */
export async function trimReputationD1History(
  db: ReputationD1Database,
  retentionDays: number,
  now: Date = new Date()
): Promise<number> {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) {
    throw new Error('REPUTATION_D1_RETENTION_INVALID');
  }
  if (!Number.isFinite(now.getTime())) throw new Error('REPUTATION_D1_RETENTION_INVALID');
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
  const result = await db.prepare(DELETE_REPUTATION_HISTORY_BEFORE).bind(cutoff).run();
  const changes = result.meta?.changes;
  if (result.success !== true || !count(changes) || changes > 5000) {
    throw new Error('REPUTATION_D1_RETENTION_WRITE_FAILED');
  }
  return changes;
}
