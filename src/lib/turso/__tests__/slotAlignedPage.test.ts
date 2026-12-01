import { createClient, type Client, type InValue } from '@libsql/client';

import { loadTursoHourlyHistoryPage } from '@/lib/turso/ops/hourlyPriceProjectionRepository';
import { ensureTursoOpsSchema } from '@/lib/turso/ops/schema';
import { loadTursoPriceHistoryPage } from '@/lib/turso/price/historyRepository';
import { ensureTursoPriceSchema } from '@/lib/turso/price/schema';
import { loadSlotAlignedPage } from '@/lib/turso/slotAlignedPage';

// Deterministic PRNG so a failure reproduces.
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROVIDERS = ['chainlink', 'pyth', 'dia', 'redstone', 'api'];
const SYMBOLS = ['BTC', 'ETH', 'SOL', 'USDC'];
const CHAINS = [0, 1, 8453];

const SLOT_MS = 900_000;
const WINDOW_START = 1_700_000_000_000 - (1_700_000_000_000 % SLOT_MS);
const SLOTS = 48;

describe('slot-aligned Turso pages match the window-function query', () => {
  let client: Client;

  beforeAll(async () => {
    client = createClient({ url: 'file::memory:' });
    await ensureTursoPriceSchema(client, 1);
    await ensureTursoOpsSchema(client);
    const random = mulberry32(20261201);
    const price: { sql: string; args: InValue[] }[] = [];
    for (let slot = 0; slot < SLOTS; slot += 1) {
      // Uneven slot sizes, including a few empty slots.
      const rows = random() < 0.15 ? 0 : 1 + Math.floor(random() * 20);
      const used = new Set<string>();
      for (let index = 0; index < rows; index += 1) {
        const provider = PROVIDERS[Math.floor(random() * PROVIDERS.length)];
        const symbol = SYMBOLS[Math.floor(random() * SYMBOLS.length)];
        const chainId = CHAINS[Math.floor(random() * CHAINS.length)];
        const key = `${provider}|${symbol}|${chainId}`;
        if (used.has(key)) continue;
        used.add(key);
        const success = random() < 0.8 ? 1 : 0;
        price.push({
          sql: `INSERT INTO price_snapshots (slot_ms,snapshot_hour_ms,provider,symbol,chain_id,price_e8,
            consensus_price_e8,deviation_e4,latency_ms,data_age_seconds,confidence_e4,is_success,error_message,write_reason,created_at_ms)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            WINDOW_START + slot * SLOT_MS,
            Math.floor((WINDOW_START + slot * SLOT_MS) / 3_600_000) * 3_600_000,
            provider,
            symbol,
            chainId,
            String(100_000_000 + Math.floor(random() * 1_000_000)),
            null,
            null,
            10,
            5,
            9000,
            success,
            success ? null : 'upstream',
            'test',
            WINDOW_START,
          ],
        });
      }
    }
    for (const statement of price) await client.execute(statement);
    for (let hour = 0; hour < 30; hour += 1) {
      const rows = random() < 0.2 ? 0 : 1 + Math.floor(random() * 12);
      const used = new Set<string>();
      for (let index = 0; index < rows; index += 1) {
        const provider = PROVIDERS[Math.floor(random() * PROVIDERS.length)];
        const symbol = SYMBOLS[Math.floor(random() * SYMBOLS.length)];
        const chainId = CHAINS[Math.floor(random() * CHAINS.length)];
        const key = `${provider}|${symbol}|${chainId}`;
        if (used.has(key)) continue;
        used.add(key);
        await client.execute({
          sql: `INSERT INTO hourly_price_snapshots (provider,symbol,chain_id,price,is_success,snapshot_hour,created_at)
            VALUES (?,?,?,?,?,?,?)`,
          args: [
            provider,
            symbol,
            chainId,
            100 + Math.floor(random() * 1000),
            random() < 0.85 ? 1 : 0,
            new Date(WINDOW_START + hour * 3_600_000).toISOString(),
            new Date(WINDOW_START).toISOString(),
          ],
        });
      }
    }
  });

  afterAll(() => client.close());

  async function legacyPrice(options: {
    symbol?: string;
    successOnly?: boolean;
    ascending?: boolean;
    limit: number;
    offset: number;
  }): Promise<
    Array<{ slot: number; provider: string; symbol: string; chain: number; ordinal: number }>
  > {
    const conditions = ['slot_ms >= ?', 'slot_ms < ?'];
    const args: InValue[] = [WINDOW_START, WINDOW_START + SLOTS * SLOT_MS];
    if (options.symbol) {
      conditions.push('symbol = ?');
      args.push(options.symbol);
    }
    if (options.successOnly) conditions.push("is_success = 1 AND price_e8 <> '0'");
    const direction = options.ascending ? 'ASC' : 'DESC';
    const result = await client.execute({
      sql: `SELECT slot_ms,provider,symbol,chain_id,
        ROW_NUMBER() OVER (PARTITION BY slot_ms ORDER BY provider ASC,symbol ASC,chain_id ASC) - 1 AS row_ordinal
        FROM price_snapshots WHERE ${conditions.join(' AND ')}
        ORDER BY slot_ms ${direction},provider ${direction},symbol ${direction},chain_id ${direction}
        LIMIT ? OFFSET ?`,
      args: [...args, options.limit, options.offset],
    });
    return result.rows.map((row) => ({
      slot: Number(row.slot_ms),
      provider: String(row.provider),
      symbol: String(row.symbol),
      chain: Number(row.chain_id),
      ordinal: Number(row.row_ordinal),
    }));
  }

  const shape = (row: {
    snapshot_ts: string;
    provider: string;
    symbol: string;
    chain_id: number;
    id: number;
  }) => ({
    slot: Date.parse(row.snapshot_ts),
    provider: row.provider,
    symbol: row.symbol,
    chain: row.chain_id,
    ordinal: (row.id % 1024) - 1,
  });

  it('returns identical rows, order and ordinals across directions, filters and offsets', async () => {
    const cases: Array<{ symbol?: string; successOnly?: boolean; ascending?: boolean }> = [];
    for (const ascending of [false, true]) {
      for (const symbol of [undefined, 'BTC', 'ETH']) {
        for (const successOnly of [false, true]) cases.push({ ascending, symbol, successOnly });
      }
    }
    for (const options of cases) {
      const total = (await legacyPrice({ ...options, limit: 10_001, offset: 0 })).length;
      for (const limit of [1, 7, 50, 1000]) {
        for (const offset of [0, 1, 3, 13, 60, total > 0 ? total - 1 : 0, total, total + 5]) {
          const expected = await legacyPrice({ ...options, limit, offset });
          const actual = (
            await loadTursoPriceHistoryPage(client, WINDOW_START, WINDOW_START + SLOTS * SLOT_MS, {
              ...options,
              limit,
              offset,
            })
          ).map(shape);
          expect({ case: { ...options, limit, offset }, rows: actual }).toEqual({
            case: { ...options, limit, offset },
            rows: expected,
          });
        }
      }
    }
  });

  it('pages a whole window by cursor for the price stream', async () => {
    const before = WINDOW_START + SLOTS * SLOT_MS;
    for (const ascending of [false, true]) {
      const expected = await legacyPrice({ ascending, limit: 10_001, offset: 0 });
      const collected: typeof expected = [];
      let cursor;
      for (let guard = 0; guard < 100; guard += 1) {
        const page = await loadTursoPriceHistoryPage(client, WINDOW_START, before, {
          ascending,
          limit: 37,
          cursor,
        });
        collected.push(...page.map(shape));
        if (page.length < 37) break;
        const last = page[page.length - 1];
        cursor = {
          slotMs: Date.parse(last.snapshot_ts),
          provider: last.provider,
          symbol: last.symbol,
          chainId: last.chain_id,
        };
      }
      expect(collected).toEqual(expected);
    }
  });

  it('probes the covering index and reads only the touched slots', async () => {
    const batch = jest.spyOn(client, 'batch');
    const before = WINDOW_START + SLOTS * SLOT_MS;
    await loadTursoPriceHistoryPage(client, WINDOW_START, before, { limit: 10, offset: 0 });
    const batches = batch.mock.calls.map((call) =>
      (call[0] as Array<{ sql: string }>).map((statement) => statement.sql)
    );
    batch.mockRestore();
    // Round 1: three index-only probes (slot + key columns, no payload).
    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(3);
    for (const sql of batches[0].slice(0, 2)) {
      expect(sql).toMatch(
        /^SELECT "slot_ms" AS __slot, "provider", "symbol", "chain_id" FROM "price_snapshots"/
      );
      expect(sql).toMatch(/ORDER BY "slot_ms" DESC LIMIT 1 OFFSET \?$/);
    }
    expect(batches[0][2]).toMatch(
      /^SELECT "slot_ms" AS __slot FROM "price_snapshots" .* ORDER BY "slot_ms" ASC LIMIT 1$/
    );
    // Round 2: a slot-range block (no ORDER BY over the window) plus an
    // index-only count. Neither can sort the time window.
    expect(batches[1][0]).toMatch(
      /^SELECT slot_ms, snapshot_hour_ms, .* FROM "price_snapshots" WHERE .* AND "slot_ms" >= \? AND "slot_ms" <= \? LIMIT \?$/
    );
    expect(batches[1][1]).toMatch(
      /^SELECT count\(\*\) AS __count FROM "price_snapshots" WHERE .* AND "slot_ms" > \?$/
    );
    for (const sql of batches.flat())
      expect(sql).not.toMatch(/ROW_NUMBER|ORDER BY .*provider|ORDER BY .*symbol/);
  });

  it('matches the legacy hourly ordering, including OFFSET pages and cursor paging', async () => {
    const fromMs = WINDOW_START;
    const beforeMs = WINDOW_START + 30 * 3_600_000;
    const fields = [
      'id',
      'snapshot_hour',
      'provider',
      'symbol',
      'chain_id',
      'price',
      'is_success',
    ] as const;
    async function legacyHourly(options: {
      symbol?: string;
      ascending: boolean;
      limit: number;
      offset: number;
    }) {
      const where = ['snapshot_hour >= ?', 'snapshot_hour < ?'];
      const args: InValue[] = [new Date(fromMs).toISOString(), new Date(beforeMs).toISOString()];
      if (options.symbol) {
        where.push('symbol = ?');
        args.push(options.symbol);
      }
      const order = options.ascending ? 'ASC' : 'DESC';
      const result = await client.execute({
        sql: `SELECT ${fields.join(', ')} FROM hourly_price_snapshots WHERE ${where.join(' AND ')}
          ORDER BY snapshot_hour ${order}, id ${order} LIMIT ? OFFSET ?`,
        args: [...args, options.limit, options.offset],
      });
      return result.rows.map((row) => ({ ...row }));
    }
    const simplify = (row: Record<string, unknown>) => ({
      id: Number(row.id),
      snapshot_hour: row.snapshot_hour,
      provider: row.provider,
      symbol: row.symbol,
      chain_id: Number(row.chain_id),
      is_success: row.is_success === true || row.is_success === 1,
    });
    for (const ascending of [false, true]) {
      for (const symbol of [undefined, 'BTC']) {
        const all = await legacyHourly({ ascending, symbol, limit: 10_001, offset: 0 });
        for (const [limit, offset] of [
          [5, 0],
          [5, 1],
          [3, 7],
          [1000, 0],
        ] as const) {
          const expected = await legacyHourly({ ascending, symbol, limit, offset });
          const actual = await loadTursoHourlyHistoryPage(client, fromMs, beforeMs, fields, {
            ascending,
            symbol,
            limit,
            offset,
          });
          expect(actual.map(simplify)).toEqual(expected.map(simplify));
        }
        const collected: unknown[] = [];
        let cursor;
        for (let guard = 0; guard < 100; guard += 1) {
          const page = await loadTursoHourlyHistoryPage(client, fromMs, beforeMs, fields, {
            ascending,
            symbol,
            limit: 11,
            cursor,
          });
          collected.push(...page.map(simplify));
          if (page.length < 11) break;
          const last = page[page.length - 1];
          cursor = { snapshotHour: String(last.snapshot_hour), id: Number(last.id) };
        }
        expect(collected).toEqual(all.map(simplify));
      }
    }
  });

  it('rejects a cursor combined with a non-zero offset', async () => {
    await expect(
      loadTursoPriceHistoryPage(client, WINDOW_START, WINDOW_START + 10 * SLOT_MS, {
        limit: 5,
        offset: 3,
        cursor: { slotMs: WINDOW_START, provider: 'pyth', symbol: 'BTC', chainId: 1 },
      })
    ).rejects.toThrow('Invalid Turso price history page');
    await expect(
      loadSlotAlignedPage(client, {
        table: 'price_snapshots',
        slotColumn: 'slot_ms',
        keyColumns: ['provider'],
        selectColumns: ['slot_ms'],
        where: 'slot_ms >= ?',
        args: [0],
        limit: 5,
        offset: 1,
        ascending: true,
        maxSlotRows: 10,
        cursor: { slot: 0, key: ['x'] },
      })
    ).rejects.toThrow('offset 0');
  });
});
