/**
 * Neon (Postgres) client for settlement evidence.
 *
 * Settlement writes target Neon only. Reads require the explicit
 * NEON_SETTLEMENT_READ_ENABLED gate and a configured database URL; repository
 * callers fail closed when either prerequisite is missing. This client never
 * selects or falls back to Turso. The neon() HTTP query function is pure fetch,
 * so it works in Node cron bundles and Cloudflare Workers without a WebSocket
 * proxy or native binary.
 */

import { neon, type NeonQueryFunction } from '@neondatabase/serverless';

export interface NeonSettlementConfig {
  connectionString: string;
}

export function readNeonSettlementConfig(
  env: NodeJS.ProcessEnv = process.env
): NeonSettlementConfig | null {
  const connectionString = env.NEON_SETTLEMENT_DATABASE_URL?.trim();
  if (!connectionString) return null;
  return { connectionString };
}

let cachedSql: NeonQueryFunction<false, false> | undefined;

export function getNeonSettlementSql(
  env: NodeJS.ProcessEnv = process.env
): NeonQueryFunction<false, false> | null {
  const config = readNeonSettlementConfig(env);
  if (!config) return null;
  if (cachedSql === undefined) cachedSql = neon(config.connectionString);
  return cachedSql;
}

/**
 * Read-path client. Returns null unless the Neon read gate is explicitly
 * enabled and a connection string is configured. Repository callers treat
 * null as an error and never route reads to another database.
 */

export function getNeonSettlementReadSql(
  env: NodeJS.ProcessEnv = process.env
): NeonQueryFunction<false, false> | null {
  if (env.NEON_SETTLEMENT_READ_ENABLED !== 'true') return null;
  return getNeonSettlementSql(env);
}

/** Test seam; production code never discards a healthy cached client. */
export function resetNeonSettlementClientForTests(): void {
  cachedSql = undefined;
}

/**
 * Rewrite SQLite-style `?` placeholders as Postgres `$1..$n`, in order. The
 * settlement SQL uses `?` placeholders only — never inside a string literal —
 * so a positional rewrite is safe here.
 */
export function toPgPlaceholders(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}
