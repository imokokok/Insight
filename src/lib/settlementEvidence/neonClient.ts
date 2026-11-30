/**
 * Neon (Postgres) persistence for the settlement-evidence write path.
 *
 * The settlement tables are migrating their writes off Turso (which is near its
 * write quota) onto a serverless Postgres. Only the write path lives here for
 * now — reads still read Turso, where the historical rows remain. The `neon()`
 * HTTP query function is used because it is pure `fetch`: it works identically
 * from the committed Node cron bundles and from the Cloudflare Workers runtime,
 * with no WebSocket proxy or native binary.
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
