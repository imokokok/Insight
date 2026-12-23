import { readHourlySnapshotsFromD1, upsertHourlySnapshotsToD1 } from '../hourlySnapshotsRepository';

import type { HourlySnapshotUpsertRow } from '../hourlySnapshotsRepository';
import type { Database, D1Query, Result, Statement } from '../insightTimeseriesD1';

type Stored = {
  id: number;
  snapshot_hour: string;
  provider: string;
  symbol: string;
  chain_id: number;
  price: number;
  consensus_price: number | null;
  deviation_pct: number | null;
  latency_ms: number | null;
  data_age_seconds: number | null;
  confidence: number | null;
  is_success: number;
  error_message: string | null;
  source_metadata: string | null;
  created_at: string;
};

function fakeD1(initial: Stored[] = []) {
  const rows = [...initial];
  let nextId = rows.reduce((max, row) => Math.max(max, row.id), 0) + 1;
  const queries: D1Query[] = [];

  const execute = (query: D1Query): Result<Record<string, unknown>> => {
    queries.push(query);
    if (query.sql.includes('INSERT INTO hourly_price_snapshots')) {
      const [
        snapshot_hour,
        provider,
        symbol,
        chain_id,
        price,
        consensus_price,
        deviation_pct,
        latency_ms,
        data_age_seconds,
        confidence,
        is_success,
        error_message,
        source_metadata,
        created_at,
      ] = query.params;
      const existing = rows.find(
        (row) =>
          row.provider === provider &&
          row.symbol === symbol &&
          row.chain_id === chain_id &&
          row.snapshot_hour === snapshot_hour
      );
      if (!existing) {
        rows.push({
          id: nextId++,
          snapshot_hour: String(snapshot_hour),
          provider: String(provider),
          symbol: String(symbol),
          chain_id: Number(chain_id),
          price: Number(price),
          consensus_price: consensus_price === null ? null : Number(consensus_price),
          deviation_pct: deviation_pct === null ? null : Number(deviation_pct),
          latency_ms: latency_ms === null ? null : Number(latency_ms),
          data_age_seconds: data_age_seconds === null ? null : Number(data_age_seconds),
          confidence: confidence === null ? null : Number(confidence),
          is_success: Number(is_success),
          error_message: error_message === null ? null : String(error_message),
          source_metadata: source_metadata === null ? null : String(source_metadata),
          created_at: String(created_at),
        });
        return { success: true, results: [], meta: { changes: 1 } };
      }
      if (existing.is_success === 0 && Number(is_success) === 1) {
        existing.price = Number(price);
        existing.is_success = 1;
        existing.error_message = null;
        return { success: true, results: [], meta: { changes: 1 } };
      }
      return { success: true, results: [], meta: { changes: 0 } };
    }
    if (query.sql.includes('SELECT id, snapshot_hour')) {
      const [startAt, endAt, cursorHour, , cursorId] = query.params;
      let selected = rows.filter(
        (row) => row.snapshot_hour >= String(startAt) && row.snapshot_hour < String(endAt)
      );
      if (cursorHour !== undefined) {
        selected = selected.filter(
          (row) =>
            row.snapshot_hour > String(cursorHour) ||
            (row.snapshot_hour === String(cursorHour) && row.id > Number(cursorId))
        );
      }
      selected.sort(
        (a, b) => Date.parse(a.snapshot_hour) - Date.parse(b.snapshot_hour) || a.id - b.id
      );
      const limit = Number(query.sql.match(/LIMIT (\d+)/)?.[1] ?? 1000);
      return { success: true, results: selected.slice(0, limit) as never, meta: { changes: 0 } };
    }
    throw new Error(`Unexpected SQL: ${query.sql}`);
  };

  const db: Database = {
    prepare(sql: string): Statement {
      return {
        bind(...params: Array<string | number | null>): Statement {
          const query = { sql, params };
          return {
            all: async () => execute(query),
            first: async () => execute(query).results?.[0] ?? null,
            run: async () => execute(query),
          };
        },
        all: async () => execute({ sql, params: [] }),
        first: async () => execute({ sql, params: [] }).results?.[0] ?? null,
        run: async () => execute({ sql, params: [] }),
      };
    },
    executeBatch: async (batch) => batch.map(execute),
  };
  return { db, rows, queries };
}

function upsertRow(overrides: Partial<HourlySnapshotUpsertRow> = {}): HourlySnapshotUpsertRow {
  return {
    snapshot_hour: '2026-12-22T00:00:00.000Z',
    provider: 'chainlink',
    symbol: 'ETH',
    chain_id: 1,
    price: 3000,
    consensus_price: null,
    deviation_pct: null,
    latency_ms: null,
    data_age_seconds: null,
    confidence: null,
    is_success: true,
    error_message: null,
    source_metadata: null,
    ...overrides,
  };
}

describe('hourlySnapshotsRepository', () => {
  const startAt = '2026-12-22T00:00:00.000Z';
  const endAt = '2026-12-23T00:00:00.000Z';

  it('reads a sorted bounded range and strips internal ids', async () => {
    const { db } = fakeD1([
      {
        id: 2,
        snapshot_hour: '2026-12-22T01:00:00.000Z',
        provider: 'chainlink',
        symbol: 'ETH',
        chain_id: 1,
        price: 3100,
        consensus_price: null,
        deviation_pct: null,
        latency_ms: null,
        data_age_seconds: null,
        confidence: null,
        is_success: 1,
        error_message: null,
        source_metadata: null,
        created_at: startAt,
      },
      {
        id: 1,
        snapshot_hour: '2026-12-22T00:00:00.000Z',
        provider: 'chainlink',
        symbol: 'ETH',
        chain_id: 1,
        price: 3000,
        consensus_price: null,
        deviation_pct: null,
        latency_ms: null,
        data_age_seconds: null,
        confidence: null,
        is_success: 1,
        error_message: null,
        source_metadata: null,
        created_at: startAt,
      },
    ]);

    const rows = await readHourlySnapshotsFromD1(db, startAt, endAt);
    expect(rows.map((row) => row.price)).toEqual([3000, 3100]);
    expect(rows[0]).not.toHaveProperty('id');
  });

  it('fails closed on an empty D1 table', async () => {
    const { db } = fakeD1();
    expect(await readHourlySnapshotsFromD1(db, startAt, endAt)).toEqual([]);
  });

  it('deduplicates a batch and only replaces failure rows with later successes', async () => {
    const { db, rows } = fakeD1();
    const written = await upsertHourlySnapshotsToD1(db, [
      upsertRow({ is_success: false, error_message: 'rpc timeout', price: 0 }),
      upsertRow({ is_success: true, price: 3001 }),
      upsertRow({ provider: 'pyth', symbol: 'BTC', price: 90000 }),
    ]);
    expect(written).toBe(2);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.provider === 'chainlink')?.price).toBe(3001);

    const second = await upsertHourlySnapshotsToD1(db, [
      upsertRow({ is_success: false, error_message: 'late failure', price: 0 }),
      upsertRow({ provider: 'pyth', symbol: 'BTC', price: 91000 }),
    ]);
    expect(second).toBe(0);
    expect(rows.find((row) => row.provider === 'pyth')?.price).toBe(90000);
  });

  it('does not let a later same-batch failure overwrite an earlier success', async () => {
    const { db, rows, queries } = fakeD1();
    const written = await upsertHourlySnapshotsToD1(db, [
      upsertRow({ is_success: true, price: 3001 }),
      upsertRow({ is_success: false, price: 0, error_message: 'late rpc timeout' }),
    ]);
    expect(written).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.is_success).toBe(1);
    expect(rows[0]?.price).toBe(3001);
    expect(rows[0]?.error_message).toBeNull();
    expect(queries).toHaveLength(1);
  });

  it('breaks same-status ties by later ordinality', async () => {
    const { db, rows } = fakeD1();
    await upsertHourlySnapshotsToD1(db, [
      upsertRow({ is_success: true, price: 3001 }),
      upsertRow({ is_success: true, price: 3002 }),
      upsertRow({ provider: 'pyth', symbol: 'BTC', is_success: false, error_message: 'first' }),
      upsertRow({ provider: 'pyth', symbol: 'BTC', is_success: false, error_message: 'second' }),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.provider === 'chainlink')?.price).toBe(3002);
    expect(rows.find((row) => row.provider === 'pyth')?.error_message).toBe('second');
  });

  it('rejects oversized batches', async () => {
    const { db } = fakeD1();
    const batch = Array.from({ length: 501 }, (_, index) => upsertRow({ symbol: `ASSET${index}` }));
    await expect(upsertHourlySnapshotsToD1(db, batch)).rejects.toThrow('at most 500 rows');
  });
});
