/**
 * Monitored-window lifecycle tests.
 *
 * The window is pre-paid coverage, so the invariants that matter are the
 * fail-closed ones: a wrong/unknown token is indistinguishable, an exhausted
 * poll budget never issues an unpaid signal, a concurrent-poll race fails
 * closed, and the close summary is rebuilt from audit rows — not from memory.
 */

import { createHash } from 'node:crypto';

import { rateLimitStore } from '@/lib/api/middleware/rateLimitStore';
import { createServiceRoleClient } from '@/lib/supabase/server';

import { getOracleWatchSignal } from '../oracleWatchService';
import { recordPositionMonitorCheck } from '../positionMonitorAudit';
import {
  PositionMonitorError,
  closePositionMonitorWindow,
  pollPositionMonitorWindow,
} from '../positionMonitorEngine';

import type { OracleWatchResult } from '../oracleWatchService';

jest.mock('@/lib/supabase/server', () => ({ createServiceRoleClient: jest.fn() }));
jest.mock('../oracleWatchService', () => ({ getOracleWatchSignal: jest.fn() }));
jest.mock('@/lib/attestations/pulseAttestation', () => ({
  signPulseAttestation: jest.fn().mockResolvedValue(null),
}));
jest.mock('../positionMonitorAudit', () => ({
  recordPositionMonitorCheck: jest.fn().mockResolvedValue(undefined),
}));

const mockCreateClient = createServiceRoleClient as jest.MockedFunction<
  typeof createServiceRoleClient
>;
const mockGetSignal = getOracleWatchSignal as jest.MockedFunction<typeof getOracleWatchSignal>;
const mockRecordCheck = recordPositionMonitorCheck as jest.MockedFunction<
  typeof recordPositionMonitorCheck
>;

function signal(overrides: Partial<OracleWatchResult> = {}): OracleWatchResult {
  return {
    symbol: 'ETH',
    chain: 'arbitrum',
    verdict: 'normal',
    recommendation: 'proceed',
    maxDeviationPct: 0.2,
    agreement: 0.998,
    participantCount: 5,
    outlierCount: 0,
    staleCount: 0,
    consensusPrice: 2410.5,
    reason: 'all_gates_passed',
    mlRiskScore: 0.05,
    mlScore1h: 0.05,
    mlScore6h: 0.04,
    mlRiskLevel: 'low',
    avgReputation: 90,
    minReputation: 85,
    quorumSatisfied: true,
    requiredParticipantCount: 3,
    reasonCodes: [],
    sourceGroupCount: 3,
    requiredSourceGroupCount: 2,
    independenceSatisfied: true,
    trustScore: 96,
    trustLevel: 'high',
    trustComponents: {
      quorum: 1,
      agreement: 1,
      deviation: 1,
      ml: 0.95,
      reputation: 0.9,
      cleanliness: 1,
    },
    providers: [],
    evaluatedAt: '2026-11-03T12:00:00.000Z',
    ...overrides,
  };
}

/**
 * A Supabase query-builder stub: chainable methods return the builder,
 * `single`/`maybeSingle` resolve a `{ data, error }` response, and awaiting
 * the bare builder (fire-and-forget update in close) resolves the same shape.
 */
function builder(config: {
  value?: unknown;
  count?: number;
  dbError?: { message: string } | null;
  onMethod?: (method: string, args: unknown[]) => void;
}) {
  const response = () => ({
    data: config.value ?? null,
    count: config.count ?? null,
    error: config.dbError ?? null,
  });
  const b: Record<string, unknown> = {
    insert: (...args: unknown[]) => (config.onMethod?.('insert', args), b),
    select: (...args: unknown[]) => (config.onMethod?.('select', args), b),
    update: (...args: unknown[]) => (config.onMethod?.('update', args), b),
    eq: (...args: unknown[]) => (config.onMethod?.('eq', args), b),
    lt: (...args: unknown[]) => (config.onMethod?.('lt', args), b),
    gt: (...args: unknown[]) => (config.onMethod?.('gt', args), b),
    order: (...args: unknown[]) => (config.onMethod?.('order', args), b),
    single: () => Promise.resolve(response()),
    maybeSingle: () => Promise.resolve(response()),
    then: (
      resolve: (value: {
        data: unknown;
        count: number | null;
        error: { message: string } | null;
      }) => unknown,
      reject: (reason?: unknown) => unknown
    ) => Promise.resolve(response()).then(resolve, reject),
  };
  return b;
}

/** Queue of `client.from(table)` results, consumed left to right. */
let lastRpc: jest.Mock;

function queueFrom(
  handlers: Array<Record<string, unknown>>,
  rpcResponses: Array<{ data: unknown; error: { message: string } | null }> = []
): jest.Mock {
  const from = jest.fn(() => handlers.shift());
  const rpc = jest.fn(
    async () =>
      rpcResponses.shift() ?? { data: [{ outcome: 'RESERVED', poll_count: 1 }], error: null }
  );
  lastRpc = rpc;
  mockCreateClient.mockReturnValue({ from, rpc } as unknown as ReturnType<
    typeof createServiceRoleClient
  >);
  return from;
}

const RAW_TOKEN = 'a'.repeat(64);
const ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  symbol: 'ETH',
  chain: 'arbitrum',
  status: 'active' as const,
  payment_method: 'credits' as const,
  token_hash: createHash('sha256').update(RAW_TOKEN, 'utf8').digest('hex'),
  created_at: '2026-11-03T00:00:00.000Z',
  expires_at: '2026-11-04T00:00:00.000Z',
  closed_at: null,
  poll_count: 0,
  // Terms snapshotted when this lifecycle's included monitor was opened.
  poll_cap: 48,
  min_poll_interval_seconds: 1800,
};

beforeEach(() => {
  mockCreateClient.mockReset();
  mockGetSignal.mockReset().mockResolvedValue(signal());
  mockRecordCheck.mockReset().mockResolvedValue(undefined);
  rateLimitStore.clear?.();
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-03T06:00:00.000Z'));
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('pollPositionMonitorWindow', () => {
  it('issues the signal, records the audit row under the window, and reports usage', async () => {
    queueFrom(
      [builder({ value: ROW })],
      [{ data: [{ outcome: 'RESERVED', poll_count: 1 }], error: null }]
    );

    const result = await pollPositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`);

    expect(result.signal.verdict).toBe('normal');
    expect(result.monitor.pollCount).toBe(1);
    expect(result.monitor.pollCap).toBe(48);
    expect(mockGetSignal).toHaveBeenCalledWith('ETH', 'arbitrum');
    expect(mockRecordCheck).toHaveBeenCalledTimes(1);
    expect(mockRecordCheck.mock.calls[0][2]).toMatchObject({
      source: 'rest',
      monitorId: ROW.id,
    });
    expect(lastRpc).toHaveBeenCalledWith('reserve_position_monitor_poll', {
      p_monitor_id: ROW.id,
    });
  });

  it('uses the monitor terms stored for this lifecycle', async () => {
    queueFrom(
      [builder({ value: { ...ROW, poll_count: 5, last_poll_at: '2026-11-03T05:30:00.000Z' } })],
      [{ data: [{ outcome: 'RESERVED', poll_count: 6 }], error: null }]
    );

    const result = await pollPositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`);

    expect(result.monitor.pollCap).toBe(48);
    expect(result.monitor.pollCount).toBe(6);
    expect(lastRpc).toHaveBeenCalledWith('reserve_position_monitor_poll', {
      p_monitor_id: ROW.id,
    });
  });

  it('applies 48 polls / 30-minute interval to newly purchased windows', async () => {
    queueFrom(
      [
        builder({
          value: {
            ...ROW,
            poll_count: 1,
            last_poll_at: '2026-11-03T05:30:00.000Z',
            poll_cap: 48,
            min_poll_interval_seconds: 1800,
          },
        }),
      ],
      [{ data: [{ outcome: 'RESERVED', poll_count: 2 }], error: null }]
    );

    const result = await pollPositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`);

    expect(result.monitor.pollCap).toBe(48);
    expect(result.monitor.pollCount).toBe(2);
    expect(lastRpc).toHaveBeenCalledWith('reserve_position_monitor_poll', {
      p_monitor_id: ROW.id,
    });
  });

  it('enforces the 30-minute interval on new windows', async () => {
    queueFrom([
      builder({
        value: {
          ...ROW,
          poll_count: 1,
          last_poll_at: '2026-11-03T05:31:00.000Z',
          poll_cap: 48,
          min_poll_interval_seconds: 1800,
        },
      }),
    ]);

    await expect(pollPositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`)).rejects.toMatchObject({
      code: 'POLL_TOO_SOON',
      retryAfterSeconds: 60,
    });
  });

  it('refuses a new window at its 48-poll budget', async () => {
    queueFrom([
      builder({
        value: { ...ROW, poll_count: 48, poll_cap: 48, min_poll_interval_seconds: 1800 },
      }),
    ]);

    await expect(pollPositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`)).rejects.toMatchObject({
      code: 'POLL_CAP_REACHED',
    });
  });

  it('treats a malformed token as invalid without touching the database', async () => {
    const from = queueFrom([]);
    await expect(pollPositionMonitorWindow(ROW.id, 'not-a-token')).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
    expect(from).not.toHaveBeenCalled();
  });

  it('answers a wrong token and an unknown monitor id identically', async () => {
    queueFrom([builder({ value: ROW })]);
    await expect(pollPositionMonitorWindow(ROW.id, `plc_${'b'.repeat(64)}`)).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });

    queueFrom([builder({ value: null })]);
    await expect(
      pollPositionMonitorWindow('22222222-2222-4222-8222-222222222222', `plc_${RAW_TOKEN}`)
    ).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });

  it.each([
    ['WINDOW_CLOSED', { ...ROW, status: 'closed' as const, closed_at: '2026-11-03T01:00:00.000Z' }],
    ['WINDOW_EXPIRED', { ...ROW, expires_at: '2026-11-03T00:00:00.000Z' }],
  ])('refuses a %s window', async (code, row) => {
    queueFrom([builder({ value: row })]);
    await expect(pollPositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`)).rejects.toMatchObject({
      code,
    });
  });

  it('refuses to poll once the poll budget is exhausted', async () => {
    queueFrom([builder({ value: { ...ROW, poll_count: 48 } })]);
    await expect(pollPositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`)).rejects.toMatchObject({
      code: 'POLL_CAP_REACHED',
    });
    expect(mockGetSignal).not.toHaveBeenCalled();
  });

  it('enforces the minimum poll interval with a retry hint', async () => {
    // Date.now() is 06:00:00Z; the previous poll was 10s ago in a 30-minute cadence.
    queueFrom([
      builder({
        value: { ...ROW, poll_count: 5, last_poll_at: '2026-11-03T05:59:50.000Z' },
      }),
    ]);
    await expect(pollPositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`)).rejects.toMatchObject({
      code: 'POLL_TOO_SOON',
      retryAfterSeconds: 1790,
    });
  });

  it('fails closed when a concurrent poll consumes the last budget slot', async () => {
    queueFrom(
      [builder({ value: { ...ROW, poll_count: 47 } })],
      [{ data: [{ outcome: 'POLL_CAP_REACHED', poll_count: null }], error: null }]
    );
    await expect(pollPositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`)).rejects.toMatchObject({
      code: 'POLL_CAP_REACHED',
    });
    expect(mockGetSignal).not.toHaveBeenCalled();
    expect(mockRecordCheck).not.toHaveBeenCalled();
  });
});

describe('closePositionMonitorWindow', () => {
  it('closes the window and rebuilds the summary from audit rows', async () => {
    const checks = [
      { verdict: 'normal', recommendation: 'proceed', created_at: '2026-11-03T06:05:00.000Z' },
      {
        verdict: 'caution',
        recommendation: 'proceed_with_caution',
        created_at: '2026-11-03T07:05:00.000Z',
      },
      { verdict: 'danger', recommendation: 'halt', created_at: '2026-11-03T08:05:00.000Z' },
      { verdict: 'danger', recommendation: 'halt', created_at: '2026-11-03T09:05:00.000Z' },
    ];
    const methods: Array<[string, unknown[]]> = [];
    queueFrom([
      builder({ value: ROW, onMethod: (m, a) => methods.push([m, a]) }), // load
      builder({ onMethod: (m, a) => methods.push([m, a]) }), // close update
      builder({ value: checks, onMethod: (m, a) => methods.push([m, a]) }), // summary query
    ]);

    const summary = await closePositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`);

    expect(summary).toMatchObject({
      monitorId: ROW.id,
      status: 'closed',
      expired: false,
      pollsIssued: 4,
      haltCount: 2,
      firstHaltAt: '2026-11-03T08:05:00.000Z',
      lastHaltAt: '2026-11-03T09:05:00.000Z',
      verdictCounts: { normal: 1, caution: 1, danger: 2 },
      recommendationCounts: { proceed: 1, proceed_with_caution: 1, halt: 2 },
    });
    expect(summary.closedAt).toBe('2026-11-03T06:00:00.000Z');
    // The summary query is scoped to the window and ordered oldest-first.
    const orderCall = methods.find(([m]) => m === 'order');
    expect(orderCall?.[1]).toEqual(['created_at', { ascending: true }]);
  });

  it('is idempotent on an already-closed window and never re-closes it', async () => {
    const closedRow = {
      ...ROW,
      status: 'closed' as const,
      closed_at: '2026-11-03T01:00:00.000Z',
    };
    const methods: Array<[string, unknown[]]> = [];
    queueFrom([
      builder({ value: closedRow, onMethod: (m, a) => methods.push([m, a]) }),
      builder({ value: [], onMethod: (m, a) => methods.push([m, a]) }),
    ]);

    const summary = await closePositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`);

    expect(summary.closedAt).toBe('2026-11-03T01:00:00.000Z');
    expect(summary.pollsIssued).toBe(0);
    // Only the load + summary reads ran; no second close update.
    expect(methods.filter(([m]) => m === 'update')).toHaveLength(0);
  });

  it('marks an expired window as expired in its summary', async () => {
    queueFrom([
      builder({ value: { ...ROW, expires_at: '2026-11-03T00:00:00.000Z' } }),
      builder({}),
      builder({ value: [] }),
    ]);

    const summary = await closePositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`);
    expect(summary.expired).toBe(true);
  });

  it('throws a generic failure when the close update fails', async () => {
    queueFrom([builder({ value: ROW }), builder({ dbError: { message: 'update failed' } })]);

    await expect(closePositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`)).rejects.toThrow(
      'Position monitor close failed'
    );
  });

  it('accepts the lifecycle token for its embedded window', async () => {
    queueFrom([builder({ value: ROW }), builder({}), builder({ value: [] })]);

    // A lifecycle bundles this window and hands out one `plc_` token for it.
    const summary = await closePositionMonitorWindow(ROW.id, `plc_${RAW_TOKEN}`);

    expect(summary.status).toBe('closed');
  });

  it('rejects an invalid token', async () => {
    queueFrom([builder({ value: ROW })]);
    await expect(closePositionMonitorWindow(ROW.id, 'garbage')).rejects.toBeInstanceOf(
      PositionMonitorError
    );
  });
});
