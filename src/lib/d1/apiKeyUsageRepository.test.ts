import { createClient, type Client, type InValue } from '@libsql/client';

import {
  API_USAGE_D1_FLUSH_MAX_ROWS,
  API_USAGE_D1_RETENTION_ROWS_PER_BATCH,
  API_USAGE_OPS_PAGE_ROWS,
  API_USAGE_OPS_WINDOW_MAX_BYTES,
  API_USAGE_USER_WINDOW_MAX_ROWS,
  getApiKeyUsageD1DatabaseFromEnvironment,
  flushApiKeyUsageHourlySnapshots,
  normalizeApiUsageEndpoint,
  readApiKeyUsageForKey,
  readApiKeyUsageWindow,
  readApiKeyUsageWindowWithDrops,
  summarizeApiKeyUsageRows,
  trimApiKeyUsageRetention,
  upsertApiKeyUsageHourlySnapshots,
  type ApiUsageD1Database,
  type ApiUsageD1PreparedStatement,
  type ApiUsageD1Result,
  type ApiKeyUsageHourlySnapshot,
  type D1BoundValue,
} from './apiKeyUsageRepository';

interface TestStatement extends ApiUsageD1PreparedStatement {
  sql: string;
  values: D1BoundValue[];
}

function makeD1Adapter(client: Client): ApiUsageD1Database {
  const makeStatement = (sql: string, values: D1BoundValue[] = []): TestStatement => ({
    sql,
    values,
    bind(...nextValues: D1BoundValue[]) {
      return makeStatement(sql, nextValues);
    },
    async all<Row>() {
      const result = await client.execute({ sql, args: values as InValue[] });
      return {
        success: true,
        results: result.rows as unknown as Row[],
        meta: { changes: Number(result.rowsAffected ?? 0) },
      };
    },
  });
  return {
    prepare: (sql) => makeStatement(sql),
    async batch(statements) {
      const results = await client.batch(
        (statements as TestStatement[]).map(({ sql, values }) => ({
          sql,
          args: values as InValue[],
        })),
        'write'
      );
      return results.map(
        (result): ApiUsageD1Result<Record<string, unknown>> => ({
          success: true,
          results: result.rows as unknown as Record<string, unknown>[],
          meta: { changes: Number(result.rowsAffected ?? 0) },
        })
      );
    },
  };
}

const HOUR_MS = 60 * 60 * 1000;
const API_KEY_HASH = 'a'.repeat(64);
const BASE_HOUR = '2026-12-06T00:00:00.000Z';

function snapshot(
  apiKeyHash = API_KEY_HASH,
  hourStart = BASE_HOUR,
  requests = 2
): ApiKeyUsageHourlySnapshot {
  return {
    apiKeyHash,
    hourStart,
    metricsJson: JSON.stringify({
      '/api/v1/prices': {
        requests,
        errors: requests > 1 ? 1 : 0,
        latencySumMs: 35,
        latencyHistogram: Array.from({ length: 24 }, (_, index) => (index === 3 ? requests : 0)),
      },
    }),
  };
}

async function insertRawHourlyRows(
  client: Client,
  rows: ApiKeyUsageHourlySnapshot[]
): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += 100) {
    await client.batch(
      rows.slice(offset, offset + 100).map((row) => ({
        sql: `INSERT INTO api_key_usage_hourly(api_key_hash, hour_start, metrics_json, updated_at)
              VALUES (?, ?, ?, ?)`,
        args: [row.apiKeyHash, row.hourStart, row.metricsJson, row.hourStart],
      })),
      'write'
    );
  }
}

async function insertRawDropRows(
  client: Client,
  rows: Array<{ shardId: string; hourStart: string; droppedCount: number }>
): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += 100) {
    await client.batch(
      rows.slice(offset, offset + 100).map((row) => ({
        sql: `INSERT INTO api_key_usage_capacity_drops(shard_id, hour_start, dropped_count, updated_at)
              VALUES (?, ?, ?, ?)`,
        args: [row.shardId, row.hourStart, row.droppedCount, row.hourStart],
      })),
      'write'
    );
  }
}

let client: Client;
let database: ApiUsageD1Database;

beforeAll(async () => {
  client = createClient({ url: 'file::memory:' });
  database = makeD1Adapter(client);
  await client.batch(
    [
      `CREATE TABLE api_key_usage_hourly (
        api_key_hash TEXT NOT NULL,
        hour_start TEXT NOT NULL,
        metrics_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (api_key_hash, hour_start)
      )`,
      `CREATE TABLE api_key_usage_capacity_drops (
        shard_id TEXT NOT NULL,
        hour_start TEXT NOT NULL,
        dropped_count INTEGER NOT NULL CHECK (dropped_count > 0),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (shard_id, hour_start)
      )`,
      `CREATE TABLE api_key_usage_retention_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cleanup_after_ms INTEGER NOT NULL
      )`,
    ].map((sql) => ({ sql, args: [] })),
    'write'
  );
});

afterAll(() => client.close());

beforeEach(async () => {
  await client.execute('DELETE FROM api_key_usage_hourly');
  await client.execute('DELETE FROM api_key_usage_capacity_drops');
  await client.execute('DELETE FROM api_key_usage_retention_state');
});

describe('D1 API usage snapshots', () => {
  it('replaces an absolute snapshot on replay and batches at most 25 + 25 rows together', async () => {
    await upsertApiKeyUsageHourlySnapshots(database, [snapshot(API_KEY_HASH, BASE_HOUR, 2)]);
    await upsertApiKeyUsageHourlySnapshots(database, [snapshot(API_KEY_HASH, BASE_HOUR, 5)]);
    const replayed = await client.execute(
      'SELECT metrics_json FROM api_key_usage_hourly WHERE api_key_hash = ?',
      [API_KEY_HASH]
    );
    expect(JSON.parse(String(replayed.rows[0].metrics_json))['/api/v1/prices'].requests).toBe(5);

    const hourly = Array.from({ length: 25 }, (_, index) =>
      snapshot(index.toString(16).padStart(64, '0'), BASE_HOUR, 1)
    );
    const drops = Array.from({ length: 25 }, (_, index) => ({
      shardId: index.toString(16).padStart(2, '0'),
      hourStart: BASE_HOUR,
      droppedCount: index + 1,
    }));
    const batch = jest.spyOn(database, 'batch');
    await expect(flushApiKeyUsageHourlySnapshots(database, hourly, drops)).resolves.toBe(
      API_USAGE_D1_FLUSH_MAX_ROWS
    );
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0][0]).toHaveLength(50);
    batch.mockRestore();
  });

  it('enforces the 32-endpoint and 64 KiB snapshot limits before D1 writes', async () => {
    const batch = jest.spyOn(database, 'batch');
    const oversized = snapshot();
    oversized.metricsJson += ' '.repeat(
      64 * 1024 + 1 - new TextEncoder().encode(oversized.metricsJson).byteLength
    );
    await expect(upsertApiKeyUsageHourlySnapshots(database, [oversized])).rejects.toThrow(
      '64 KiB row bound'
    );

    const aggregate = {
      requests: 1,
      errors: 0,
      latencySumMs: 1,
      latencyHistogram: Array.from({ length: 24 }, (_, index) => (index === 1 ? 1 : 0)),
    };
    const tooManyEndpoints = Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`/api/v1/group-${index}`, aggregate])
    );
    await expect(
      upsertApiKeyUsageHourlySnapshots(database, [
        { ...snapshot(), metricsJson: JSON.stringify(tooManyEndpoints) },
      ])
    ).rejects.toThrow('too many endpoints');
    expect(batch).not.toHaveBeenCalled();
    batch.mockRestore();
  });

  it('rejects an over-width table batch before calling D1', async () => {
    const batch = jest.spyOn(database, 'batch');
    await expect(
      upsertApiKeyUsageHourlySnapshots(
        database,
        Array.from({ length: 26 }, (_, index) =>
          snapshot(index.toString(16).padStart(64, '0'), BASE_HOUR, 1)
        )
      )
    ).rejects.toThrow('25 hourly rows');
    expect(batch).not.toHaveBeenCalled();
    batch.mockRestore();
  });

  it('requires the expected Worker binding and preserves endpoint privacy normalization', () => {
    expect(getApiKeyUsageD1DatabaseFromEnvironment({ INSIGHT_TIMESERIES: database })).toBe(
      database
    );
    expect(() => getApiKeyUsageD1DatabaseFromEnvironment({})).toThrow(
      'API_USAGE_D1_BINDING_UNAVAILABLE'
    );
    expect(normalizeApiUsageEndpoint('/api/v1/users/customer-123')).toBe('/api/v1/users');
    expect(normalizeApiUsageEndpoint('/api/v1/prices/BTC')).toBe('/api/v1/prices');
  });
});

describe('D1 API usage readers', () => {
  it('reads at most 168 per-key rows through ordered keyset pages and summarizes the chart shape', async () => {
    const sinceMs = Date.parse(BASE_HOUR);
    const rows = Array.from({ length: API_USAGE_USER_WINDOW_MAX_ROWS }, (_, index) =>
      snapshot(API_KEY_HASH, new Date(sinceMs + index * HOUR_MS).toISOString(), 1)
    );
    await insertRawHourlyRows(client, rows);
    const all = jest.spyOn(database, 'prepare');
    const result = await readApiKeyUsageForKey(
      database,
      API_KEY_HASH,
      BASE_HOUR,
      new Date(sinceMs + API_USAGE_USER_WINDOW_MAX_ROWS * HOUR_MS).toISOString()
    );
    expect(result).toHaveLength(168);
    expect(all.mock.calls.every(([sql]) => sql.includes('ORDER BY hour_start ASC'))).toBe(true);
    expect(all.mock.calls.every(([sql]) => sql.includes('LIMIT ?'))).toBe(true);
    expect(all).toHaveBeenCalledTimes(7);
    expect(summarizeApiKeyUsageRows(result).total).toBe(168);
    all.mockRestore();
  });

  it('rejects a per-key result over 168 rows', async () => {
    const sinceMs = Date.parse(BASE_HOUR);
    await insertRawHourlyRows(
      client,
      Array.from({ length: 169 }, (_, index) =>
        snapshot(API_KEY_HASH, new Date(sinceMs + index * HOUR_MS).toISOString(), 1)
      )
    );
    await expect(
      readApiKeyUsageForKey(
        database,
        API_KEY_HASH,
        BASE_HOUR,
        new Date(sinceMs + 169 * HOUR_MS).toISOString()
      )
    ).rejects.toThrow('API_USAGE_KEY_WINDOW_LIMIT_EXCEEDED');
  });

  it('uses 50-row keyset pages and enforces the shared ops row cap with drops', async () => {
    await insertRawHourlyRows(
      client,
      Array.from({ length: 10_000 }, (_, index) =>
        snapshot((index + 1).toString(16).padStart(64, '0'), BASE_HOUR, 1)
      )
    );
    const prepare = jest.spyOn(database, 'prepare');
    const rows = await readApiKeyUsageWindow(database, BASE_HOUR, '2026-12-06T01:00:00.000Z');
    expect(rows).toHaveLength(10_000);
    expect(prepare.mock.calls.every(([sql]) => sql.includes('ORDER BY hour_start ASC'))).toBe(true);
    expect(prepare.mock.calls.every(([sql]) => sql.includes('LIMIT ?'))).toBe(true);
    expect(prepare).toHaveBeenCalledTimes(201);
    prepare.mockRestore();

    await insertRawDropRows(client, [{ shardId: 'fe', hourStart: BASE_HOUR, droppedCount: 3 }]);
    await expect(
      readApiKeyUsageWindowWithDrops(database, BASE_HOUR, '2026-12-06T01:00:00.000Z')
    ).rejects.toThrow('API_USAGE_WINDOW_LIMIT_EXCEEDED');
  });

  it('enforces the 16 MiB serialized ops window byte cap', async () => {
    const padded = snapshot();
    padded.metricsJson += ' '.repeat(
      63 * 1024 - new TextEncoder().encode(padded.metricsJson).byteLength
    );
    await insertRawHourlyRows(
      client,
      Array.from({ length: 270 }, (_, index) =>
        snapshot((index + 1).toString(16).padStart(64, '0'), BASE_HOUR, 1)
      ).map((row) => ({ ...row, metricsJson: padded.metricsJson }))
    );
    await expect(
      readApiKeyUsageWindow(database, BASE_HOUR, '2026-12-06T01:00:00.000Z')
    ).rejects.toThrow('API_USAGE_WINDOW_BYTE_LIMIT_EXCEEDED');
    expect(API_USAGE_OPS_WINDOW_MAX_BYTES).toBe(16 * 1024 * 1024);
    expect(API_USAGE_OPS_PAGE_ROWS).toBe(50);
  });
});

describe('D1 API usage retention lease', () => {
  it('deletes at most one bounded batch per table and leases the next run across DOs', async () => {
    const oldHour = '2026-07-01T00:00:00.000Z';
    await insertRawHourlyRows(
      client,
      Array.from({ length: 250 }, (_, index) =>
        snapshot(
          index.toString(16).padStart(64, '0'),
          new Date(Date.parse(oldHour) + index * HOUR_MS).toISOString(),
          1
        )
      )
    );
    await insertRawDropRows(
      client,
      Array.from({ length: 30 }, (_, index) => ({
        shardId: (index % 256).toString(16).padStart(2, '0'),
        hourStart: new Date(Date.parse(oldHour) + Math.floor(index / 256) * HOUR_MS).toISOString(),
        droppedCount: index + 1,
      }))
    );
    const now = Date.parse('2026-12-06T00:00:00.000Z');
    const batch = jest.spyOn(database, 'batch');
    const first = await trimApiKeyUsageRetention(database, now, 90);
    expect(first).toEqual({
      deleted: 130,
      moreDue: true,
      nextRunAt: now + 60_000,
    });
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0][0]).toHaveLength(2);
    expect(API_USAGE_D1_RETENTION_ROWS_PER_BATCH).toBe(100);

    const leased = await trimApiKeyUsageRetention(database, now + 1_000, 90);
    expect(leased).toEqual({ deleted: 0, moreDue: false, nextRunAt: now + 60_000 });

    const second = await trimApiKeyUsageRetention(database, now + 60_000, 90);
    expect(second.deleted).toBe(100);
    expect(second.moreDue).toBe(true);
    expect(second.nextRunAt).toBe(now + 120_000);

    const drained = await trimApiKeyUsageRetention(database, now + 120_000, 90);
    expect(drained.deleted).toBe(50);
    expect(drained.moreDue).toBe(false);
    expect(drained.nextRunAt).toBe(now + 120_000 + 24 * 60 * 60 * 1000);
    expect(batch).toHaveBeenCalledTimes(3);
    batch.mockRestore();
  });
});
