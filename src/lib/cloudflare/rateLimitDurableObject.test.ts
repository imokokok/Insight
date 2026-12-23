import { MAX_PENDING_USAGE_ROWS_PER_SHARD, RateLimitDurableObject } from './rateLimitDurableObject';

const mockFlushApiKeyUsage = jest.fn();
const mockTrimApiKeyUsage = jest.fn();
const mockD1Database = {};
const mockEnvironment = { INSIGHT_TIMESERIES: mockD1Database };
const mockGetApiKeyUsageD1Database = jest.fn(() => mockD1Database);

jest.mock('@/lib/d1/apiKeyUsageRepository', () => ({
  ...jest.requireActual('@/lib/d1/apiKeyUsageRepository'),
  flushApiKeyUsageHourlySnapshots: (...args: unknown[]) => mockFlushApiKeyUsage(...args),
  trimApiKeyUsageRetention: (...args: unknown[]) => mockTrimApiKeyUsage(...args),
  getApiKeyUsageD1DatabaseFromEnvironment: (...args: unknown[]) =>
    mockGetApiKeyUsageD1Database(...args),
}));

jest.mock(
  'cloudflare:workers',
  () => ({
    DurableObject: class {
      constructor(_state: unknown, _environment: unknown) {}
    },
  }),
  { virtual: true }
);

interface Counter {
  count: number;
  reset_time: number;
}

function makeState() {
  const counters = new Map<string, Counter>();
  const usageRows = new Map<
    string,
    { api_key_hash: string; hour_start_ms: number; metrics_json: string }
  >();
  const usageDrops = new Map<
    string,
    { shard_id: string; hour_start_ms: number; dropped_count: number; warned: number }
  >();
  const flushState = { enabled: 0, failure_count: 0, retry_at: 0, retention_check_after: 0 };
  let alarm: number | null = null;

  const sql = {
    exec: jest.fn((query: string, ...values: Array<string | number>) => {
      if (query.includes('SELECT metrics_json FROM api_key_usage_hourly_local')) {
        const row = usageRows.get(`${values[0]}:${values[1]}`);
        return {
          one: () => row ?? {},
          toArray: () => (row ? [{ metrics_json: row.metrics_json }] : []),
        };
      }
      if (query.includes('SELECT COUNT(*) AS pending_rows FROM api_key_usage_hourly_local')) {
        const row = { pending_rows: usageRows.size };
        return { one: () => row, toArray: () => [row] };
      }
      if (query.includes('SELECT dropped_count, warned FROM api_key_usage_capacity_drops_local')) {
        const row = usageDrops.get(`${values[0]}:${values[1]}`);
        return {
          one: () => row ?? {},
          toArray: () => (row ? [{ dropped_count: row.dropped_count, warned: row.warned }] : []),
        };
      }
      if (query.includes('INSERT INTO api_key_usage_capacity_drops_local')) {
        const [shardId, hourStartMs] = values as [string, number];
        usageDrops.set(`${shardId}:${hourStartMs}`, {
          shard_id: shardId,
          hour_start_ms: hourStartMs,
          dropped_count: 1,
          warned: 1,
        });
        return { one: () => ({}), toArray: () => [] };
      }
      if (query.includes('SELECT shard_id, hour_start_ms, dropped_count, warned')) {
        const [beforeHour, afterCutoff] = values as [number, number];
        const limit = Number(query.match(/LIMIT (\d+)/)?.[1] ?? 100);
        const rows = [...usageDrops.values()]
          .filter((row) => row.hour_start_ms < beforeHour && row.hour_start_ms >= afterCutoff)
          .sort(
            (left, right) =>
              left.hour_start_ms - right.hour_start_ms ||
              left.shard_id.localeCompare(right.shard_id)
          )
          .slice(0, limit);
        return { one: () => rows[0] ?? {}, toArray: () => rows.map((row) => ({ ...row })) };
      }
      if (
        query.includes('UPDATE api_key_usage_capacity_drops_local') &&
        query.includes('dropped_count = ?')
      ) {
        const [droppedCount, shardId, hourStartMs] = values as [number, string, number];
        const key = `${shardId}:${hourStartMs}`;
        const row = usageDrops.get(key);
        if (row) usageDrops.set(key, { ...row, dropped_count: droppedCount, warned: 1 });
        return { one: () => ({}), toArray: () => [] };
      }
      if (query.includes('INSERT INTO api_key_usage_hourly_local')) {
        const [apiKeyHash, hourStartMs, metricsJson] = values as [string, number, string];
        usageRows.set(`${apiKeyHash}:${hourStartMs}`, {
          api_key_hash: apiKeyHash,
          hour_start_ms: hourStartMs,
          metrics_json: metricsJson,
        });
        return { one: () => ({}), toArray: () => [] };
      }
      if (query.includes('UPDATE api_key_usage_flush_state SET enabled = 1')) {
        flushState.enabled = 1;
        return { one: () => ({}), toArray: () => [] };
      }
      if (query.includes('SELECT enabled, failure_count, retry_at, retention_check_after')) {
        return { one: () => ({ ...flushState }), toArray: () => [{ ...flushState }] };
      }
      if (query.includes('SELECT api_key_hash, hour_start_ms, metrics_json')) {
        const [beforeHour, afterCutoff] = values as [number, number];
        const limit = Number(query.match(/LIMIT (\d+)/)?.[1] ?? 100);
        const rows = [...usageRows.values()]
          .filter((row) => row.hour_start_ms < beforeHour && row.hour_start_ms >= afterCutoff)
          .sort(
            (left, right) =>
              left.hour_start_ms - right.hour_start_ms ||
              left.api_key_hash.localeCompare(right.api_key_hash)
          )
          .slice(0, limit);
        return { one: () => rows[0] ?? {}, toArray: () => rows.map((row) => ({ ...row })) };
      }
      if (query.includes('DELETE FROM api_key_usage_hourly_local') && query.includes('VALUES')) {
        for (let index = 0; index < values.length; index += 3) {
          const key = `${values[index]}:${values[index + 1]}`;
          const row = usageRows.get(key);
          if (row?.metrics_json === values[index + 2]) usageRows.delete(key);
        }
        return { one: () => ({}), toArray: () => [] };
      }
      if (
        query.includes('DELETE FROM api_key_usage_capacity_drops_local') &&
        query.includes('VALUES')
      ) {
        for (let index = 0; index < values.length; index += 4) {
          const key = `${values[index]}:${values[index + 1]}`;
          const row = usageDrops.get(key);
          if (row?.dropped_count === values[index + 2] && row.warned === values[index + 3]) {
            usageDrops.delete(key);
          }
        }
        return { one: () => ({}), toArray: () => [] };
      }
      if (query.includes('DELETE FROM api_key_usage_hourly_local')) {
        const [cutoff] = values as [number];
        const expired = [...usageRows.entries()]
          .filter(([, row]) => row.hour_start_ms <= cutoff)
          .slice(0, 100);
        for (const [key] of expired) usageRows.delete(key);
        return { one: () => ({}), toArray: () => [] };
      }
      if (query.includes('DELETE FROM api_key_usage_capacity_drops_local')) {
        const [cutoff] = values as [number];
        const expired = [...usageDrops.entries()]
          .filter(([, row]) => row.hour_start_ms <= cutoff)
          .slice(0, 100);
        for (const [key] of expired) usageDrops.delete(key);
        return { one: () => ({}), toArray: () => [] };
      }
      if (query.includes('UPDATE api_key_usage_flush_state SET failure_count = 0')) {
        flushState.failure_count = 0;
        flushState.retry_at = 0;
        return { one: () => ({}), toArray: () => [] };
      }
      if (query.includes('UPDATE api_key_usage_flush_state SET failure_count = ?, retry_at = ?')) {
        [flushState.failure_count, flushState.retry_at] = values as [number, number];
        return { one: () => ({}), toArray: () => [] };
      }
      if (query.includes('UPDATE api_key_usage_flush_state SET retention_check_after = ?')) {
        [flushState.retention_check_after] = values as [number];
        return { one: () => ({}), toArray: () => [] };
      }
      if (query.includes('SELECT MIN(hour_start_ms)')) {
        const hours = [
          ...[...usageRows.values()].map((row) => row.hour_start_ms),
          ...[...usageDrops.values()].map((row) => row.hour_start_ms),
        ];
        const row = { next_hour_start: hours.length ? Math.min(...hours) : null };
        return { one: () => row, toArray: () => [row] };
      }
      if (query.includes('INSERT INTO rate_limit_counters')) {
        const [keyHash, , expiredAt, , resetTime] = values as [
          string,
          number,
          number,
          number,
          number,
        ];
        const previous = counters.get(keyHash);
        const row =
          !previous || previous.reset_time < expiredAt
            ? { count: 1, reset_time: resetTime }
            : { count: previous.count + 1, reset_time: previous.reset_time };
        counters.set(keyHash, row);
        return { one: () => ({ ...row }), toArray: () => [{ ...row }] };
      }

      if (query.includes('DELETE FROM rate_limit_counters')) {
        const [cutoff] = values as [number];
        const expired = [...counters.entries()]
          .filter(([, row]) => row.reset_time < cutoff)
          .sort((left, right) => left[1].reset_time - right[1].reset_time)
          .slice(0, 1_000);
        for (const [key] of expired) counters.delete(key);
        return { one: () => ({}), toArray: () => [] };
      }

      if (query.includes('SELECT MIN(reset_time)')) {
        const resetTimes = [...counters.values()].map((row) => row.reset_time);
        const row = { next_expiry: resetTimes.length ? Math.min(...resetTimes) : null };
        return { one: () => row, toArray: () => [row] };
      }

      return { one: () => ({}), toArray: () => [] };
    }),
  };
  const state = {
    storage: {
      sql,
      getAlarm: jest.fn(async () => alarm),
      setAlarm: jest.fn(async (next: number) => {
        alarm = next;
      }),
      deleteAlarm: jest.fn(async () => {
        alarm = null;
      }),
    },
  };

  return { state, counters, usageRows, usageDrops, flushState, getAlarm: () => alarm };
}

describe('RateLimitDurableObject', () => {
  beforeEach(() => {
    mockFlushApiKeyUsage.mockReset().mockResolvedValue(0);
    mockGetApiKeyUsageD1Database.mockReset().mockReturnValue(mockD1Database);
    mockTrimApiKeyUsage.mockReset().mockImplementation(async (_db: unknown, now: number) => ({
      deleted: 0,
      moreDue: false,
      nextRunAt: now + 24 * 60 * 60 * 1000,
    }));
  });

  afterEach(() => jest.useRealTimers());

  it('increments atomically within the fixed window and resets after expiration', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T06:00:00.000Z'));
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);
    const key = 'a'.repeat(64);

    await expect(durableObject.increment(key, 60_000)).resolves.toEqual({
      count: 1,
      resetTime: Date.now() + 60_000,
    });
    jest.advanceTimersByTime(10_000);
    await expect(durableObject.increment(key, 60_000)).resolves.toEqual({
      count: 2,
      resetTime: Date.now() + 50_000,
    });
    jest.advanceTimersByTime(50_001);
    await expect(durableObject.increment(key, 60_000)).resolves.toEqual({
      count: 1,
      resetTime: Date.now() + 60_000,
    });
  });

  it('cleans expired keys in bounded batches and removes an empty alarm', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T06:00:00.000Z'));
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);

    await durableObject.increment('b'.repeat(64), 1_000);
    await durableObject.increment('c'.repeat(64), 10_000);
    jest.advanceTimersByTime(1_001);
    await durableObject.alarm();

    expect(fake.counters.has('b'.repeat(64))).toBe(false);
    expect(fake.counters.has('c'.repeat(64))).toBe(true);
    expect(fake.getAlarm()).toBe(Date.now() + 8_999);

    jest.advanceTimersByTime(9_000);
    await durableObject.alarm();
    expect(fake.counters.size).toBe(0);
    expect(fake.getAlarm()).toBeNull();
  });

  it('rejects malformed keys and out-of-range windows', async () => {
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);

    await expect(durableObject.increment('bad-key', 60_000)).rejects.toThrow(
      'Invalid rate-limit key hash'
    );
    await expect(durableObject.increment('d'.repeat(64), 0)).rejects.toThrow(
      'Invalid rate-limit window'
    );
  });

  it('persists bounded per-key hourly aggregates without retaining request details', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T06:15:00.000Z'));
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);
    const apiKeyHash = 'e'.repeat(64);

    await durableObject.recordUsage(apiKeyHash, '/api/v1/prices/BTC', 200, 9);
    await durableObject.recordUsage(apiKeyHash, '/api/v1/prices/BTC', 503, 33);

    const row = [...fake.usageRows.values()][0];
    const metrics = JSON.parse(row.metrics_json);
    expect(row.api_key_hash).toBe(apiKeyHash);
    expect(row.hour_start_ms).toBe(Date.parse('2026-12-06T06:00:00.000Z'));
    expect(metrics['/api/v1/prices']).toMatchObject({
      requests: 2,
      errors: 1,
      latencySumMs: 42,
    });
    expect(
      metrics['/api/v1/prices'].latencyHistogram.reduce((sum: number, n: number) => sum + n, 0)
    ).toBe(2);
    expect(row.metrics_json).not.toContain('BTC');
    expect(JSON.stringify(row)).not.toContain('ip_address');
    expect(fake.getAlarm()).toBe(Date.parse('2026-12-06T07:00:09.520Z'));
  });

  it('hard-caps pending key-hour rows per shard while allowing existing aggregates to advance', async () => {
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);
    const hourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    jest.useFakeTimers().setSystemTime(hourStart + 15 * 60_000);
    const metricsJson = JSON.stringify({});
    for (let index = 0; index < MAX_PENDING_USAGE_ROWS_PER_SHARD; index++) {
      const apiKeyHash = index.toString(16).padStart(64, '0');
      fake.usageRows.set(`${apiKeyHash}:${hourStart}`, {
        api_key_hash: apiKeyHash,
        hour_start_ms: hourStart,
        metrics_json: metricsJson,
      });
    }
    const existingHash = '0'.repeat(64);
    const newHash = 'f'.repeat(64);

    fake.flushState.enabled = 1;
    await expect(
      durableObject.recordUsage(newHash, '/api/v1/prices', 200, 1)
    ).resolves.toMatchObject({
      recorded: false,
      capacityWarning: {
        shardId: 'ff',
        hourStart: new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString(),
        droppedCount: 1,
      },
    });
    await expect(durableObject.recordUsage(newHash, '/api/v1/prices', 200, 1)).resolves.toEqual({
      recorded: false,
    });
    await expect(
      durableObject.recordUsage(existingHash, '/api/v1/prices', 200, 1)
    ).resolves.toEqual({
      recorded: true,
    });
    expect([...fake.usageDrops.values()][0].dropped_count).toBe(2);
    expect(fake.usageRows.size).toBe(MAX_PENDING_USAGE_ROWS_PER_SHARD);
  });

  it('groups dynamic resource paths before persisting endpoint labels', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T06:15:00.000Z'));
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);
    const apiKeyHash = 'd'.repeat(64);

    await durableObject.recordUsage(
      apiKeyHash,
      '/api/v1/users/9e13df7e-9f9c-4b0f-9cf0-91c371a578ca',
      200,
      10
    );

    const row = [...fake.usageRows.values()][0];
    expect(Object.keys(JSON.parse(row.metrics_json))).toEqual(['/api/v1/users']);
    expect(row.metrics_json).not.toContain('9e13df7e-9f9c-4b0f-9cf0-91c371a578ca');
  });

  it('collapses 100 endpoints into the reserved overflow label and flushes parseable JSON', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T06:15:00.000Z'));
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);
    const apiKeyHash = 'f'.repeat(64);
    for (let index = 0; index < 100; index++) {
      await durableObject.recordUsage(apiKeyHash, `/api/v1/group-${index}/items`, 200, index);
    }
    const metrics = JSON.parse([...fake.usageRows.values()][0].metrics_json);
    expect(Object.keys(metrics)).toHaveLength(32);
    expect(metrics.__other__.requests).toBe(69);
    jest.setSystemTime(new Date('2026-12-06T07:00:11.000Z'));
    await durableObject.alarm();
    expect(mockFlushApiKeyUsage).toHaveBeenCalledTimes(1);
    expect(() =>
      jest
        .requireActual('@/lib/d1/apiKeyUsageRepository')
        .parseApiKeyUsageMetrics(mockFlushApiKeyUsage.mock.calls[0][1][0].metricsJson)
    ).not.toThrow();
  });

  it('flushes only closed-hour snapshots and removes them after an absolute D1 upsert', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T07:00:07.000Z'));
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);
    const hourStart = Date.parse('2026-12-06T06:00:00.000Z');
    const apiKeyHash = 'a'.repeat(64);
    fake.flushState.enabled = 1;
    fake.usageRows.set(`${apiKeyHash}:${hourStart}`, {
      api_key_hash: apiKeyHash,
      hour_start_ms: hourStart,
      metrics_json: JSON.stringify({
        '/api/v1/prices': {
          requests: 1,
          errors: 0,
          latencySumMs: 3,
          latencyHistogram: Array.from({ length: 24 }, (_, index) => (index === 2 ? 1 : 0)),
        },
      }),
    });

    await durableObject.alarm();

    expect(mockFlushApiKeyUsage).toHaveBeenCalledWith(
      mockD1Database,
      [expect.objectContaining({ apiKeyHash, hourStart: '2026-12-06T06:00:00.000Z' })],
      []
    );
    expect(fake.usageRows.size).toBe(0);
    expect(fake.flushState.failure_count).toBe(0);
  });

  it('retains snapshots on D1 failure and persists capped exponential backoff', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T07:00:08.000Z'));
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);
    const hourStart = Date.parse('2026-12-06T06:00:00.000Z');
    fake.flushState.enabled = 1;
    fake.usageRows.set(`b:${hourStart}`, {
      api_key_hash: 'b'.repeat(64),
      hour_start_ms: hourStart,
      metrics_json: JSON.stringify({
        '/api/v1/prices': {
          requests: 1,
          errors: 0,
          latencySumMs: 3,
          latencyHistogram: Array.from({ length: 24 }, (_, index) => (index === 2 ? 1 : 0)),
        },
      }),
    });
    mockFlushApiKeyUsage.mockRejectedValueOnce(new Error('D1 unavailable'));

    await durableObject.alarm();

    expect(fake.usageRows.size).toBe(1);
    expect(fake.flushState.failure_count).toBe(1);
    expect(fake.getAlarm()).toBe(Date.now() + 60_000 + 0xbb * 40);
  });

  it('restores the daily retention alarm from DO SQLite state after reconstruction', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T07:00:01.000Z'));
    const fake = makeState();
    fake.flushState.enabled = 1;
    fake.flushState.retention_check_after = Date.now() + 24 * 60 * 60 * 1000;
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);

    await durableObject.alarm();

    expect(mockTrimApiKeyUsage).not.toHaveBeenCalled();
    expect(fake.getAlarm()).toBe(fake.flushState.retention_check_after);
  });

  it('records bounded retention deletion evidence without logging row contents', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T07:00:00.000Z'));
    const fake = makeState();
    fake.flushState.enabled = 1;
    mockTrimApiKeyUsage.mockResolvedValueOnce({
      deleted: 125,
      moreDue: true,
      nextRunAt: Date.now() + 60_000,
    });
    const log = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);

    await durableObject.alarm();

    expect(log).toHaveBeenCalledWith('API usage retention batch completed', {
      deletedRows: 125,
      moreDue: true,
      nextRunAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('api_key_hash');
    log.mockRestore();
  });

  it('caps each alarm flush to 25 rows and schedules remaining closed hours promptly', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T07:00:01.000Z'));
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);
    const hourStart = Date.parse('2026-12-06T06:00:00.000Z');
    fake.flushState.enabled = 1;
    for (let index = 0; index < 26; index++) {
      const apiKeyHash = index.toString(16).padStart(64, '0');
      fake.usageRows.set(`${apiKeyHash}:${hourStart}`, {
        api_key_hash: apiKeyHash,
        hour_start_ms: hourStart,
        metrics_json: JSON.stringify({
          '/api/v1/prices': {
            requests: 1,
            errors: 0,
            latencySumMs: 3,
            latencyHistogram: Array.from({ length: 24 }, (_, bin) => (bin === 2 ? 1 : 0)),
          },
        }),
      });
      const shardId = index.toString(16).padStart(2, '0');
      fake.usageDrops.set(`${shardId}:${hourStart}`, {
        shard_id: shardId,
        hour_start_ms: hourStart,
        dropped_count: index + 1,
        warned: 1,
      });
    }

    await durableObject.alarm();

    expect(mockFlushApiKeyUsage.mock.calls[0][1]).toHaveLength(25);
    expect(mockFlushApiKeyUsage.mock.calls[0][2]).toHaveLength(25);
    expect(fake.usageRows.size).toBe(1);
    expect(fake.usageDrops.size).toBe(1);
    expect(fake.getAlarm()).toBe(Date.now() + 10_240);
  });

  it('keeps a newer local outbox version after the earlier D1 snapshot succeeds', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T07:00:20.000Z'));
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, mockEnvironment);
    const hourStart = Date.parse('2026-12-06T06:00:00.000Z');
    const apiKeyHash = 'd'.repeat(64);
    fake.flushState.enabled = 1;
    const originalMetrics = JSON.stringify({
      '/api/v1/prices': {
        requests: 1,
        errors: 0,
        latencySumMs: 3,
        latencyHistogram: Array.from({ length: 24 }, (_, index) => (index === 2 ? 1 : 0)),
      },
    });
    const newerMetrics = JSON.stringify({
      '/api/v1/prices': {
        requests: 2,
        errors: 0,
        latencySumMs: 6,
        latencyHistogram: Array.from({ length: 24 }, (_, index) => (index === 2 ? 2 : 0)),
      },
    });
    fake.usageRows.set(`${apiKeyHash}:${hourStart}`, {
      api_key_hash: apiKeyHash,
      hour_start_ms: hourStart,
      metrics_json: originalMetrics,
    });
    fake.usageDrops.set(`dd:${hourStart}`, {
      shard_id: 'dd',
      hour_start_ms: hourStart,
      dropped_count: 2,
      warned: 1,
    });
    mockFlushApiKeyUsage.mockImplementationOnce(async () => {
      fake.usageRows.set(`${apiKeyHash}:${hourStart}`, {
        api_key_hash: apiKeyHash,
        hour_start_ms: hourStart,
        metrics_json: newerMetrics,
      });
      fake.usageDrops.set(`dd:${hourStart}`, {
        shard_id: 'dd',
        hour_start_ms: hourStart,
        dropped_count: 3,
        warned: 1,
      });
      return 2;
    });

    await durableObject.alarm();

    expect(fake.usageRows.get(`${apiKeyHash}:${hourStart}`)?.metrics_json).toBe(newerMetrics);
    expect(fake.usageDrops.get(`dd:${hourStart}`)?.dropped_count).toBe(3);
  });
});
