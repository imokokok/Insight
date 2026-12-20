// Node-only D1 bridge for the fixed protocol-risk SQL statements.
import { INSERT_RISK_MARKETS, READ_RISK_MARKET } from '@/lib/d1/morphoMarketRiskRepository';
import {
  ACTIVATE_RISK_PUBLICATION,
  CREATE_RISK_PUBLICATION,
  INSERT_RISK_ASSETS,
  READ_RISK_ACTIVE,
  READ_RISK_ASSETS,
  type RiskD1Database,
  type RiskD1Result,
  type RiskD1Statement,
} from '@/lib/d1/protocolRiskParamsRepository';

const DATABASE_ID = '393f8622-5292-4709-98f8-300e19502fb2';
const ARITY = new Map<string, number>([
  [CREATE_RISK_PUBLICATION, 4],
  [INSERT_RISK_ASSETS, 1],
  [INSERT_RISK_MARKETS, 1],
  [ACTIVATE_RISK_PUBLICATION, 1],
  [READ_RISK_ACTIVE, 0],
  [READ_RISK_ASSETS, 1],
  [READ_RISK_MARKET, 3],
]);
const WRITES = new Set([
  CREATE_RISK_PUBLICATION,
  INSERT_RISK_ASSETS,
  INSERT_RISK_MARKETS,
  ACTIVATE_RISK_PUBLICATION,
]);
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class ProtocolRiskD1Http implements RiskD1Database {
  constructor(
    private readonly account: string,
    private readonly token: string
  ) {
    if (!/^[0-9a-f]{32}$/i.test(account) || !token) throw new Error('D1 configuration missing');
  }
  prepare(sql: string): RiskD1Statement {
    if (!ARITY.has(sql)) throw new Error('Unexpected risk query');
    return new RiskStatement(sql, (args) => this.query(sql, args));
  }
  private async query(sql: string, params: (string | number)[]): Promise<RiskD1Result> {
    if (
      ARITY.get(sql) !== params.length ||
      params.some((p) =>
        typeof p === 'string' ? Buffer.byteLength(p, 'utf8') > 256 * 1024 : !Number.isSafeInteger(p)
      )
    )
      throw new Error('Invalid risk query parameters');
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.account}/d1/database/${DATABASE_ID}/query`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql, params }),
        signal: AbortSignal.timeout(20_000),
      }
    );
    if (!response.ok) throw new Error(`D1 risk query HTTP ${response.status}`);
    const body: unknown = await response.json();
    if (
      !record(body) ||
      body.success !== true ||
      !Array.isArray(body.result) ||
      body.result.length !== 1
    )
      throw new Error('Invalid D1 risk response');
    const result: unknown = body.result[0];
    if (
      !record(result) ||
      result.success !== true ||
      !Array.isArray(result.results) ||
      result.results.length > 4097 ||
      !record(result.meta) ||
      !Number.isSafeInteger(result.meta.changes) ||
      Number(result.meta.changes) < 0
    )
      throw new Error('Invalid D1 risk result');
    return result as unknown as RiskD1Result;
  }
}
class RiskStatement implements RiskD1Statement {
  private args: (string | number)[] = [];
  constructor(
    private readonly sql: string,
    private readonly execute: (args: (string | number)[]) => Promise<RiskD1Result>
  ) {}
  bind(...args: (string | number)[]): RiskD1Statement {
    this.args = args;
    return this;
  }
  async first<T = Record<string, unknown>>(): Promise<T | null> {
    if (WRITES.has(this.sql)) throw new Error('Unexpected risk query operation');
    const result = await this.execute(this.args);
    if (!result.results || result.results.length > 1) throw new Error('Invalid single risk result');
    return (result.results[0] as T | undefined) ?? null;
  }
  async all<T = Record<string, unknown>>(): Promise<RiskD1Result<T>> {
    if (WRITES.has(this.sql)) throw new Error('Unexpected risk query operation');
    return (await this.execute(this.args)) as RiskD1Result<T>;
  }
  async run(): Promise<RiskD1Result> {
    if (!WRITES.has(this.sql)) throw new Error('Unexpected risk query operation');
    return this.execute(this.args);
  }
}
