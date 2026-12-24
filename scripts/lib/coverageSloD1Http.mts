// Node-only adapter for fixed coverage statements. No arbitrary SQL is accepted.
import {
  DELETE_EXPIRED_COVERAGE_SAMPLES,
  INSERT_COVERAGE_SAMPLE,
  INSERT_COVERAGE_TARGET,
  READ_COVERAGE_COUNTS,
  READ_COVERAGE_HISTORY,
  READ_COVERAGE_LATEST,
  READ_COVERAGE_ROLLOUT,
  READ_COVERAGE_SAMPLE,
  READ_COVERAGE_TARGET,
  type CoverageD1Database,
  type CoverageD1Result,
  type CoverageD1Statement,
} from '@/lib/d1/coverageSloRepository';

const DATABASE_ID = '393f8622-5292-4709-98f8-300e19502fb2';
const ARITY = new Map<string, number>([
  [DELETE_EXPIRED_COVERAGE_SAMPLES, 2],
  [READ_COVERAGE_ROLLOUT, 2],
  [INSERT_COVERAGE_TARGET, 6],
  [READ_COVERAGE_TARGET, 1],
  [READ_COVERAGE_SAMPLE, 3],
  [INSERT_COVERAGE_SAMPLE, 8],
  [READ_COVERAGE_COUNTS, 4],
  [READ_COVERAGE_LATEST, 4],
  [READ_COVERAGE_HISTORY, 4],
]);
const WRITES = new Set([
  DELETE_EXPIRED_COVERAGE_SAMPLES,
  INSERT_COVERAGE_TARGET,
  INSERT_COVERAGE_SAMPLE,
]);
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class CoverageSloD1Http implements CoverageD1Database {
  constructor(
    private readonly account: string,
    private readonly token: string,
    private readonly signal?: AbortSignal
  ) {
    if (!/^[0-9a-f]{32}$/i.test(account) || !token)
      throw new Error('COVERAGE_D1_CONFIGURATION_MISSING');
  }
  prepare(sql: string): CoverageStatement {
    if (!ARITY.has(sql)) throw new Error('COVERAGE_D1_QUERY_INVALID');
    return new CoverageStatement(this, sql);
  }
  async query(sql: string, args: unknown[]): Promise<CoverageD1Result> {
    if (
      ARITY.get(sql) !== args.length ||
      args.some((v) =>
        typeof v === 'string' ? Buffer.byteLength(v, 'utf8') > 262144 : !Number.isSafeInteger(v)
      )
    )
      throw new Error('COVERAGE_D1_QUERY_INVALID');
    const timeout = AbortSignal.timeout(20_000);
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.account}/d1/database/${DATABASE_ID}/query`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql, params: args }),
        signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
      }
    );
    if (!response.ok) throw new Error('COVERAGE_D1_HTTP_FAILED');
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > 20 * 1024 * 1024) throw new Error('COVERAGE_D1_RESPONSE_INVALID');
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (
      !record(body) ||
      body.success !== true ||
      !Array.isArray(body.result) ||
      body.result.length !== 1
    )
      throw new Error('COVERAGE_D1_RESPONSE_INVALID');
    const result: unknown = body.result[0];
    if (
      !record(result) ||
      result.success !== true ||
      !Array.isArray(result.results) ||
      result.results.length > 501 ||
      !record(result.meta) ||
      !Number.isSafeInteger(result.meta.changes) ||
      Number(result.meta.changes) < 0
    )
      throw new Error('COVERAGE_D1_RESPONSE_INVALID');
    return result as unknown as CoverageD1Result;
  }
}

class CoverageStatement implements CoverageD1Statement {
  private args: unknown[] = [];
  constructor(
    private readonly db: CoverageSloD1Http,
    readonly sql: string
  ) {}
  bind(...values: unknown[]): CoverageStatement {
    this.args = values;
    return this;
  }
  async first<T = Record<string, unknown>>(): Promise<T | null> {
    if (WRITES.has(this.sql)) throw new Error('COVERAGE_D1_QUERY_INVALID');
    const result = await this.db.query(this.sql, this.args);
    if (!result.results || result.results.length > 1)
      throw new Error('COVERAGE_D1_RESPONSE_INVALID');
    return (result.results[0] as T | undefined) ?? null;
  }
  async all<T = Record<string, unknown>>(): Promise<CoverageD1Result<T>> {
    if (WRITES.has(this.sql)) throw new Error('COVERAGE_D1_QUERY_INVALID');
    return (await this.db.query(this.sql, this.args)) as CoverageD1Result<T>;
  }
  async run(): Promise<CoverageD1Result> {
    if (!WRITES.has(this.sql)) throw new Error('COVERAGE_D1_QUERY_INVALID');
    return this.db.query(this.sql, this.args);
  }
}
