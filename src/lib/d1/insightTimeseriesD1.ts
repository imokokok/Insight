// Shared D1 connection for the insight-timeseries database. The Node scheduler
// has no Worker binding, so it resolves the same fixed D1 database through the
// Cloudflare query API when D1 credentials are supplied.
// Minimal D1 interface shared by a database and a session.
export interface Result<T> {
  success?: boolean;
  results?: T[];
  meta?: { changes?: number };
}
export interface Statement {
  bind(...values: unknown[]): Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<Result<T>>;
  run(): Promise<Result<never>>;
}
export interface Database {
  prepare(sql: string): Statement;
  executeBatch?(queries: D1Query[]): Promise<Array<Result<unknown>>>;
}

// The Node scheduler has no Worker binding. Resolve the same fixed D1 database
// through the Cloudflare query API when the scheduler supplies D1 credentials.
const INSIGHT_TIMESERIES_D1_DATABASE_ID = '393f8622-5292-4709-98f8-300e19502fb2';
const INSIGHT_TIMESERIES_D1_RESPONSE_LIMIT = 32 * 1024 * 1024;

export type D1Query = { sql: string; params: Array<string | number | null> };

class InsightTimeseriesHttpStatement implements Statement {
  constructor(
    private readonly db: InsightTimeseriesD1Http,
    readonly sql: string,
    readonly params: Array<string | number | null> = []
  ) {}
  bind(...values: Array<string | number | null>): InsightTimeseriesHttpStatement {
    return new InsightTimeseriesHttpStatement(this.db, this.sql, values);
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

class InsightTimeseriesD1Http implements Database {
  constructor(
    private readonly accountId: string,
    private readonly token: string
  ) {
    if (!/^[0-9a-f]{32}$/i.test(accountId) || !token) {
      throw new Error('INSIGHT_TIMESERIES_D1_HTTP_CONFIGURATION_MISSING');
    }
  }
  prepare(sql: string): InsightTimeseriesHttpStatement {
    return new InsightTimeseriesHttpStatement(this, sql);
  }
  async executeBatch(queries: D1Query[]): Promise<Array<Result<unknown>>> {
    return this.query(queries);
  }
  /** D1-session-compatible adapter for the schema-v2 feed registry reader. */
  withSession(_bookmark?: string): {
    prepare(sql: string): InsightTimeseriesHttpStatement;
    batch(statements: InsightTimeseriesHttpStatement[]): Promise<Array<Result<unknown>>>;
  } {
    return {
      prepare: (sql) => this.prepare(sql),
      batch: (statements) => this.batch(statements),
    };
  }
  async batch(statements: InsightTimeseriesHttpStatement[]): Promise<Array<Result<unknown>>> {
    return this.query<unknown>(
      statements.map((statement) => ({ sql: statement.sql, params: statement.params }))
    );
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
      throw new Error('INSIGHT_TIMESERIES_D1_HTTP_QUERY_INVALID');
    }
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/d1/database/${INSIGHT_TIMESERIES_D1_DATABASE_ID}/query`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(queries.length === 1 ? queries[0] : { batch: queries }),
        signal: AbortSignal.timeout(20_000),
      }
    );
    if (!response.ok || !response.body) throw new Error('INSIGHT_TIMESERIES_D1_HTTP_FAILED');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > INSIGHT_TIMESERIES_D1_RESPONSE_LIMIT) {
        await reader.cancel();
        throw new Error('INSIGHT_TIMESERIES_D1_HTTP_RESPONSE_TOO_LARGE');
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
      throw new Error('INSIGHT_TIMESERIES_D1_HTTP_RESPONSE_INVALID');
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
        throw new Error('INSIGHT_TIMESERIES_D1_HTTP_RESULT_INVALID');
      }
      return result as Result<T>;
    });
  }
}

/** Resolve the Worker binding when present, otherwise the Node HTTP adapter. */
export async function resolveInsightTimeseriesD1Database(): Promise<Database> {
  const binding = await resolveInsightTimeseriesWorkerBinding();
  if (binding) return binding;
  return new InsightTimeseriesD1Http(
    process.env.CLOUDFLARE_ACCOUNT_ID ?? '',
    process.env.CLOUDFLARE_API_TOKEN ?? ''
  );
}

let insightTimeseriesWorkerBindingResolver: (() => unknown | Promise<unknown>) | undefined;

/** Install the Worker-only D1 binding lookup from the Worker entrypoint. */
export function installInsightTimeseriesWorkerBindingResolver(
  resolver: () => unknown | Promise<unknown>
): void {
  if (typeof resolver !== 'function') throw new TypeError('Invalid D1 binding resolver');
  insightTimeseriesWorkerBindingResolver = resolver;
}

export async function resolveInsightTimeseriesWorkerBinding(): Promise<Database | null> {
  const binding = insightTimeseriesWorkerBindingResolver
    ? await insightTimeseriesWorkerBindingResolver()
    : null;
  return binding &&
    typeof binding === 'object' &&
    typeof (binding as Database).prepare === 'function'
    ? (binding as Database)
    : null;
}
