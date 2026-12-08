import { createClient, type Client } from '@libsql/client';

import {
  API_USAGE_OPS_PAGE_ROWS,
  API_USAGE_USER_WINDOW_MAX_BYTES,
  parseApiKeyUsageMetrics,
  normalizeApiUsageEndpoint,
  readApiKeyUsageForKey,
  readApiKeyUsageDroppedWindow,
  readApiKeyUsageWindow,
  readApiKeyUsageWindowWithDrops,
  summarizeApiKeyUsageRows,
  trimApiKeyUsageRetention,
  upsertApiKeyUsageCapacityDrops,
  upsertApiKeyUsageHourlySnapshots,
  type ApiKeyUsageHourlySnapshot,
} from '@/lib/turso/ops/apiKeyUsageRepository';
import { createTursoOpsClient, readTursoOpsConfig } from '@/lib/turso/ops/client';
import { ensureTursoOpsSchema, TURSO_OPS_SCHEMA_VERSION } from '@/lib/turso/ops/schema';

const mockCreateWebClient = jest.fn((options: unknown) => ({ options }));

jest.mock('@libsql/client/web', () => ({
  createClient: (...args: unknown[]) => mockCreateWebClient(...args),
}));

let client: Client;

const apiKeyHashA = 'a'.repeat(64);
const apiKeyHashB = 'b'.repeat(64);

function snapshot(
  apiKeyHash = apiKeyHashA,
  hourStart = '2026-12-06T10:00:00.000Z',
  requests = 2
): ApiKeyUsageHourlySnapshot {
  return {
    apiKeyHash,
    hourStart,
    metricsJson: JSON.stringify({
      '/api/v1/prices': {
        requests,
        errors: 1,
        latencySumMs: 35,
        latencyHistogram: Array.from({ length: 24 }, (_, index) => (index === 3 ? requests : 0)),
      },
    }),
  };
}

function paddedSnapshot(
  apiKeyHash: string,
  hourStart: string,
  targetBytes = 63 * 1024
): ApiKeyUsageHourlySnapshot {
  const row = snapshot(apiKeyHash, hourStart, 1);
  const currentBytes = new TextEncoder().encode(row.metricsJson).byteLength;
  row.metricsJson = `${row.metricsJson}${' '.repeat(targetBytes - currentBytes)}`;
  if (new TextEncoder().encode(row.metricsJson).byteLength > 64 * 1024) {
    throw new Error('test row exceeds persisted row cap');
  }
  return row;
}

async function insertInBatches(rows: ApiKeyUsageHourlySnapshot[]): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += 100) {
    await upsertApiKeyUsageHourlySnapshots(client, rows.slice(offset, offset + 100));
  }
}

beforeAll(async () => {
  client = createClient({ url: 'file::memory:' });
  await ensureTursoOpsSchema(client);
});

afterAll(() => {
  client.close();
});

beforeEach(async () => {
  await client.execute('DELETE FROM api_key_usage_hourly');
  await client.execute('DELETE FROM api_key_usage_capacity_drops');
  await client.execute('DELETE FROM api_key_usage_retention_state');
});

describe('Turso API usage hourly snapshots', () => {
  it('upgrades a v11 database and creates the new usage tables', async () => {
    const migrationClient = createClient({ url: 'file::memory:' });
    await migrationClient.execute(
      `CREATE TABLE ops_schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`
    );
    await migrationClient.execute(
      `INSERT INTO ops_schema_meta(key, value) VALUES ('schema_version', '11')`
    );

    await ensureTursoOpsSchema(migrationClient);

    const version = await migrationClient.execute(
      `SELECT value FROM ops_schema_meta WHERE key = 'schema_version'`
    );
    const usageTable = await migrationClient.execute(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'api_key_usage_hourly'`
    );
    const dropsTable = await migrationClient.execute(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'api_key_usage_capacity_drops'`
    );
    expect(TURSO_OPS_SCHEMA_VERSION).toBe(12);
    expect(version.rows[0]?.value).toBe('12');
    expect(usageTable.rows).toHaveLength(1);
    expect(dropsTable.rows).toHaveLength(1);
    await migrationClient.close();
  });

  it('normalizes dynamic paths and rejects unnormalized endpoint labels', () => {
    expect(normalizeApiUsageEndpoint('/api/v1/users/unique-user-id')).toBe('/api/v1/users');
    expect(normalizeApiUsageEndpoint('/mcp/tools/get_prices')).toBe('/mcp/tools');
    expect(normalizeApiUsageEndpoint(`/api/v1/${'x'.repeat(200)}`)).toBe('__other__');
    expect(() =>
      parseApiKeyUsageMetrics({
        '/api/v1/users/unique-user-id': {
          requests: 1,
          errors: 0,
          latencySumMs: 1,
          latencyHistogram: Array.from({ length: 24 }, (_, index) => (index === 1 ? 1 : 0)),
        },
      })
    ).toThrow('Invalid API usage endpoint label');
  });

  it('upserts shard/hour dropped counters absolutely and bounds combined overflow reads', async () => {
    const first = { shardId: '0a', hourStart: '2026-12-06T10:00:00.000Z', droppedCount: 3 };
    const second = { shardId: '0b', hourStart: '2026-12-06T10:00:00.000Z', droppedCount: 4 };
    await upsertApiKeyUsageCapacityDrops(client, [first]);
    await upsertApiKeyUsageCapacityDrops(client, [first]);
    await expect(
      readApiKeyUsageDroppedWindow(
        client,
        '2026-12-06T10:00:00.000Z',
        '2026-12-06T11:00:00.000Z',
        1
      )
    ).resolves.toMatchObject({ droppedCount: 3, rowsRead: 1 });

    await upsertApiKeyUsageCapacityDrops(client, [second]);
    await expect(
      readApiKeyUsageDroppedWindow(
        client,
        '2026-12-06T10:00:00.000Z',
        '2026-12-06T11:00:00.000Z',
        1
      )
    ).rejects.toThrow('API_USAGE_WINDOW_LIMIT_EXCEEDED');
    await expect(
      readApiKeyUsageDroppedWindow(
        client,
        '2026-12-06T10:00:00.000Z',
        '2026-12-06T11:00:00.000Z',
        0
      )
    ).rejects.toThrow('API_USAGE_WINDOW_LIMIT_EXCEEDED');
  });

  it('builds the alarm client from explicit Durable Object environment bindings', () => {
    const bindings = {
      TURSO_PRICE_DATABASE_URL: 'https://example.turso.invalid',
      TURSO_PRICE_AUTH_TOKEN: 'local-test-token',
    };
    expect(readTursoOpsConfig(bindings)).toEqual({
      url: 'https://example.turso.invalid',
      authToken: 'local-test-token',
    });

    createTursoOpsClient(bindings);

    expect(mockCreateWebClient).toHaveBeenCalledWith({
      url: 'https://example.turso.invalid',
      authToken: 'local-test-token',
      concurrency: 4,
    });
  });

  it('upserts absolute snapshots idempotently under a stable key and hour', async () => {
    await upsertApiKeyUsageHourlySnapshots(client, [snapshot()]);
    await upsertApiKeyUsageHourlySnapshots(client, [snapshot()]);

    let result = await client.execute(
      `SELECT api_key_hash, hour_start, metrics_json
       FROM api_key_usage_hourly WHERE api_key_hash = ?`,
      [apiKeyHashA]
    );
    expect(result.rows).toHaveLength(1);
    expect(
      parseApiKeyUsageMetrics(String(result.rows[0].metrics_json))['/api/v1/prices'].requests
    ).toBe(2);

    await upsertApiKeyUsageHourlySnapshots(client, [
      snapshot(apiKeyHashA, '2026-12-06T10:00:00.000Z', 7),
    ]);
    result = await client.execute(
      'SELECT metrics_json FROM api_key_usage_hourly WHERE api_key_hash = ?',
      [apiKeyHashA]
    );
    expect(
      parseApiKeyUsageMetrics(String(result.rows[0].metrics_json))['/api/v1/prices'].requests
    ).toBe(7);
  });

  it('reads one key on the indexed hour window and keyset-pages global rows', async () => {
    await upsertApiKeyUsageHourlySnapshots(client, [
      snapshot(apiKeyHashB, '2026-12-06T10:00:00.000Z'),
      snapshot(apiKeyHashA, '2026-12-06T10:00:00.000Z'),
      snapshot(apiKeyHashA, '2026-12-06T11:00:00.000Z', 4),
    ]);

    const byKey = await readApiKeyUsageForKey(
      client,
      apiKeyHashA,
      '2026-12-06T11:00:00.000Z',
      '2026-12-06T12:00:00.000Z'
    );
    expect(byKey.map((row) => row.hourStart)).toEqual(['2026-12-06T11:00:00.000Z']);
    const all = await readApiKeyUsageWindow(
      client,
      '2026-12-06T10:00:00.000Z',
      '2026-12-06T12:00:00.000Z',
      1
    );
    expect(all.map((row) => [row.hourStart, row.apiKeyHash])).toEqual([
      ['2026-12-06T10:00:00.000Z', apiKeyHashA],
      ['2026-12-06T10:00:00.000Z', apiKeyHashB],
      ['2026-12-06T11:00:00.000Z', apiKeyHashA],
    ]);
  });

  it('excludes the open through-hour for both usage and capacity-drop counters', async () => {
    await upsertApiKeyUsageHourlySnapshots(client, [
      snapshot(apiKeyHashA, '2026-12-06T10:00:00.000Z', 2),
      snapshot(apiKeyHashA, '2026-12-06T11:00:00.000Z', 3),
      snapshot(apiKeyHashA, '2026-12-06T12:00:00.000Z', 99),
    ]);
    await upsertApiKeyUsageCapacityDrops(client, [
      { shardId: '0a', hourStart: '2026-12-06T10:00:00.000Z', droppedCount: 2 },
      { shardId: '0a', hourStart: '2026-12-06T12:00:00.000Z', droppedCount: 99 },
    ]);

    const window = await readApiKeyUsageWindowWithDrops(
      client,
      '2026-12-06T10:00:00.000Z',
      '2026-12-06T12:00:00.000Z'
    );

    expect(window.rows.map((row) => row.hourStart)).toEqual([
      '2026-12-06T10:00:00.000Z',
      '2026-12-06T11:00:00.000Z',
    ]);
    expect(window.droppedCount).toBe(2);
  });

  it('bounds each SQL page and rejects per-key reads over the total byte cap', async () => {
    const rows = Array.from({ length: 131 }, (_, index) =>
      paddedSnapshot(
        apiKeyHashA,
        new Date(Date.parse('2026-11-01T00:00:00.000Z') + index * 60 * 60 * 1000).toISOString()
      )
    );
    await insertInBatches(rows);

    const execute = jest.spyOn(client, 'execute');
    await expect(
      readApiKeyUsageForKey(
        client,
        apiKeyHashA,
        '2026-11-01T00:00:00.000Z',
        new Date(Date.parse('2026-11-01T00:00:00.000Z') + 131 * 60 * 60 * 1000).toISOString()
      )
    ).rejects.toThrow('API_USAGE_KEY_WINDOW_BYTE_LIMIT_EXCEEDED');
    const usageReads = execute.mock.calls.filter(
      ([arg]) =>
        typeof arg === 'object' &&
        arg !== null &&
        'sql' in arg &&
        String((arg as { sql: string }).sql).includes('FROM api_key_usage_hourly')
    );
    expect(usageReads.length).toBeGreaterThan(1);
    expect(
      usageReads.every(([arg]) => Number((arg as { args: unknown[] }).args.at(-1)) <= 25)
    ).toBe(true);
    expect(API_USAGE_USER_WINDOW_MAX_BYTES).toBe(8 * 1024 * 1024);
    execute.mockRestore();
  });

  it('preserves user totals grouped by UTC date and endpoint', async () => {
    await upsertApiKeyUsageHourlySnapshots(client, [
      snapshot(apiKeyHashA, '2026-12-06T10:00:00.000Z', 2),
      {
        apiKeyHash: apiKeyHashA,
        hourStart: '2026-12-07T00:00:00.000Z',
        metricsJson: JSON.stringify({
          '/api/v1/prices': {
            requests: 3,
            errors: 0,
            latencySumMs: 12,
            latencyHistogram: Array.from({ length: 24 }, (_, index) => (index === 3 ? 3 : 0)),
          },
          '/api/v1/markets': {
            requests: 4,
            errors: 1,
            latencySumMs: 40,
            latencyHistogram: Array.from({ length: 24 }, (_, index) => (index === 5 ? 4 : 0)),
          },
        }),
      },
    ]);
    const rows = await readApiKeyUsageForKey(
      client,
      apiKeyHashA,
      '2026-12-06T00:00:00.000Z',
      '2026-12-07T01:00:00.000Z'
    );

    expect(summarizeApiKeyUsageRows(rows)).toEqual({
      total: 9,
      byDate: [
        { date: '2026-12-06', count: 2 },
        { date: '2026-12-07', count: 7 },
      ],
      byEndpoint: [
        { endpoint: '/api/v1/prices', count: 5 },
        { endpoint: '/api/v1/markets', count: 4 },
      ],
    });
  });

  it('rejects a per-key window beyond 168 hourly rows instead of returning truncation', async () => {
    const rows = Array.from({ length: 170 }, (_, index) =>
      snapshot(
        apiKeyHashA,
        new Date(Date.parse('2026-11-01T00:00:00.000Z') + index * 60 * 60 * 1000).toISOString(),
        1
      )
    );
    for (let offset = 0; offset < rows.length; offset += 100) {
      await upsertApiKeyUsageHourlySnapshots(client, rows.slice(offset, offset + 100));
    }

    await expect(
      readApiKeyUsageForKey(
        client,
        apiKeyHashA,
        '2026-11-01T00:00:00.000Z',
        new Date(Date.parse('2026-11-01T00:00:00.000Z') + 170 * 60 * 60 * 1000).toISOString()
      )
    ).rejects.toThrow('API_USAGE_KEY_WINDOW_LIMIT_EXCEEDED');
  });

  it('fails the ops window read instead of returning a partial result past the hard cap', async () => {
    const metricsJson = snapshot().metricsJson;
    const total = 10_001;
    for (let offset = 0; offset < total; offset += 100) {
      const page = Array.from({ length: Math.min(100, total - offset) }, (_, index) => ({
        apiKeyHash: (offset + index + 1).toString(16).padStart(64, '0'),
        hourStart: '2026-12-06T10:00:00.000Z',
        metricsJson,
      }));
      await upsertApiKeyUsageHourlySnapshots(client, page);
    }

    await expect(
      readApiKeyUsageWindow(client, '2026-12-06T10:00:00.000Z', '2026-12-06T11:00:00.000Z')
    ).rejects.toThrow('API_USAGE_WINDOW_LIMIT_EXCEEDED');
  });

  it('enforces the ops byte cap and combines capacity drops under the same row budget', async () => {
    const rows = Array.from({ length: 262 }, (_, index) =>
      paddedSnapshot(index.toString(16).padStart(64, '0'), '2026-12-06T10:00:00.000Z')
    );
    await insertInBatches(rows);
    await expect(
      readApiKeyUsageWindow(client, '2026-12-06T10:00:00.000Z', '2026-12-06T11:00:00.000Z')
    ).rejects.toThrow('API_USAGE_WINDOW_BYTE_LIMIT_EXCEEDED');

    await client.execute('DELETE FROM api_key_usage_hourly');
    const maxRows = 10_000;
    for (let offset = 0; offset < maxRows; offset += 100) {
      const page = Array.from({ length: Math.min(100, maxRows - offset) }, (_, index) => ({
        apiKeyHash: (offset + index + 1).toString(16).padStart(64, '0'),
        hourStart: '2026-12-06T10:00:00.000Z',
        metricsJson: snapshot().metricsJson,
      }));
      await upsertApiKeyUsageHourlySnapshots(client, page);
    }
    await upsertApiKeyUsageCapacityDrops(client, [
      { shardId: '0a', hourStart: '2026-12-06T10:00:00.000Z', droppedCount: 1 },
    ]);
    await expect(
      readApiKeyUsageWindowWithDrops(client, '2026-12-06T10:00:00.000Z', '2026-12-06T11:00:00.000Z')
    ).rejects.toThrow('API_USAGE_WINDOW_LIMIT_EXCEEDED');
  });

  it('rejects a caller page width that can exceed the per-query byte bound', async () => {
    await expect(
      readApiKeyUsageWindow(
        client,
        '2026-12-06T10:00:00.000Z',
        '2026-12-06T11:00:00.000Z',
        API_USAGE_OPS_PAGE_ROWS + 1
      )
    ).rejects.toThrow(`API usage page size must be between 1 and ${API_USAGE_OPS_PAGE_ROWS}`);
  });

  it('rejects malformed key hashes, invalid hours, oversized endpoint sets and inconsistent histograms', async () => {
    await expect(
      upsertApiKeyUsageHourlySnapshots(client, [snapshot('not-a-hash')])
    ).rejects.toThrow('Invalid API key hash');
    await expect(
      upsertApiKeyUsageHourlySnapshots(client, [snapshot(apiKeyHashA, 'not-a-hour')])
    ).rejects.toThrow('Invalid API usage hour');
    await expect(
      upsertApiKeyUsageHourlySnapshots(client, [snapshot(apiKeyHashA, '2026-02-30T10:00:00.000Z')])
    ).rejects.toThrow('Invalid API usage hour');
    await expect(
      upsertApiKeyUsageHourlySnapshots(client, [
        {
          ...snapshot(),
          metricsJson: JSON.stringify({
            '/api/v1/x': {
              requests: 2,
              errors: 0,
              latencySumMs: 0,
              latencyHistogram: Array(24).fill(0),
            },
          }),
        },
      ])
    ).rejects.toThrow('Inconsistent API usage endpoint aggregate');
    expect(() =>
      parseApiKeyUsageMetrics(
        JSON.stringify(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`/${i}`, {}])))
      )
    ).toThrow('too many endpoints');
    expect(() =>
      parseApiKeyUsageMetrics(
        '{"__proto__":{"requests":1,"errors":0,"latencySumMs":0,"latencyHistogram":[1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]}}'
      )
    ).toThrow('Invalid API usage endpoint label');
  });
});

describe('Turso API usage 90-day retention', () => {
  it('deletes at most one batch and leases subsequent cleanup runs', async () => {
    const now = Date.parse('2026-12-06T12:00:00.000Z');
    const oldHour = '2026-09-01T10:00:00.000Z';
    const recentHour = '2026-11-20T10:00:00.000Z';
    const oldRows = Array.from({ length: 101 }, (_, index) =>
      snapshot(index % 2 ? apiKeyHashA : apiKeyHashB, oldHour, index + 1)
    );
    // The composite key permits only one row per key/hour; use distinct hours
    // so this setup exercises the bounded delete batch without duplicate keys.
    oldRows.forEach((row, index) => {
      row.hourStart = new Date(Date.parse(oldHour) + index * 60 * 60 * 1000).toISOString();
    });
    for (let offset = 0; offset < oldRows.length; offset += 100) {
      await upsertApiKeyUsageHourlySnapshots(client, oldRows.slice(offset, offset + 100));
    }
    await upsertApiKeyUsageHourlySnapshots(client, [snapshot(apiKeyHashA, recentHour)]);

    const first = await trimApiKeyUsageRetention(client, now);
    expect(first.deleted).toBe(100);
    expect(first.moreDue).toBe(true);
    expect(first.nextRunAt).toBe(now + 60_000);

    const leased = await trimApiKeyUsageRetention(client, now + 1_000);
    expect(leased.deleted).toBe(0);
    const second = await trimApiKeyUsageRetention(client, first.nextRunAt);
    expect(second.deleted).toBe(1);
    expect(second.moreDue).toBe(false);

    const remaining = await client.execute('SELECT hour_start FROM api_key_usage_hourly');
    expect(remaining.rows).toEqual([{ hour_start: recentHour }]);
  });
});
