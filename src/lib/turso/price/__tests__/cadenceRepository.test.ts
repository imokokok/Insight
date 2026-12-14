import { createClient, type Client } from '@libsql/client';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';

import type { OracleFeed } from '@/lib/supabase/queries';

import {
  readTursoFeedCadenceLookbackHours,
  readTursoFeedCadenceBaselines,
  roundPostgresFloat8ToInteger,
  refreshTursoFeedCadenceBaselines,
  CADENCE_HISTORY_SYMBOL_SOURCE_FILTER,
  quotePostgrestFilterLiteral,
  TRUSTED_CADENCE_PROVIDERS,
} from '../cadenceRepository';
import {
  publishTursoFeedRegistry,
  reserveTursoFeedRegistryPublication,
} from '../controlPlaneRepository';
import { ensureTursoPriceSchema } from '../schema';

let client: Client;

const POLICY = { maxAgeMs: 86_400_000 };

let nextFeedId = 1;

function makeFeed(overrides: Partial<OracleFeed> = {}): OracleFeed {
  const id = String(nextFeedId++);
  return {
    provider: 'chainlink',
    symbol: 'BTC',
    chain_id: 1,
    address: '0xfeed',
    name: `feed-${id}`,
    decimals: 8,
    category: 'crypto',
    is_active: true,
    source: 'test',
    metadata: null,
    ...overrides,
  } as OracleFeed;
}

async function publishFeeds(feeds: OracleFeed[], publishedAtMs: number): Promise<void> {
  const publication = await reserveTursoFeedRegistryPublication(client);
  await publishTursoFeedRegistry(client, feeds, publication, publishedAtMs);
}

async function insertSnapshot(params: {
  slotMs: number;
  provider: string;
  symbol: string;
  chainId: number;
  dataAgeSeconds: number;
}): Promise<void> {
  await client.execute({
    sql: `INSERT INTO price_snapshots(
      slot_ms,snapshot_hour_ms,provider,symbol,chain_id,price_e8,
      is_success,write_reason,created_at_ms,data_age_seconds
    ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    args: [
      params.slotMs,
      Math.floor(params.slotMs / 3_600_000) * 3_600_000,
      params.provider,
      params.symbol,
      params.chainId,
      '100000000',
      1,
      'test',
      params.slotMs,
      params.dataAgeSeconds,
    ],
  });
}

/** n snapshots for one feed with the given data ages, spread over 5 minutes. */
async function insertAges(
  feed: { provider: string; symbol: string; chain_id: number },
  ages: number[],
  startMs: number
): Promise<void> {
  for (let i = 0; i < ages.length; i++) {
    await insertSnapshot({
      slotMs: startMs + i * 300_000,
      provider: feed.provider,
      symbol: feed.symbol,
      chainId: feed.chain_id,
      dataAgeSeconds: ages[i],
    });
  }
}

beforeEach(async () => {
  client = createClient({ url: 'file::memory:' });
  await ensureTursoPriceSchema(client, 1);
});

afterEach(() => {
  client.close();
  if (originalPriceWriteMode === undefined) delete process.env.TURSO_PRICE_WRITE_MODE;
  else process.env.TURSO_PRICE_WRITE_MODE = originalPriceWriteMode;
  if (originalPriceReadCutover === undefined) delete process.env.TURSO_PRICE_READ_CUTOVER_AT;
  else process.env.TURSO_PRICE_READ_CUTOVER_AT = originalPriceReadCutover;
});

const originalPriceWriteMode = process.env.TURSO_PRICE_WRITE_MODE;
const originalPriceReadCutover = process.env.TURSO_PRICE_READ_CUTOVER_AT;
const NOW = Date.parse('2026-11-11T12:00:00Z');
const START = NOW - 6 * 3_600_000; // six hours ago, inside the 48h window

function makeHistoryClient(
  rows: Array<{
    id: number;
    snapshot_ts: string;
    provider: string;
    symbol: string;
    chain_id: number;
    data_age_seconds: number | null;
  }>,
  options: {
    omitContentIds?: number[];
    captureResponseJson?: boolean;
    reverseKeyRows?: boolean;
  } = {}
) {
  interface HistoryQueryCall {
    table: string;
    columns: string;
    filters: Record<string, { gte?: string | number; lt?: string | number; lte?: string | number }>;
    providers?: string[];
    ids?: number[];
    symbolPredicate?: { negated: boolean; pattern: string };
    orders: Array<{ column: string; ascending: boolean }>;
    cursor?: { snapshotTime: string; id: number };
    limit?: number;
    responseJson?: string;
  }
  const calls: HistoryQueryCall[] = [];
  const orderedRows = [...rows].sort(
    (left, right) => left.snapshot_ts.localeCompare(right.snapshot_ts) || left.id - right.id
  );
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  const from = jest.fn((table: string) => {
    const call: HistoryQueryCall = { table, columns: '', filters: {}, orders: [] };
    calls.push(call);
    const query: Record<string, unknown> = {};
    Object.assign(query, {
      gte: (column: string, value: string | number) => {
        (call.filters[column] ??= {}).gte = value;
        return query;
      },
      lt: (column: string, value: string | number) => {
        (call.filters[column] ??= {}).lt = value;
        return query;
      },
      lte: (column: string, value: string | number) => {
        (call.filters[column] ??= {}).lte = value;
        return query;
      },
      in: (column: string, values: Array<string | number>) => {
        if (column === 'provider') call.providers = values.map(String);
        else if (column === 'id') call.ids = values.map(Number);
        else throw new Error(`Unexpected history filter: ${column}`);
        return query;
      },
      filter: (column: string, operator: string, pattern: string) => {
        if (column !== 'symbol' || operator !== 'match') {
          throw new Error(`Unexpected history filter: ${column} ${operator}`);
        }
        if (!pattern.startsWith('"') || !pattern.endsWith('"')) {
          throw new Error('History regex filter literal was not PostgREST-quoted');
        }
        call.symbolPredicate = { negated: false, pattern };
        return query;
      },
      not: (column: string, operator: string, pattern: string) => {
        if (column !== 'symbol' || operator !== 'match') {
          throw new Error(`Unexpected negated history filter: ${column} ${operator}`);
        }
        if (!pattern.startsWith('"') || !pattern.endsWith('"')) {
          throw new Error('Negated history regex filter literal was not PostgREST-quoted');
        }
        call.symbolPredicate = { negated: true, pattern };
        return query;
      },
      order: (column: string, options: { ascending: boolean }) => {
        call.orders.push({ column, ascending: options.ascending });
        return query;
      },
      limit: (value: number) => {
        call.limit = value;
        return query;
      },
      or: (filter: string) => {
        const match = /^snapshot_ts\.gt\.(.+),and\(snapshot_ts\.eq\.(.+),id\.gt\.(\d+)\)$/.exec(
          filter
        );
        if (!match || match[1] !== match[2]) throw new Error(`Invalid history cursor: ${filter}`);
        call.cursor = { snapshotTime: match[1], id: Number(match[3]) };
        return query;
      },
      abortSignal: async () => {
        const fromMs = Date.parse(String(call.filters.snapshot_ts?.gte));
        const beforeMs = Date.parse(String(call.filters.snapshot_ts?.lt));
        const fromDay = String(call.filters.archive_day?.gte);
        const throughDay = String(call.filters.archive_day?.lte);
        const cursorTime = call.cursor?.snapshotTime;
        const literalPattern = call.symbolPredicate?.pattern
          .slice(1, -1)
          .replace(/\\\\/g, '\\')
          .replace(/\\"/g, '"');
        const postgresPattern = literalPattern
          ?.replace(/^\(\?s\)/, '')
          .replace(/\\A/g, '^')
          .replace(/\\Z/g, '$');
        const symbolPattern = postgresPattern ? new RegExp(postgresPattern, 'su') : undefined;
        const candidateRows = call.ids
          ? call.ids
              .map((id) => rowsById.get(id))
              .filter((row): row is NonNullable<typeof row> => row !== undefined)
          : options.reverseKeyRows && call.columns === 'id,snapshot_ts'
            ? [...orderedRows].reverse()
            : orderedRows;
        const filtered = candidateRows
          .filter((row) => {
            const at = Date.parse(row.snapshot_ts);
            const symbolMatches = symbolPattern?.test(row.symbol) ?? true;
            return (
              at >= fromMs &&
              at < beforeMs &&
              row.snapshot_ts.slice(0, 10) >= fromDay &&
              row.snapshot_ts.slice(0, 10) <= throughDay &&
              (call.providers ?? []).includes(row.provider) &&
              (!call.ids || call.ids.includes(row.id)) &&
              (!call.symbolPredicate ||
                (call.symbolPredicate.negated ? !symbolMatches : symbolMatches)) &&
              (cursorTime === undefined ||
                row.snapshot_ts > cursorTime ||
                (row.snapshot_ts === cursorTime && row.id > call.cursor!.id))
            );
          })
          .slice(0, call.limit);
        const columns = call.columns.split(',').filter(Boolean);
        const contentRows =
          call.symbolPredicate?.negated === false && options.omitContentIds
            ? filtered.filter((row) => !options.omitContentIds!.includes(row.id))
            : filtered;
        const response = contentRows.map((row) =>
          Object.fromEntries(columns.map((column) => [column, row[column as keyof typeof row]]))
        );
        if (options.captureResponseJson !== false) call.responseJson = JSON.stringify(response);
        return { data: response, error: null };
      },
    });
    return {
      select: (columns: string) => {
        call.columns = columns;
        return query;
      },
    };
  });
  return { client: { from } as never, calls, from };
}

describe('refreshTursoFeedCadenceBaselines history boundaries', () => {
  it('quotes regex literals in actual positive and reverse PostgREST URLs', () => {
    const supabase = createSupabaseClient('https://cadence.test', 'offline-test-key', {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const ids = Array.from({ length: 250 }, (_, index) => Number.MAX_SAFE_INTEGER - index);
    const quotedPattern = quotePostgrestFilterLiteral(CADENCE_HISTORY_SYMBOL_SOURCE_FILTER);
    expect(quotedPattern).toBe('"(?s)\\\\A(?:.{0,255}.{0,1})\\\\Z"');
    const buildPage = (columns: string) =>
      supabase
        .from('price_snapshot_history')
        .select(columns)
        .gte('snapshot_ts', '2026-11-01T00:00:00.000Z')
        .lt('snapshot_ts', '2026-12-01T00:00:00.000Z')
        .gte('archive_day', '2026-11-01')
        .lte('archive_day', '2026-12-01')
        .in('provider', [...TRUSTED_CADENCE_PROVIDERS])
        .in('id', ids);
    const reverse = buildPage('id').not('symbol', 'match', quotedPattern).limit(1);
    const positive = buildPage('id,snapshot_ts,provider,symbol,chain_id,data_age_seconds')
      .filter('symbol', 'match', quotedPattern)
      .order('snapshot_ts', { ascending: true })
      .order('id', { ascending: true })
      .limit(250);
    const reverseUrl = new URL((reverse as unknown as { url: URL }).url.toString());
    const positiveUrl = new URL((positive as unknown as { url: URL }).url.toString());

    expect(reverseUrl.searchParams.get('symbol')).toBe(`not.match.${quotedPattern}`);
    expect(positiveUrl.searchParams.get('symbol')).toBe(`match.${quotedPattern}`);
    expect(reverseUrl.searchParams.get('id')).toMatch(/^in\.\([\d,]+\)$/);
    expect(reverseUrl.searchParams.get('id')!.split(',')).toHaveLength(250);
    expect(reverseUrl.toString()).toContain('%22');
    expect(positiveUrl.toString()).toContain('%22');
    expect(reverseUrl.toString().length).toBeLessThan(8 * 1024);
    expect(positiveUrl.toString().length).toBeLessThan(8 * 1024);
    supabase.auth.dispose();
  });

  it('throws when the registry mirror is missing', async () => {
    await expect(refreshTursoFeedCadenceBaselines(client, { nowMs: NOW }, POLICY)).rejects.toThrow(
      /registry missing/
    );
  });

  it('includes the exact 120-hour hot-window boundary and excludes one millisecond older', async () => {
    const feed = makeFeed({ provider: 'chainlink', symbol: '120H', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    const boundaryMs = NOW - 120 * 3_600_000;
    await insertSnapshot({
      slotMs: boundaryMs,
      provider: feed.provider,
      symbol: feed.symbol,
      chainId: feed.chain_id,
      dataAgeSeconds: 120,
    });
    await insertSnapshot({
      slotMs: boundaryMs - 1,
      provider: feed.provider,
      symbol: feed.symbol,
      chainId: feed.chain_id,
      dataAgeSeconds: 121,
    });

    await refreshTursoFeedCadenceBaselines(
      client,
      { nowMs: NOW, lookbackHours: 120, minSamples: 1 },
      POLICY
    );

    const stored = await client.execute(
      "SELECT p90_seconds FROM feed_cadence_baselines WHERE symbol='120H'"
    );
    expect(Number(stored.rows[0].p90_seconds)).toBe(120);
  });

  it('reads the 121-hour boundary from history and the 120-hour edge from Turso', async () => {
    process.env.TURSO_PRICE_WRITE_MODE = 'primary';
    const feed = makeFeed({ provider: 'chainlink', symbol: '121H', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    const historyStartMs = NOW - 121 * 3_600_000;
    const cutoverMs = NOW - 120 * 3_600_000;
    const history = makeHistoryClient([
      {
        id: 1,
        snapshot_ts: new Date(historyStartMs).toISOString(),
        provider: feed.provider,
        symbol: feed.symbol,
        chain_id: feed.chain_id,
        data_age_seconds: 110,
      },
    ]);
    await insertSnapshot({
      slotMs: cutoverMs,
      provider: feed.provider,
      symbol: feed.symbol,
      chainId: feed.chain_id,
      dataAgeSeconds: 130,
    });
    process.env.TURSO_PRICE_READ_CUTOVER_AT = new Date(cutoverMs).toISOString();

    await refreshTursoFeedCadenceBaselines(
      client,
      { nowMs: NOW, lookbackHours: 121, minSamples: 2 },
      POLICY,
      history.client
    );

    expect(history.calls).toHaveLength(3);
    expect(history.calls[0]).toMatchObject({
      table: 'price_snapshot_history',
      columns: 'id,snapshot_ts',
      filters: {
        snapshot_ts: {
          gte: new Date(historyStartMs).toISOString(),
          lt: new Date(cutoverMs).toISOString(),
        },
      },
      providers: expect.arrayContaining(['chainlink']),
      limit: 250,
    });
    expect(history.calls[1]).toMatchObject({
      table: 'price_snapshot_history',
      columns: 'id',
      ids: [1],
      symbolPredicate: { negated: true },
      limit: 1,
    });
    expect(history.calls[2]).toMatchObject({
      table: 'price_snapshot_history',
      columns: 'id,snapshot_ts,provider,symbol,chain_id,data_age_seconds',
      filters: {
        snapshot_ts: {
          gte: new Date(historyStartMs).toISOString(),
          lt: new Date(cutoverMs).toISOString(),
        },
      },
      providers: expect.arrayContaining(['chainlink']),
      orders: [
        { column: 'snapshot_ts', ascending: true },
        { column: 'id', ascending: true },
      ],
      ids: [1],
      limit: 250,
      symbolPredicate: { negated: false },
    });
    const stored = await client.execute(
      "SELECT p90_seconds FROM feed_cadence_baselines WHERE symbol='121H'"
    );
    expect(Number(stored.rows[0].p90_seconds)).toBe(128);
  });

  it('includes the exact 720-hour archive boundary and excludes data outside the requested window', async () => {
    const feed = makeFeed({ provider: 'chainlink', symbol: '720H', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    const historyStartMs = NOW - 720 * 3_600_000;
    const history = makeHistoryClient([
      {
        id: 1,
        snapshot_ts: new Date(historyStartMs).toISOString(),
        provider: feed.provider,
        symbol: feed.symbol,
        chain_id: feed.chain_id,
        data_age_seconds: 720,
      },
      {
        id: 2,
        snapshot_ts: new Date(historyStartMs - 1).toISOString(),
        provider: feed.provider,
        symbol: feed.symbol,
        chain_id: feed.chain_id,
        data_age_seconds: 721,
      },
    ]);

    await refreshTursoFeedCadenceBaselines(
      client,
      { nowMs: NOW, lookbackHours: 720, minSamples: 1 },
      POLICY,
      history.client
    );

    expect(history.calls).toHaveLength(3);
    expect(history.calls[0].filters.snapshot_ts).toEqual({
      gte: new Date(historyStartMs).toISOString(),
      lt: new Date(NOW).toISOString(),
    });
    expect(history.calls[0].filters.archive_day).toEqual({
      gte: new Date(historyStartMs).toISOString().slice(0, 10),
      lte: new Date(NOW).toISOString().slice(0, 10),
    });
    expect(history.calls[1]).toMatchObject({
      columns: 'id',
      ids: [1],
      limit: 1,
      symbolPredicate: { negated: true },
    });
    expect(history.calls[2].limit).toBe(250);
    expect(history.calls[2].symbolPredicate).toMatchObject({ negated: false });
    const stored = await client.execute(
      "SELECT p90_seconds FROM feed_cadence_baselines WHERE symbol='720H'"
    );
    expect(Number(stored.rows[0].p90_seconds)).toBe(720);
  });

  it('keyset-pages history in bounded timestamp/id order without OFFSET', async () => {
    const feed = makeFeed({ provider: 'chainlink', symbol: 'HISTPAGE', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    const startMs = NOW - 200 * 3_600_000;
    const history = makeHistoryClient(
      Array.from({ length: 251 }, (_, index) => ({
        id: index + 1,
        snapshot_ts: new Date(startMs + index * 1_000).toISOString(),
        provider: feed.provider,
        symbol: feed.symbol,
        chain_id: feed.chain_id,
        data_age_seconds: 10,
      }))
    );

    await refreshTursoFeedCadenceBaselines(
      client,
      { nowMs: NOW, lookbackHours: 720, minSamples: 251 },
      POLICY,
      history.client
    );

    expect(history.calls).toHaveLength(6);
    const keyCalls = history.calls.filter((call) => call.columns === 'id,snapshot_ts');
    const widthCalls = history.calls.filter((call) => call.symbolPredicate?.negated);
    const contentCalls = history.calls.filter((call) => call.symbolPredicate?.negated === false);
    expect(keyCalls.map((call) => call.limit)).toEqual([250, 250]);
    expect(keyCalls[0].cursor).toBeUndefined();
    expect(keyCalls[1].cursor).toEqual({
      snapshotTime: new Date(startMs + 249_000).toISOString(),
      id: 250,
    });
    expect(widthCalls.map((call) => call.ids?.length)).toEqual([250, 1]);
    expect(contentCalls.map((call) => call.ids?.length)).toEqual([250, 1]);
    const stored = await client.execute(
      "SELECT p90_seconds FROM feed_cadence_baselines WHERE symbol='HISTPAGE'"
    );
    expect(Number(stored.rows[0].p90_seconds)).toBe(10);
  });
});

describe('refreshTursoFeedCadenceBaselines history timestamp precision', () => {
  it('preserves PostgreSQL microseconds when validating timestamp/id order', async () => {
    const feed = makeFeed({ provider: 'chainlink', symbol: 'MICROSECOND-ORDER', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    const base = new Date(NOW - 200 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, '');
    const history = makeHistoryClient([
      {
        id: 100,
        snapshot_ts: `${base}.123001Z`,
        provider: feed.provider,
        symbol: feed.symbol,
        chain_id: feed.chain_id,
        data_age_seconds: 10,
      },
      {
        id: 99,
        snapshot_ts: `${base}.123002Z`,
        provider: feed.provider,
        symbol: feed.symbol,
        chain_id: feed.chain_id,
        data_age_seconds: 30,
      },
    ]);

    await refreshTursoFeedCadenceBaselines(
      client,
      { nowMs: NOW, lookbackHours: 720, minSamples: 2 },
      POLICY,
      history.client
    );

    expect(history.calls).toHaveLength(3);
    const stored = await client.execute({
      sql: `SELECT p90_seconds FROM feed_cadence_baselines
        WHERE provider=? AND symbol=? AND chain_id=?`,
      args: [feed.provider, feed.symbol, feed.chain_id],
    });
    expect(Number(stored.rows[0].p90_seconds)).toBeGreaterThan(0);
  });

  it('keeps the exact microsecond cursor across pages without skipping or duplicating rows', async () => {
    const feed = makeFeed({ provider: 'chainlink', symbol: 'MICROSECOND-CURSOR', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    const startMs = NOW - 200 * 3_600_000;
    const cursorBase = new Date(startMs + 249_000).toISOString().replace(/\.\d{3}Z$/, '');
    const cursorTime = `${cursorBase}.123456Z`;
    const nextTime = `${cursorBase}.123457Z`;
    const rows = [
      ...Array.from({ length: 249 }, (_, index) => ({
        id: index + 1,
        snapshot_ts: new Date(startMs + index * 1_000).toISOString(),
        provider: feed.provider,
        symbol: feed.symbol,
        chain_id: feed.chain_id,
        data_age_seconds: 10,
      })),
      {
        id: 2_000,
        snapshot_ts: cursorTime,
        provider: feed.provider,
        symbol: feed.symbol,
        chain_id: feed.chain_id,
        data_age_seconds: 20,
      },
      {
        id: 1_999,
        snapshot_ts: nextTime,
        provider: feed.provider,
        symbol: feed.symbol,
        chain_id: feed.chain_id,
        data_age_seconds: 30,
      },
    ];
    const history = makeHistoryClient(rows);

    await refreshTursoFeedCadenceBaselines(
      client,
      { nowMs: NOW, lookbackHours: 720, minSamples: rows.length },
      POLICY,
      history.client
    );

    const keyCalls = history.calls.filter((call) => call.columns === 'id,snapshot_ts');
    const contentCalls = history.calls.filter((call) => call.symbolPredicate?.negated === false);
    expect(keyCalls).toHaveLength(2);
    expect(keyCalls[1].cursor).toEqual({ snapshotTime: cursorTime, id: 2_000 });
    expect(JSON.parse(keyCalls[1].responseJson!)).toEqual([{ id: 1_999, snapshot_ts: nextTime }]);
    const returnedContentRows = contentCalls.flatMap((call) =>
      JSON.parse(call.responseJson!).map((row: { id: number }) => row.id)
    );
    expect(returnedContentRows).toHaveLength(rows.length);
    expect(new Set(returnedContentRows).size).toBe(rows.length);
    expect(returnedContentRows).toEqual(rows.map((row) => row.id));
  });

  it('rejects true microsecond timestamp reversal even when IDs increase', async () => {
    const feed = makeFeed({ provider: 'chainlink', symbol: 'MICROSECOND-REVERSAL', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    const base = new Date(NOW - 200 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, '');
    const history = makeHistoryClient(
      [
        {
          id: 101,
          snapshot_ts: `${base}.123001Z`,
          provider: feed.provider,
          symbol: feed.symbol,
          chain_id: feed.chain_id,
          data_age_seconds: 10,
        },
        {
          id: 100,
          snapshot_ts: `${base}.123002Z`,
          provider: feed.provider,
          symbol: feed.symbol,
          chain_id: feed.chain_id,
          data_age_seconds: 30,
        },
      ],
      { reverseKeyRows: true }
    );

    await expect(
      refreshTursoFeedCadenceBaselines(
        client,
        { nowMs: NOW, lookbackHours: 720, minSamples: 2 },
        POLICY,
        history.client
      )
    ).rejects.toThrow('Cadence price history returned an out-of-order keyset page');

    expect(history.calls).toHaveLength(1);
    const stored = await client.execute({
      sql: `SELECT COUNT(*) AS count FROM feed_cadence_baselines
        WHERE provider=? AND symbol=? AND chain_id=?`,
      args: [feed.provider, feed.symbol, feed.chain_id],
    });
    expect(Number(stored.rows[0].count)).toBe(0);
  });
});

describe('refreshTursoFeedCadenceBaselines history boundaries', () => {
  it('fails closed on a huge history symbol before it enters a page response', async () => {
    const feed = makeFeed({ provider: 'chainlink', symbol: 'OVERSIZE', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    const oversizedSymbol = 'S'.repeat(2 * 1024 * 1024);
    const snapshotTime = new Date(NOW - 200 * 3_600_000).toISOString();
    const history = makeHistoryClient([
      {
        id: 41,
        snapshot_ts: snapshotTime,
        provider: feed.provider,
        symbol: oversizedSymbol,
        chain_id: feed.chain_id,
        data_age_seconds: 18,
      },
    ]);

    await expect(
      refreshTursoFeedCadenceBaselines(
        client,
        { nowMs: NOW, lookbackHours: 720, minSamples: 1 },
        POLICY,
        history.client
      )
    ).rejects.toThrow(/symbol exceeding the 256-code-point \/ 1024-byte source width limit/);

    expect(history.calls).toHaveLength(2);
    expect(history.calls[0]).toMatchObject({
      table: 'price_snapshot_history',
      columns: 'id,snapshot_ts',
      filters: {
        snapshot_ts: {
          gte: new Date(NOW - 720 * 3_600_000).toISOString(),
          lt: new Date(NOW).toISOString(),
        },
        archive_day: {
          gte: new Date(NOW - 720 * 3_600_000).toISOString().slice(0, 10),
          lte: new Date(NOW).toISOString().slice(0, 10),
        },
      },
      providers: expect.arrayContaining(['chainlink']),
      limit: 250,
    });
    expect(history.calls[1]).toMatchObject({
      columns: 'id',
      ids: [41],
      symbolPredicate: { negated: true, pattern: expect.stringContaining('255') },
      limit: 1,
      responseJson: '[{"id":41}]',
    });
    expect(history.calls.every((call) => !call.responseJson?.includes(oversizedSymbol))).toBe(true);
    expect(history.calls[1].responseJson!.length).toBeLessThan(64);

    const stored = await client.execute({
      sql: `SELECT COUNT(*) AS count FROM feed_cadence_baselines
        WHERE provider=? AND symbol=? AND chain_id=?`,
      args: [feed.provider, feed.symbol, feed.chain_id],
    });
    expect(Number(stored.rows[0].count)).toBe(0);
  });

  it('keeps the maximum 256-code-point history identity within the 1 KiB UTF-8 response bound', async () => {
    const symbol = '😀'.repeat(256);
    const feed = makeFeed({ provider: 'chainlink', symbol, chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    const history = makeHistoryClient([
      {
        id: 51,
        snapshot_ts: new Date(NOW - 200 * 3_600_000).toISOString(),
        provider: feed.provider,
        symbol,
        chain_id: feed.chain_id,
        data_age_seconds: 42,
      },
    ]);

    await refreshTursoFeedCadenceBaselines(
      client,
      { nowMs: NOW, lookbackHours: 720, minSamples: 1 },
      POLICY,
      history.client
    );

    expect(Buffer.byteLength(symbol, 'utf8')).toBe(1_024);
    expect(history.calls).toHaveLength(3);
    expect(history.calls[1]).toMatchObject({ columns: 'id', responseJson: '[]' });
    expect(history.calls[2].symbolPredicate).toMatchObject({ negated: false });
    expect(Buffer.byteLength(history.calls[2].responseJson!, 'utf8')).toBeLessThan(1_500);
    expect(history.calls[2].responseJson).toContain(symbol);
    const stored = await client.execute({
      sql: `SELECT p90_seconds FROM feed_cadence_baselines
        WHERE provider=? AND symbol=? AND chain_id=?`,
      args: [feed.provider, feed.symbol, feed.chain_id],
    });
    expect(Number(stored.rows[0].p90_seconds)).toBe(42);
  });

  it('fails closed when the bounded ID and content pages do not match', async () => {
    const feed = makeFeed({ provider: 'chainlink', symbol: 'PAGE-MISMATCH', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    const history = makeHistoryClient(
      [
        {
          id: 61,
          snapshot_ts: new Date(NOW - 200 * 3_600_000).toISOString(),
          provider: feed.provider,
          symbol: feed.symbol,
          chain_id: feed.chain_id,
          data_age_seconds: 7,
        },
      ],
      { omitContentIds: [61] }
    );

    await expect(
      refreshTursoFeedCadenceBaselines(
        client,
        { nowMs: NOW, lookbackHours: 720, minSamples: 1 },
        POLICY,
        history.client
      )
    ).rejects.toThrow('Cadence price history ID/content page mismatch');

    expect(history.calls).toHaveLength(3);
    expect(history.calls[1]).toMatchObject({ ids: [61], columns: 'id', responseJson: '[]' });
    expect(history.calls[2]).toMatchObject({
      ids: [61],
      columns: 'id,snapshot_ts,provider,symbol,chain_id,data_age_seconds',
      responseJson: '[]',
    });
    const stored = await client.execute({
      sql: `SELECT COUNT(*) AS count FROM feed_cadence_baselines
        WHERE provider=? AND symbol=? AND chain_id=?`,
      args: [feed.provider, feed.symbol, feed.chain_id],
    });
    expect(Number(stored.rows[0].count)).toBe(0);
  });

  it('stops the keyset scan at 50000 rows plus one short overflow key', async () => {
    const feed = makeFeed({ provider: 'chainlink', symbol: 'HISTORY-CAP', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    const startMs = NOW - 200 * 3_600_000;
    const history = makeHistoryClient(
      Array.from({ length: 50_001 }, (_, index) => ({
        id: index + 1,
        snapshot_ts: new Date(startMs + index).toISOString(),
        provider: feed.provider,
        symbol: feed.symbol,
        chain_id: feed.chain_id,
        data_age_seconds: 10,
      })),
      { captureResponseJson: false }
    );

    await expect(
      refreshTursoFeedCadenceBaselines(
        client,
        { nowMs: NOW, lookbackHours: 720, minSamples: 1 },
        POLICY,
        history.client
      )
    ).rejects.toThrow('Cadence price history exceeds the 50000-row limit');

    const keyCalls = history.calls.filter((call) => call.columns === 'id,snapshot_ts');
    const widthCalls = history.calls.filter((call) => call.symbolPredicate?.negated);
    const contentCalls = history.calls.filter((call) => call.symbolPredicate?.negated === false);
    expect(history.calls).toHaveLength(601);
    expect(keyCalls).toHaveLength(201);
    expect(widthCalls).toHaveLength(200);
    expect(contentCalls).toHaveLength(200);
    expect(keyCalls.at(-1)).toMatchObject({
      limit: 1,
      cursor: { snapshotTime: new Date(startMs + 49_999).toISOString(), id: 50_000 },
    });
    expect(widthCalls.every((call) => call.limit === 1 && call.ids?.length === 250)).toBe(true);
    expect(contentCalls.every((call) => call.limit === 250 && call.ids?.length === 250)).toBe(true);
    const stored = await client.execute({
      sql: `SELECT COUNT(*) AS count FROM feed_cadence_baselines
        WHERE provider=? AND symbol=? AND chain_id=?`,
      args: [feed.provider, feed.symbol, feed.chain_id],
    });
    expect(Number(stored.rows[0].count)).toBe(0);
  });

  it('rejects a 721-hour lookback before querying or publishing', async () => {
    const execute = jest.fn();
    const batch = jest.fn();
    const untouchedClient = { execute, batch } as unknown as Client;

    await expect(
      refreshTursoFeedCadenceBaselines(untouchedClient, { nowMs: NOW, lookbackHours: 721 }, POLICY)
    ).rejects.toThrow('lookbackHours must be an integer between 1 and 720');
    expect(execute).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });

  it('configures only integer cadence lookbacks from 1 through 720 hours', () => {
    expect(readTursoFeedCadenceLookbackHours('')).toBe(48);
    expect(readTursoFeedCadenceLookbackHours('121')).toBe(121);
    expect(readTursoFeedCadenceLookbackHours('720')).toBe(720);
    expect(() => readTursoFeedCadenceLookbackHours('720.5')).toThrow(/integer between 1 and 720/);
    expect(() => readTursoFeedCadenceLookbackHours('721')).toThrow(/integer between 1 and 720/);
  });
});

describe('refreshTursoFeedCadenceBaselines aggregation and publication safeguards', () => {
  it('fails cadence refresh closed when the registry mirror is stale', async () => {
    await publishFeeds([makeFeed()], NOW - POLICY.maxAgeMs - 1);
    await expect(refreshTursoFeedCadenceBaselines(client, { nowMs: NOW }, POLICY)).rejects.toThrow(
      /stale/
    );
  });

  it('fails cadence refresh closed when the registry publication time is in the future', async () => {
    await publishFeeds([makeFeed()], NOW + 1);
    await expect(refreshTursoFeedCadenceBaselines(client, { nowMs: NOW }, POLICY)).rejects.toThrow(
      /future publication timestamp/
    );
  });

  it('fences a delayed older refresh across callers and retains the newer registry snapshot', async () => {
    const btc = makeFeed({ provider: 'chainlink', symbol: 'BTC', chain_id: 1 });
    const removedEth = makeFeed({ provider: 'chainlink', symbol: 'ETH', chain_id: 1 });
    const addedSol = makeFeed({ provider: 'chainlink', symbol: 'SOL', chain_id: 1 });
    await publishFeeds([btc, removedEth], NOW - 5_000);
    await insertAges(btc, Array(12).fill(10), START);

    let releaseOlderBatch!: () => void;
    let signalOlderBatch!: () => void;
    const olderBatchGate = new Promise<void>((resolve) => {
      releaseOlderBatch = resolve;
    });
    const olderBatchReached = new Promise<void>((resolve) => {
      signalOlderBatch = resolve;
    });
    const originalBatch = client.batch.bind(client);
    const delayedClient = new Proxy(client, {
      get(target, property, receiver) {
        if (property === 'batch') {
          return async (...args: Parameters<Client['batch']>) => {
            const statements = args[0];
            const containsCadencePublication =
              Array.isArray(statements) &&
              statements.some((statement) => {
                const sql =
                  typeof statement === 'string'
                    ? statement
                    : ((statement as { sql?: string }).sql ?? '');
                return sql.includes('INSERT INTO feed_cadence_baselines');
              });
            if (containsCadencePublication) {
              signalOlderBatch();
              await olderBatchGate;
            }
            return originalBatch(...args);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Client;

    const olderRefresh = refreshTursoFeedCadenceBaselines(
      delayedClient,
      { nowMs: NOW - 1_000 },
      POLICY
    );
    await olderBatchReached;
    try {
      await publishFeeds([btc, addedSol], NOW - 500);
      await client.execute('DELETE FROM price_snapshots');
      await insertAges(btc, Array(12).fill(200), START);
      await insertAges(addedSol, Array(12).fill(300), START);
      await refreshTursoFeedCadenceBaselines(client, { nowMs: NOW }, POLICY);
    } finally {
      releaseOlderBatch();
    }

    await expect(olderRefresh).rejects.toThrow(/superseded/);
    const rows = await client.execute(
      `SELECT provider,symbol,p90_seconds,updated_at_ms
        FROM feed_cadence_baselines ORDER BY symbol`
    );
    expect(rows.rows).toEqual([
      expect.objectContaining({
        provider: 'chainlink',
        symbol: 'BTC',
        p90_seconds: 200,
        updated_at_ms: NOW,
      }),
      expect.objectContaining({
        provider: 'chainlink',
        symbol: 'SOL',
        p90_seconds: 300,
        updated_at_ms: NOW,
      }),
    ]);
  });

  it('computes p90 with percentile_cont interpolation and skips under-sampled feeds', async () => {
    const trusted = makeFeed({ provider: 'chainlink', symbol: 'BTC', chain_id: 1 });
    await publishFeeds([trusted], NOW - 1_000);

    // 12 samples: sorted p90 index = 0.9 * 11 = 9.9 -> 40 + 0.9 * 10 = 49.
    await insertAges(trusted, [10, 20, 30, 40, 50, 10, 20, 30, 40, 50, 10, 20], START);

    const result = await refreshTursoFeedCadenceBaselines(client, { nowMs: NOW }, POLICY);
    expect(result).toEqual({ updated: 1, scanned: 1 });

    const stored = await client.execute(
      `SELECT p90_seconds FROM feed_cadence_baselines
        WHERE provider='chainlink' AND symbol='BTC' AND chain_id=1`
    );
    expect(Number(stored.rows[0].p90_seconds)).toBe(49);
  });

  it('writes NULL for feeds without enough samples and for untrusted providers', async () => {
    const underSampled = makeFeed({ provider: 'chainlink', symbol: 'ETH', chain_id: 1 });
    const untrusted = makeFeed({ provider: 'dia', symbol: 'BTC', chain_id: 1 });
    await publishFeeds([underSampled, untrusted], NOW - 1_000);

    await insertAges(underSampled, [10, 10, 10], START); // 3 < minSamples 12
    await insertAges(untrusted, Array(20).fill(5), START); // trusted-list gate

    await refreshTursoFeedCadenceBaselines(client, { nowMs: NOW }, POLICY);

    const rows = await client.execute(
      'SELECT symbol, p90_seconds FROM feed_cadence_baselines ORDER BY symbol'
    );
    expect(rows.rows.length).toBe(2);
    expect(rows.rows.every((row) => row.p90_seconds === null)).toBe(true);
  });

  it('matches PostgreSQL float8 ties-to-even rounding for the interpolated p90', async () => {
    const feed = makeFeed({ provider: 'api3', symbol: 'LINK', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    // 6 samples: index 4.5 -> a[4]=4, a[5]=5 -> exact 4.5 -> ties-to-even 4.
    await insertAges(feed, [0, 0, 0, 0, 4, 5], START);

    await refreshTursoFeedCadenceBaselines(client, { nowMs: NOW, minSamples: 6 }, POLICY);

    const stored = await client.execute(
      `SELECT p90_seconds FROM feed_cadence_baselines WHERE symbol='LINK'`
    );
    expect(Number(stored.rows[0].p90_seconds)).toBe(4);
  });

  it('accepts exactly the row cap and rejects one overflow row before publishing', async () => {
    const runWithWindowRows = async (
      windowRows: number,
      sampleLabels = { provider: 'chainlink', symbol: 'BTC' }
    ) => {
      const feed = makeFeed({ provider: 'chainlink', symbol: 'BTC', chain_id: 1 });
      await publishFeeds([feed], NOW - 1_000);
      let offset = 0;
      let batchCalls = 0;
      const pageLimits: number[] = [];
      const pageArgs: unknown[][] = [];
      const boundedClient = new Proxy(client as object, {
        get(target, property) {
          const actual = target as Client;
          if (property === 'execute') {
            return (statement: Parameters<Client['execute']>[0]) => {
              const sql = typeof statement === 'string' ? statement : statement.sql;
              if (!sql.includes('FROM price_snapshots')) {
                return actual.execute(statement);
              }
              const args = typeof statement === 'string' ? [] : (statement.args ?? []);
              const limit = Number(args.at(-1));
              pageLimits.push(limit);
              pageArgs.push(args);
              const count = Math.min(limit, windowRows - offset);
              const rows = Array.from({ length: count }, (_, index) => ({
                slot_ms: NOW - 60_000 + offset + index,
                provider: sampleLabels.provider,
                symbol: sampleLabels.symbol,
                identity_text_overflow: 0,
                chain_id: 1,
                data_age_seconds: 10,
              }));
              offset += count;
              return Promise.resolve({ rows });
            };
          }
          if (property === 'batch') {
            return (...args: Parameters<Client['batch']>) => {
              batchCalls += 1;
              return actual.batch(...args);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as Client;

      const result = refreshTursoFeedCadenceBaselines(boundedClient, { nowMs: NOW }, POLICY);
      return { result, pageLimits, pageArgs, getBatchCalls: () => batchCalls };
    };

    const exact = await runWithWindowRows(50_000);
    await expect(exact.result).resolves.toEqual({ updated: 1, scanned: 1 });
    expect(exact.pageLimits).toHaveLength(51);
    expect(exact.pageLimits.at(-1)).toBe(1);
    expect(exact.pageArgs[1].slice(2, 6)).toEqual([NOW - 60_000 + 999, 'chainlink', 'BTC', 1]);
    expect(exact.getBatchCalls()).toBe(1);
    const published = await client.execute(
      `SELECT p90_seconds FROM feed_cadence_baselines WHERE provider='chainlink' AND symbol='BTC'`
    );
    expect(Number(published.rows[0].p90_seconds)).toBe(10);

    const overflow = await runWithWindowRows(50_001);
    await expect(overflow.result).rejects.toThrow('50000-row limit');
    expect(overflow.pageLimits).toHaveLength(51);
    expect(overflow.pageLimits.at(-1)).toBe(1);
    expect(overflow.getBatchCalls()).toBe(0);
  });

  it('stops at the estimated byte cap before publishing wide snapshot rows', async () => {
    const wideLabels = { provider: 'p'.repeat(512), symbol: '😀'.repeat(256) };
    const result = await (async () => {
      const feed = makeFeed({ provider: 'chainlink', symbol: 'BTC', chain_id: 1 });
      await publishFeeds([feed], NOW - 1_000);
      let offset = 0;
      let batchCalls = 0;
      const boundedClient = new Proxy(client as object, {
        get(target, property) {
          const actual = target as Client;
          if (property === 'execute') {
            return (statement: Parameters<Client['execute']>[0]) => {
              const sql = typeof statement === 'string' ? statement : statement.sql;
              if (!sql.includes('FROM price_snapshots')) {
                return actual.execute(statement);
              }
              const args = typeof statement === 'string' ? [] : (statement.args ?? []);
              const limit = Number(args.at(-1));
              const count = Math.min(limit, 10_200 - offset);
              const rows = Array.from({ length: count }, (_, index) => ({
                slot_ms: NOW - 20_000 + offset + index,
                provider: wideLabels.provider,
                symbol: wideLabels.symbol,
                identity_text_overflow: 0,
                chain_id: 1,
                data_age_seconds: 10,
              }));
              offset += count;
              return Promise.resolve({ rows });
            };
          }
          if (property === 'batch') {
            return (...args: Parameters<Client['batch']>) => {
              batchCalls += 1;
              return actual.batch(...args);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as Client;
      const refresh = refreshTursoFeedCadenceBaselines(boundedClient, { nowMs: NOW }, POLICY);
      return { refresh, getBatchCalls: () => batchCalls };
    })();

    await expect(result.refresh).rejects.toThrow('estimated 16 MiB read limit');
    expect(result.getBatchCalls()).toBe(0);
  });

  it('does not return an oversized provider identity to Node or serialize it into a snapshot', async () => {
    const feed = makeFeed({ provider: 'chainlink', symbol: 'BTC', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    const oversizedProvider = 'p'.repeat(2 * 1024 * 1024);
    await insertSnapshot({
      slotMs: NOW - 60_000,
      provider: oversizedProvider,
      symbol: 'BTC',
      chainId: 1,
      dataAgeSeconds: 10,
    });

    let windowRows: Record<string, unknown>[] = [];
    let windowSql = '';
    let batchCalls = 0;
    const boundedClient = new Proxy(client as object, {
      get(target, property) {
        const actual = target as Client;
        if (property === 'execute') {
          return async (statement: Parameters<Client['execute']>[0]) => {
            const sql = typeof statement === 'string' ? statement : statement.sql;
            const result = await actual.execute(statement);
            if (sql.includes('FROM price_snapshots')) {
              windowSql = sql;
              windowRows = result.rows as unknown as Record<string, unknown>[];
            }
            return result;
          };
        }
        if (property === 'batch') {
          return (...args: Parameters<Client['batch']>) => {
            batchCalls += 1;
            return actual.batch(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Client;

    await expect(
      refreshTursoFeedCadenceBaselines(boundedClient, { nowMs: NOW }, POLICY)
    ).rejects.toThrow('provider/symbol exceeds the configured byte limit');
    expect(windowSql).toContain('length(CAST(provider AS BLOB))');
    expect(windowSql).toContain('identity_text_overflow');
    expect(windowRows).toHaveLength(1);
    expect(windowRows[0].provider).toBeNull();
    expect(windowRows[0].symbol).toBe('BTC');
    expect(windowRows[0].identity_text_overflow).toBe(1);
    const returnedJson = JSON.stringify(windowRows);
    expect(returnedJson).not.toContain(oversizedProvider);
    expect(returnedJson.length).toBeLessThan(256);
    expect(batchCalls).toBe(0);
  });

  it('accepts only finite PostgreSQL int4 ages and enforces both range boundaries', async () => {
    const feed = makeFeed({ provider: 'chainlink', symbol: 'BTC', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    let windowAges: Array<number | string | null> = [2_147_483_647];
    let batchCalls = 0;
    const boundedClient = new Proxy(client as object, {
      get(target, property) {
        const actual = target as Client;
        if (property === 'execute') {
          return (statement: Parameters<Client['execute']>[0]) => {
            const sql = typeof statement === 'string' ? statement : statement.sql;
            if (!sql.includes('FROM price_snapshots')) return actual.execute(statement);
            const rows = windowAges.map((age, index) => ({
              slot_ms: NOW - 60_000 + index,
              provider: 'chainlink',
              symbol: 'BTC',
              identity_text_overflow: 0,
              chain_id: 1,
              data_age_seconds: age,
            }));
            return Promise.resolve({ rows });
          };
        }
        if (property === 'batch') {
          return (...args: Parameters<Client['batch']>) => {
            batchCalls += 1;
            return actual.batch(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Client;

    await refreshTursoFeedCadenceBaselines(boundedClient, { nowMs: NOW, minSamples: 1 }, POLICY);
    let stored = await client.execute(
      `SELECT p90_seconds FROM feed_cadence_baselines WHERE provider='chainlink' AND symbol='BTC'`
    );
    expect(Number(stored.rows[0].p90_seconds)).toBe(2_147_483_647);

    windowAges = [-2_147_483_648];
    await refreshTursoFeedCadenceBaselines(boundedClient, { nowMs: NOW, minSamples: 1 }, POLICY);
    stored = await client.execute(
      `SELECT p90_seconds FROM feed_cadence_baselines WHERE provider='chainlink' AND symbol='BTC'`
    );
    expect(stored.rows[0].p90_seconds).toBeNull();

    for (const invalidAge of [
      1.5,
      '1.5',
      '1e2',
      Number.POSITIVE_INFINITY,
      Number.NaN,
      2_147_483_648,
      -2_147_483_649,
      '2147483648',
    ]) {
      windowAges = [invalidAge];
      const batchesBefore = batchCalls;
      await expect(
        refreshTursoFeedCadenceBaselines(boundedClient, { nowMs: NOW, minSamples: 1 }, POLICY)
      ).rejects.toThrow('expected a PostgreSQL integer');
      expect(batchCalls).toBe(batchesBefore);
    }
  });

  it('retains the previous baseline set when an atomic publication batch fails', async () => {
    const btc = makeFeed({ provider: 'chainlink', symbol: 'BTC', chain_id: 1 });
    const eth = makeFeed({ provider: 'chainlink', symbol: 'ETH', chain_id: 1 });
    await publishFeeds([btc, eth], NOW - 1_000);
    await insertAges(btc, Array(12).fill(300), START);
    await insertAges(eth, Array(12).fill(500), START);
    await client.batch(
      [
        {
          sql: `INSERT INTO feed_cadence_baselines(provider,symbol,chain_id,p90_seconds,updated_at_ms)
            VALUES(?,?,?,?,?)`,
          args: ['chainlink', 'BTC', 1, 111, NOW - 5_000],
        },
        {
          sql: `INSERT INTO feed_cadence_baselines(provider,symbol,chain_id,p90_seconds,updated_at_ms)
            VALUES(?,?,?,?,?)`,
          args: ['chainlink', 'ETH', 1, 222, NOW - 5_000],
        },
      ],
      'write'
    );
    await client.execute(`CREATE TRIGGER fail_cadence_publish
      BEFORE INSERT ON feed_cadence_baselines
      WHEN NEW.symbol='ETH'
      BEGIN SELECT RAISE(ABORT, 'forced cadence publish failure'); END`);

    await expect(refreshTursoFeedCadenceBaselines(client, { nowMs: NOW }, POLICY)).rejects.toThrow(
      'forced cadence publish failure'
    );
    const stored = await client.execute(
      `SELECT symbol,p90_seconds,updated_at_ms FROM feed_cadence_baselines ORDER BY symbol`
    );
    expect(
      stored.rows.map((row) => [
        String(row.symbol),
        Number(row.p90_seconds),
        Number(row.updated_at_ms),
      ])
    ).toEqual([
      ['BTC', 111, NOW - 5_000],
      ['ETH', 222, NOW - 5_000],
    ]);
  });
});

describe('refreshTursoFeedCadenceBaselines retained rows', () => {
  it('ignores negative and out-of-window samples', async () => {
    const feed = makeFeed({ provider: 'supra', symbol: 'SOL', chain_id: 1 });
    await publishFeeds([feed], NOW - 1_000);
    // 12 in-window samples (p90 = 60) plus an out-of-window and a negative one.
    await insertAges(feed, Array(12).fill(60), START);
    await insertSnapshot({
      slotMs: NOW - 72 * 3_600_000, // outside the 48h window
      provider: 'supra',
      symbol: 'SOL',
      chainId: 1,
      dataAgeSeconds: 9999,
    });
    await insertSnapshot({
      slotMs: START + 60_000,
      provider: 'supra',
      symbol: 'SOL',
      chainId: 1,
      dataAgeSeconds: -5,
    });

    await refreshTursoFeedCadenceBaselines(client, { nowMs: NOW }, POLICY);

    const stored = await client.execute(
      `SELECT p90_seconds FROM feed_cadence_baselines WHERE symbol='SOL'`
    );
    expect(Number(stored.rows[0].p90_seconds)).toBe(60);
  });

  it('refreshes baselines on subsequent runs and sweeps rows of deactivated feeds', async () => {
    const kept = makeFeed({ provider: 'chainlink', symbol: 'BTC', chain_id: 1 });
    const removed = makeFeed({ provider: 'chainlink', symbol: 'DOGE', chain_id: 1 });
    await publishFeeds([kept, removed], NOW - 1_000);
    await insertAges(kept, Array(12).fill(100), START);
    await insertAges(removed, Array(12).fill(100), START);
    await refreshTursoFeedCadenceBaselines(client, { nowMs: NOW }, POLICY);

    // Second run: DOGE left the registry, BTC cadence changed.
    await publishFeeds([kept], NOW - 500);
    await client.execute({
      sql: `DELETE FROM price_snapshots WHERE symbol='BTC'`,
      args: [],
    });
    await insertAges(kept, Array(12).fill(200), START + 3_600_000);
    await refreshTursoFeedCadenceBaselines(client, { nowMs: NOW + 1_000 }, POLICY);

    const rows = await client.execute(
      'SELECT symbol, p90_seconds FROM feed_cadence_baselines ORDER BY symbol'
    );
    expect(rows.rows.length).toBe(1);
    expect(rows.rows[0].symbol).toBe('BTC');
    expect(Number(rows.rows[0].p90_seconds)).toBe(200);
  });
});

describe('roundPostgresFloat8ToInteger', () => {
  it('uses ties-to-even at positive and negative halves and preserves integers', () => {
    expect([0.5, 1.5, 2.5, -0.5, -1.5, -2.5, 4, -4].map(roundPostgresFloat8ToInteger)).toEqual([
      0, 2, 2, 0, -2, -2, 4, -4,
    ]);
    expect(roundPostgresFloat8ToInteger(-2_147_483_648)).toBe(-2_147_483_648);
    expect(() => roundPostgresFloat8ToInteger(2_147_483_647.5)).toThrow(/integer range/);
  });
});

describe('readTursoFeedCadenceBaselines', () => {
  it('returns the most lenient (max) p90 per provider for a symbol', async () => {
    const now = Date.now();
    const ethBase = { provider: 'chainlink', symbol: 'ETH', chain_id: 1 };
    await publishFeeds(
      [makeFeed({ ...ethBase, chain_id: 1 }), makeFeed({ ...ethBase, chain_id: 56 })],
      now
    );
    await insertAges({ ...ethBase, chain_id: 1 }, Array(12).fill(30), now - 3_600_000);
    await insertAges({ ...ethBase, chain_id: 56 }, Array(12).fill(90), now - 3_600_000);

    await refreshTursoFeedCadenceBaselines(client, { nowMs: now }, POLICY);

    const map = await readTursoFeedCadenceBaselines(client, 'ETH');
    expect(map.get('chainlink')).toBe(90);
  });
});
