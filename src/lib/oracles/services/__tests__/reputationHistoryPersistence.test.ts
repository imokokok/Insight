import { createServiceRoleClient } from '@/lib/supabase/server';
import { roundPostgresNumericToScale } from '@/lib/turso/ops/reputationRepository';

import { selectUnstoredReputationHistoryRows } from '../reputationHistoryPersistence';
import { reputationService } from '../reputationService';

jest.mock('@/lib/supabase/server', () => ({
  createServiceRoleClient: jest.fn(),
}));

jest.mock('@/lib/oracles/factory', () => ({
  getDefaultFactory: jest.fn(() => ({})),
}));

jest.mock('@/lib/utils/logger', () => ({
  createLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

const mockCreateServiceRoleClient = createServiceRoleClient as jest.MockedFunction<
  typeof createServiceRoleClient
>;

const originalTursoReputationMode = process.env.TURSO_REPUTATION_MODE;

interface ServiceWriteRow {
  provider: string;
  symbol: string;
  snapshot_time: string;
  deviation_pct: number | null;
  [key: string]: unknown;
}

interface ServiceEntry extends Record<string, unknown> {
  provider: string;
  symbol: string;
  deviation_pct: number;
}

interface ServicePersistenceClientOptions {
  batchFailures?: Array<{ message: string; commitRows: number }>;
  failedRowAttempts?: number[];
}

function makeServiceEntry(symbol: string, deviation_pct: number): ServiceEntry {
  return {
    provider: 'chainlink',
    symbol,
    price: 1,
    consensus_price: 1,
    deviation_pct,
    latency_ms: 100,
    confidence: 0.9,
    data_age_seconds: 10,
    is_success: true,
    error_message: null,
    failure_mode: 'none',
    signal_vector: null,
    consensus_context: null,
  };
}

function stubReputationCalculation(entries: ServiceEntry[]): void {
  const service = reputationService as unknown as {
    loadActiveSymbolsByProvider: () => Promise<Record<string, Set<string>>>;
    resolveTopSymbols: () => Promise<string[]>;
    calculateSymbolEntries: (...args: unknown[]) => Promise<{
      entries: ServiceEntry[];
      total: number;
      success: number;
      failed: number;
    }>;
  };
  jest.spyOn(service, 'loadActiveSymbolsByProvider').mockResolvedValue({});
  jest.spyOn(service, 'resolveTopSymbols').mockResolvedValue(['BTC']);
  jest.spyOn(service, 'calculateSymbolEntries').mockResolvedValue({
    entries,
    total: entries.length,
    success: entries.length,
    failed: 0,
  });
}

function makeServicePersistenceClient(options: ServicePersistenceClientOptions = {}) {
  const storedRows = new Map<
    string,
    Pick<ServiceWriteRow, 'provider' | 'symbol' | 'snapshot_time'>
  >();
  const insertPayloads: ServiceWriteRow[][] = [];
  let batchAttempt = 0;
  let rowAttempt = 0;

  const store = (row: ServiceWriteRow) => {
    storedRows.set(JSON.stringify([row.snapshot_time, row.provider, row.symbol]), {
      provider: row.provider,
      symbol: row.symbol,
      snapshot_time: row.snapshot_time,
    });
  };

  const insert = jest.fn(async (payload: unknown) => {
    const rows = (Array.isArray(payload) ? payload : [payload]) as ServiceWriteRow[];
    insertPayloads.push(rows.map((row) => ({ ...row })));

    if (Array.isArray(payload)) {
      const plannedFailure = options.batchFailures?.[batchAttempt];
      batchAttempt++;
      if (plannedFailure) {
        rows.slice(0, plannedFailure.commitRows).forEach(store);
        return { error: { message: plannedFailure.message } };
      }
      rows.forEach(store);
      return { error: null };
    }

    const currentRowAttempt = rowAttempt++;
    if (options.failedRowAttempts?.includes(currentRowAttempt)) {
      return { error: { message: `simulated row insert failure ${currentRowAttempt}` } };
    }
    rows.forEach(store);
    return { error: null };
  });

  const select = jest.fn(() => ({
    eq: jest.fn((_column: string, snapshotTime: string) => ({
      limit: jest.fn(async (_maximumRows: number) => ({
        data: [...storedRows.values()]
          .filter((row) => row.snapshot_time === snapshotTime)
          .map(({ provider, symbol }) => ({ provider, symbol })),
        error: null,
      })),
    })),
  }));
  const from = jest.fn(() => ({ select, insert }));
  const rpc = jest.fn().mockResolvedValue({ data: null, error: null });

  return {
    client: { from, rpc } as never,
    insertPayloads,
    rpc,
    storedRows,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.TURSO_REPUTATION_MODE = 'supabase';
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalTursoReputationMode === undefined) delete process.env.TURSO_REPUTATION_MODE;
  else process.env.TURSO_REPUTATION_MODE = originalTursoReputationMode;
});

function historyRow(provider: string, symbol: string, snapshot_time = '2026-12-12T02:13:00.000Z') {
  return { provider, symbol, snapshot_time, value: `${provider}/${symbol}` };
}

function makeSupabaseClient(
  data: Array<{ provider: string; symbol: string }> | null,
  error: { message: string } | null = null
) {
  const limit = jest.fn().mockResolvedValue({ data, error });
  const eq = jest.fn(() => ({ limit }));
  const select = jest.fn(() => ({ eq }));
  const from = jest.fn(() => ({ select }));
  return { client: { from } as never, from, select, eq, limit };
}

describe('selectUnstoredReputationHistoryRows', () => {
  it('skips rows already persisted for the dispatch slot and deduplicates the pending batch', async () => {
    const existing = makeSupabaseClient([{ provider: 'chainlink', symbol: 'BTC' }]);
    const rows = [
      historyRow('chainlink', 'BTC'),
      historyRow('api3', 'ETH'),
      historyRow('api3', 'ETH'),
    ];

    await expect(selectUnstoredReputationHistoryRows(existing.client, rows)).resolves.toEqual([
      rows[1],
    ]);
    expect(existing.from).toHaveBeenCalledWith('reputation_history');
    expect(existing.select).toHaveBeenCalledWith('provider,symbol');
    expect(existing.eq).toHaveBeenCalledWith('snapshot_time', rows[0].snapshot_time);
    expect(existing.limit).toHaveBeenCalledWith(501);
  });

  it('fails closed when the slot lookup fails or returns more rows than the run cap', async () => {
    const rows = [historyRow('chainlink', 'BTC')];
    const failed = makeSupabaseClient(null, { message: 'timeout' });
    await expect(selectUnstoredReputationHistoryRows(failed.client, rows)).rejects.toThrow(
      'Failed to check reputation history slot: timeout'
    );

    const overflowing = makeSupabaseClient(
      Array.from({ length: 501 }, (_, index) => ({
        provider: `provider-${index}`,
        symbol: `symbol-${index}`,
      }))
    );
    await expect(selectUnstoredReputationHistoryRows(overflowing.client, rows)).rejects.toThrow(
      '500-row idempotency limit'
    );
  });

  it('rejects mixed snapshot slots before querying', async () => {
    const supabase = makeSupabaseClient([]);
    await expect(
      selectUnstoredReputationHistoryRows(supabase.client, [
        historyRow('chainlink', 'BTC'),
        historyRow('api3', 'ETH', '2026-12-12T02:15:00.000Z'),
      ])
    ).rejects.toThrow('requires one snapshot slot');
    expect(supabase.from).not.toHaveBeenCalled();
  });
});

describe('reputation history service write path', () => {
  const snapshotTime = '2026-12-12T02:13:00.000Z';

  it('sends PostgreSQL NUMERIC(8,4) rounded deviations to the persistence client', async () => {
    const cases = [
      [0.00015, 0.0002],
      [-0.00015, -0.0002],
      [0.000149, 0.0001],
      [-0.000149, -0.0001],
      [0.000151, 0.0002],
      [-0.000151, -0.0002],
      [9_999.99995, 9_999.9999],
      [-9_999.99995, -9_999.9999],
    ] as const;
    const entries = cases.map(([deviation, _expected], index) =>
      makeServiceEntry(`EDGE-${index}`, deviation)
    );
    const persistence = makeServicePersistenceClient();
    stubReputationCalculation(entries);
    mockCreateServiceRoleClient.mockReturnValue(persistence.client);

    await expect(reputationService.calculateAndStore({ snapshotTime })).resolves.toEqual({
      total: entries.length,
      success: entries.length,
      failed: 0,
    });

    const writtenRows = persistence.insertPayloads[0];
    expect(writtenRows.map((row) => row.deviation_pct)).toEqual(
      cases.map(([, expected]) => expected)
    );

    const aggregatorValues = writtenRows.map((row) =>
      roundPostgresNumericToScale(row.deviation_pct ?? 0, 4)
    );
    expect(aggregatorValues).toEqual(cases.map(([, expected]) => expected));
  });

  it('aggregates after a complete row fallback and skips writes on a successful retry', async () => {
    const entries = [
      makeServiceEntry('BTC', 0.25),
      makeServiceEntry('ETH', -0.25),
      makeServiceEntry('SOL', 0.5),
    ];
    const persistence = makeServicePersistenceClient({
      batchFailures: [{ message: 'simulated lost batch response', commitRows: 0 }],
    });
    stubReputationCalculation(entries);
    mockCreateServiceRoleClient.mockReturnValue(persistence.client);

    await expect(reputationService.calculateAndStore({ snapshotTime })).resolves.toEqual({
      total: entries.length,
      success: entries.length,
      failed: 0,
    });
    expect(persistence.storedRows.size).toBe(entries.length);
    expect(persistence.rpc).toHaveBeenCalledTimes(1);
    expect(persistence.insertPayloads.map((rows) => rows.length)).toEqual([3, 1, 1, 1]);

    await expect(reputationService.calculateAndStore({ snapshotTime })).resolves.toEqual({
      total: entries.length,
      success: entries.length,
      failed: 0,
    });
    expect(persistence.storedRows.size).toBe(entries.length);
    expect(persistence.insertPayloads.map((rows) => rows.length)).toEqual([3, 1, 1, 1]);
    expect(persistence.rpc).toHaveBeenCalledTimes(2);
  });

  it('fails before aggregation after partial fallback and resumes missing rows on retry', async () => {
    const entries = [
      makeServiceEntry('BTC', 0.25),
      makeServiceEntry('ETH', -0.25),
      makeServiceEntry('SOL', 0.5),
    ];
    const persistence = makeServicePersistenceClient({
      batchFailures: [{ message: 'simulated partially committed batch', commitRows: 1 }],
      failedRowAttempts: [1],
    });
    stubReputationCalculation(entries);
    mockCreateServiceRoleClient.mockReturnValue(persistence.client);

    await expect(reputationService.calculateAndStore({ snapshotTime })).rejects.toThrow(
      /1\/2 inserted/
    );
    expect(persistence.storedRows.size).toBe(2);
    expect(persistence.rpc).not.toHaveBeenCalled();

    await expect(reputationService.calculateAndStore({ snapshotTime })).resolves.toEqual({
      total: entries.length,
      success: entries.length,
      failed: 0,
    });
    expect(persistence.storedRows.size).toBe(entries.length);
    expect(persistence.insertPayloads.map((rows) => rows.length)).toEqual([3, 1, 1, 1]);
    expect(persistence.rpc).toHaveBeenCalledTimes(1);
  });
});
