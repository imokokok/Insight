import type { MarketReferenceRow } from '@/lib/marketReference/collector';

// Node-only bridge for the D1 binding-shaped market-reference repository.
// A logical batch is encoded as one parameterized SQLite INSERT ... SELECT.
// No provider requests, fallback databases or schema creation occur here.
const DATABASE_ID = '393f8622-5292-4709-98f8-300e19502fb2';
// The repository INSERT has 18 columns in this exact order, including created_at.
// Keep this list synchronized with the repository migration and bindValues.
const INSERT_COLUMNS = [
  'snapshot_ts',
  'symbol',
  'quote',
  'exchange',
  'ref_price',
  'volume',
  'bid',
  'ask',
  'bid_ask_spread_pct',
  'data_age_seconds',
  'source_observed_at',
  'rights_scope',
  'rights_reference',
  'delivery_policy',
  'is_success',
  'error_message',
  'collector_version',
  'created_at',
];

interface QueryResult<T> {
  success: boolean;
  results: T[];
  meta: { changes: number };
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class MarketReferenceD1Http {
  constructor(
    private readonly accountId: string,
    private readonly token: string
  ) {
    if (!/^[0-9a-f]{32}$/i.test(accountId) || !token) throw new Error('D1 configuration missing');
  }
  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[]
  ): Promise<QueryResult<T>> {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/d1/database/${DATABASE_ID}/query`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql, params }),
        signal: AbortSignal.timeout(20_000),
      }
    );
    if (!response.ok) throw new Error(`D1 query HTTP ${response.status}`);
    const body: unknown = await response.json();
    if (
      !record(body) ||
      body.success !== true ||
      !Array.isArray(body.result) ||
      body.result.length !== 1
    ) {
      throw new Error('Invalid D1 response');
    }
    const result: unknown = body.result[0];
    if (
      !record(result) ||
      result.success !== true ||
      !Array.isArray(result.results) ||
      !record(result.meta) ||
      !Number.isSafeInteger(result.meta.changes) ||
      Number(result.meta.changes) < 0
    ) {
      throw new Error('Invalid D1 query result');
    }
    return result as unknown as QueryResult<T>;
  }
  // Read only the just-published timestamp and selected symbols. Verify
  // first-write-wins rows against the complete collector payload.
  async verifySnapshot(rows: readonly MarketReferenceRow[]): Promise<void> {
    if (!rows.length) return;
    if (rows.length > 32 || rows.some((row) => row.snapshot_ts !== rows[0]!.snapshot_ts)) {
      throw new Error('Invalid D1 readback scope');
    }
    const symbols = [...new Set(rows.map((row) => row.symbol))];
    const result = await this.query<Record<string, unknown>>(
      `SELECT ${INSERT_COLUMNS.slice(0, -1).join(', ')}
       FROM market_reference_snapshots WHERE snapshot_ts = ?
       AND symbol IN (SELECT value FROM json_each(?)) AND quote = 'USD' LIMIT 33`,
      [rows[0]!.snapshot_ts, JSON.stringify(symbols)]
    );
    if (result.results.length !== rows.length) throw new Error('D1 snapshot row count differs');
    const actual = new Map(
      result.results.map((row) => [
        JSON.stringify([row.snapshot_ts, row.symbol, row.quote, row.exchange]),
        row,
      ])
    );
    if (actual.size !== rows.length) throw new Error('Duplicate D1 snapshot rows');
    for (const row of rows) {
      const key = JSON.stringify([row.snapshot_ts, row.symbol, row.quote, row.exchange]);
      const saved = actual.get(key);
      const expected: Record<string, unknown> = {
        snapshot_ts: row.snapshot_ts,
        symbol: row.symbol,
        quote: row.quote,
        exchange: row.exchange,
        ref_price: row.ref_price,
        volume: row.volume,
        bid: row.bid ?? null,
        ask: row.ask ?? null,
        bid_ask_spread_pct: row.bid_ask_spread_pct,
        data_age_seconds: row.data_age_seconds,
        source_observed_at:
          row.source_observed_at == null ? null : new Date(row.source_observed_at).toISOString(),
        rights_scope: row.rights_scope ?? 'research-quarantined',
        rights_reference: row.rights_reference ?? null,
        delivery_policy: row.delivery_policy ?? 'not-authorized',
        is_success: row.is_success ? 1 : 0,
        error_message: row.error_message,
        collector_version: row.collector_version,
      };
      if (!saved || Object.entries(expected).some(([field, value]) => saved[field] !== value)) {
        throw new Error('D1 snapshot readback differs');
      }
    }
  }
  prepare(sql: string): HttpStatement {
    return new HttpStatement(sql);
  }
  async batch<T = Record<string, unknown>>(
    statements: HttpStatement[]
  ): Promise<
    Array<{
      success: boolean;
      results: T[];
      meta: { changes: number };
    }>
  > {
    if (statements.length < 1 || statements.length > 32) throw new Error('Invalid D1 batch size');
    // Only the repository's single-row INSERT is accepted. This is not a
    // general-purpose SQL translator.
    const expected = `INSERT INTO market_reference_snapshots (${INSERT_COLUMNS.join(', ')}) VALUES (${INSERT_COLUMNS.map(() => '?').join(', ')}) ON CONFLICT(snapshot_ts, symbol, quote, exchange) DO NOTHING`;
    const normalize = (sql: string) =>
      sql.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim();
    const values = statements.map((statement) => {
      if (
        normalize(statement.sql) !== expected ||
        statement.args.length !== INSERT_COLUMNS.length
      ) {
        throw new Error('Unexpected D1 batch statement');
      }
      return statement.args;
    });
    const json = JSON.stringify(values);
    if (Buffer.byteLength(json, 'utf8') > 256 * 1024)
      throw new Error('D1 batch exceeds byte limit');
    const select = INSERT_COLUMNS.map((_, index) => `json_extract(value, '$[${index}]')`).join(
      ', '
    );
    const result = await this.query<T>(
      `INSERT INTO market_reference_snapshots (${INSERT_COLUMNS.join(', ')})
       SELECT ${select} FROM json_each(?) WHERE 1
       ON CONFLICT(snapshot_ts, symbol, quote, exchange) DO NOTHING`,
      [json]
    );
    if (result.meta.changes > statements.length) throw new Error('Invalid D1 inserted count');
    // The repository consumes only the sum of changes. The API reports one
    // aggregate change count, so attach it to the first result; these are
    // not per-row outcomes and must never be used as such.
    return statements.map((_, index) => ({
      success: true,
      results: [] as T[],
      meta: { changes: index === 0 ? result.meta.changes : 0 },
    }));
  }
}
class HttpStatement {
  args: unknown[] = [];
  constructor(readonly sql: string) {}
  bind(...values: unknown[]): HttpStatement {
    this.args = values;
    return this;
  }
  async first<T = Record<string, unknown>>(): Promise<T | null> {
    throw new Error('Unsupported statement operation');
  }
  async all<T = Record<string, unknown>>(): Promise<{
    success: boolean;
    results: T[];
    meta: { changes: number };
  }> {
    throw new Error('Unsupported statement operation');
  }
  async run(): Promise<{ success: boolean; results: never[]; meta: { changes: number } }> {
    throw new Error('Unsupported statement operation');
  }
}
