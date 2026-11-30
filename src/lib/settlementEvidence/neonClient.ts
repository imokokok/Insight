/**
 * Neon (Postgres) persistence for the settlement-evidence layer.
 *
 * The settlement tables are migrating off Turso (which is near its quota) onto
 * a serverless Postgres. Writes run Neon-first with a Turso fallback; reads
 * stay on Turso until the historical rows are migrated and
 * `NEON_SETTLEMENT_READ_ENABLED` is flipped on. The `neon()` HTTP query
 * function is used because it is pure `fetch`: it works identically from the
 * committed Node cron bundles and from the Cloudflare Workers runtime, with no
 * WebSocket proxy or native binary.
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
 * Read-path client. Returns the Neon query function only when the read
 * migration flag is explicitly enabled AND a connection string is configured.
 * Reads default to Turso — the flag is flipped only after the historical
 * settlement rows have been copied across, so a half-migrated read never
 * silently returns partial data.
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
