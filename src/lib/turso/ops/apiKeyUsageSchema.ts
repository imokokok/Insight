import type { Client } from '@libsql/client';

export const API_KEY_USAGE_SCHEMA_VERSION = 1;

const API_KEY_USAGE_SCHEMA_RECHECK_MS = 5 * 60_000;
const schemaEnsures = new WeakMap<Client, { promise: Promise<void>; expiresAt: number }>();

// Keep usage-only tables out of the shared ops schema: scheduled Cron bundles
// import that schema, while these tables are owned by API/DO runtime traffic.
const API_KEY_USAGE_DDL = [
  `CREATE TABLE IF NOT EXISTS api_key_usage_schema_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS api_key_usage_hourly (
    api_key_hash TEXT NOT NULL CHECK (length(api_key_hash) = 64),
    hour_start TEXT NOT NULL,
    metrics_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (api_key_hash, hour_start)
  )`,
  `CREATE INDEX IF NOT EXISTS api_key_usage_hourly_hour_idx
     ON api_key_usage_hourly (hour_start, api_key_hash)`,
  `CREATE TABLE IF NOT EXISTS api_key_usage_retention_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    cleanup_after_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS api_key_usage_capacity_drops (
    shard_id TEXT NOT NULL CHECK (length(shard_id) = 2),
    hour_start TEXT NOT NULL,
    dropped_count INTEGER NOT NULL CHECK (dropped_count > 0),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (shard_id, hour_start)
  )`,
  `CREATE INDEX IF NOT EXISTS api_key_usage_capacity_drops_hour_idx
     ON api_key_usage_capacity_drops (hour_start, shard_id)`,
];

export function apiKeyUsageMigrations(): readonly string[] {
  return API_KEY_USAGE_DDL;
}

export async function isApiKeyUsageSchemaCurrent(client: Client): Promise<boolean> {
  try {
    const result = await client.execute(
      'SELECT version FROM api_key_usage_schema_meta WHERE id = 1'
    );
    return Number(result.rows[0]?.version) === API_KEY_USAGE_SCHEMA_VERSION;
  } catch {
    return false;
  }
}

export async function ensureApiKeyUsageSchema(client: Client): Promise<void> {
  const existing = schemaEnsures.get(client);
  if (existing && existing.expiresAt > Date.now()) return existing.promise;

  const pending = applyApiKeyUsageSchema(client);
  const entry = { promise: pending, expiresAt: Number.POSITIVE_INFINITY };
  schemaEnsures.set(client, entry);
  try {
    await pending;
    entry.expiresAt = Date.now() + API_KEY_USAGE_SCHEMA_RECHECK_MS;
  } catch (error) {
    if (schemaEnsures.get(client) === entry) schemaEnsures.delete(client);
    throw error;
  }
}

async function applyApiKeyUsageSchema(client: Client): Promise<void> {
  await client.execute(API_KEY_USAGE_DDL[0]);
  if (await isApiKeyUsageSchemaCurrent(client)) return;

  for (const ddl of API_KEY_USAGE_DDL.slice(1)) await client.execute(ddl);
  await client.execute(
    `INSERT INTO api_key_usage_schema_meta (id, version) VALUES (1, ${API_KEY_USAGE_SCHEMA_VERSION})
     ON CONFLICT(id) DO UPDATE SET version = excluded.version`
  );
}
