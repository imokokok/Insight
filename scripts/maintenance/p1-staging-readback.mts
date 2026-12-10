/* eslint-disable no-console */
import { pathToFileURL } from 'node:url';

import { createClient } from '@libsql/client';

const EXPECTED_DATABASE_URL = 'libsql://insight-staging-imokokok.aws-ap-southeast-1.turso.io';
const HALF_HOUR_MS = 30 * 60 * 1000;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const READBACK_GRACE_MS = 30 * 60 * 1000;
const EXPECTED_SLOTS = 48;
const W1_PREFLIGHT_SLOTS = 4;
const W1_PREFLIGHT_WINDOW_MS = 2 * 60 * 60 * 1000;
const W1_PREFLIGHT_START_AT = '2026-12-07T16:00:00.000Z';
const W1_PREFLIGHT_END_AT = '2026-12-07T18:00:00.000Z';
const W1_PREFLIGHT_START_MS = Date.parse(W1_PREFLIGHT_START_AT);
const W1_PREFLIGHT_END_MS = Date.parse(W1_PREFLIGHT_END_AT);
const PREFLIGHT_OVERFLOW_LIMIT = W1_PREFLIGHT_SLOTS + 1;
const EXPECTED_READONLY_TOKEN_EVIDENCE = 'verified:insight-staging:read-only';

type ReadbackMode = 'preflight' | 'reconcile';

export type W1PreflightSlot = {
  n: number;
  slot_ms: number;
  result: string;
};

export function requiredBoundary(value: string, name: string): number {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(00|30):00(?:\.000)?Z$/.exec(value);
  const timestamp = Date.parse(value);
  if (!match || !Number.isFinite(timestamp)) {
    throw new Error(`${name} must be a UTC ISO-8601 :00 or :30 boundary.`);
  }
  const canonical = new Date(timestamp).toISOString().replace('.000Z', 'Z');
  if (canonical !== value.replace('.000Z', 'Z')) {
    throw new Error(`${name} must be a valid UTC timestamp.`);
  }
  return timestamp;
}

export function validateW2Window(
  rawStart: string,
  rawEnd: string,
  nowMs = Date.now()
): { startMs: number; endMs: number; hardDeadlineMs: number } {
  const startMs = requiredBoundary(rawStart, 'P1_STAGING_W2_START_AT');
  const endMs = requiredBoundary(rawEnd, 'P1_STAGING_W2_END_AT');
  if (endMs - startMs !== WINDOW_MS) {
    throw new Error('The W2 reconciliation interval must be exactly 24 hours.');
  }
  if (nowMs < endMs) {
    throw new Error('The bounded W2 readback cannot run before the window has ended.');
  }
  const hardDeadlineMs = endMs + READBACK_GRACE_MS;
  if (nowMs >= hardDeadlineMs) {
    throw new Error('The bounded W2 readback cannot run at or after its hard deadline.');
  }
  return { startMs, endMs, hardDeadlineMs };
}

export function validateW1PreflightWindow(
  rawStart: string,
  rawEnd: string
): { startMs: number; endMs: number } {
  const startMs = requiredBoundary(rawStart, 'start_at');
  const endMs = requiredBoundary(rawEnd, 'end_at');
  if (endMs - startMs !== W1_PREFLIGHT_WINDOW_MS) {
    throw new Error('The W1 preflight interval must be exactly two hours (four half-hour slots).');
  }
  if (rawStart !== W1_PREFLIGHT_START_AT || rawEnd !== W1_PREFLIGHT_END_AT) {
    throw new Error(
      `The W1 preflight interval must match the fixed historical UTC window (${W1_PREFLIGHT_START_AT} to ${W1_PREFLIGHT_END_AT}).`
    );
  }
  return { startMs, endMs };
}

export function validateReadOnlyTokenGate(token: string, evidence: string): void {
  if (!token) throw new Error('A separate read-only Staging Turso token is required.');
  if (evidence !== EXPECTED_READONLY_TOKEN_EVIDENCE) {
    throw new Error('Readback requires verified single-database read-only token evidence.');
  }
}

export function assertBeforeHardDeadline(hardDeadlineMs: number, nowMs = Date.now()): void {
  if (nowMs >= hardDeadlineMs) {
    throw new Error('The bounded W2 readback cannot start SQL at or after its hard deadline.');
  }
}

export function buildPreflightQuery(startMs: number, endMs: number) {
  return {
    sql: `WITH RECURSIVE expected(slot_ms, n) AS (
            SELECT CAST(? AS INTEGER), 0
            UNION ALL
            SELECT slot_ms + ${HALF_HOUR_MS}, n + 1 FROM expected WHERE n < ${W1_PREFLIGHT_SLOTS - 1}
          ),
          window_count AS (
            SELECT count(*) AS slots_in_window
            FROM (
              SELECT slot_ms FROM snapshot_slots
              WHERE slot_ms >= ? AND slot_ms < ?
              LIMIT ${PREFLIGHT_OVERFLOW_LIMIT}
            )
          )
          SELECT expected.n,
                 expected.slot_ms,
                 CASE WHEN snapshot_slots.slot_ms IS NULL THEN 'MISSING' ELSE 'present' END AS result,
                 window_count.slots_in_window
          FROM expected
          LEFT JOIN snapshot_slots ON snapshot_slots.slot_ms = expected.slot_ms
          CROSS JOIN window_count
          ORDER BY expected.n`,
    args: [startMs, startMs, endMs],
  };
}

export function normalizeW1PreflightRows(
  rawRows: readonly { [key: string]: unknown }[]
): W1PreflightSlot[] {
  return rawRows.map((row) => ({
    n: asNumber(row.n, 'n'),
    slot_ms: asNumber(row.slot_ms, 'slot_ms'),
    result: String(row.result),
  }));
}

export function isCompleteW1Preflight(
  rows: readonly W1PreflightSlot[],
  slotsInWindowCappedAtFive: number,
  startMs: number,
  endMs: number
): boolean {
  return (
    startMs === W1_PREFLIGHT_START_MS &&
    endMs === W1_PREFLIGHT_END_MS &&
    endMs - startMs === W1_PREFLIGHT_WINDOW_MS &&
    rows.length === W1_PREFLIGHT_SLOTS &&
    slotsInWindowCappedAtFive === W1_PREFLIGHT_SLOTS &&
    rows.every(
      (row, index) =>
        row.n === index &&
        row.slot_ms === startMs + index * HALF_HOUR_MS &&
        row.result === 'present'
    )
  );
}

export function buildReconcileQuery(startMs: number, endMs: number) {
  return {
    sql: `WITH RECURSIVE expected(slot_ms, n) AS (
            SELECT CAST(? AS INTEGER), 0
            UNION ALL
            SELECT slot_ms + ${HALF_HOUR_MS}, n + 1 FROM expected WHERE n < ${EXPECTED_SLOTS - 1}
          ),
          window_count AS (
            SELECT count(*) AS slots_in_window
            FROM snapshot_slots
            WHERE slot_ms >= ? AND slot_ms < ?
          )
          SELECT expected.n,
                 expected.slot_ms,
                 CASE WHEN snapshot_slots.slot_ms IS NULL THEN 'MISSING' ELSE 'present' END AS result,
                 snapshot_slots.received_count,
                 snapshot_slots.candidate_count,
                 snapshot_slots.persisted_count,
                 window_count.slots_in_window
          FROM expected
          LEFT JOIN snapshot_slots ON snapshot_slots.slot_ms = expected.slot_ms
          CROSS JOIN window_count
          ORDER BY expected.n`,
    args: [startMs, startMs, endMs],
  };
}

export type ReconcileSlot = {
  n: number;
  slot_ms: number;
  result: string;
  received_count: number | null;
  candidate_count: number | null;
  persisted_count: number | null;
};

export function normalizeReconcileRows(
  rawRows: readonly { [key: string]: unknown }[]
): ReconcileSlot[] {
  return rawRows.map((row) => ({
    n: asNumber(row.n, 'n'),
    slot_ms: asNumber(row.slot_ms, 'slot_ms'),
    result: String(row.result),
    received_count:
      row.received_count == null ? null : asNumber(row.received_count, 'received_count'),
    candidate_count:
      row.candidate_count == null ? null : asNumber(row.candidate_count, 'candidate_count'),
    persisted_count:
      row.persisted_count == null ? null : asNumber(row.persisted_count, 'persisted_count'),
  }));
}

export function isCompleteReconcile(
  rows: readonly ReconcileSlot[],
  slotsInWindow: number,
  startMs: number
): boolean {
  return (
    rows.length === EXPECTED_SLOTS &&
    slotsInWindow === EXPECTED_SLOTS &&
    rows.every(
      (row, index) =>
        row.n === index &&
        row.slot_ms === startMs + index * HALF_HOUR_MS &&
        row.result === 'present'
    )
  );
}

export function isCompleteW2Readback(
  rows: readonly ReconcileSlot[],
  slotsInWindow: number,
  startMs: number,
  endMs: number,
  completedAtMs: number
): boolean {
  return (
    completedAtMs < endMs + READBACK_GRACE_MS && isCompleteReconcile(rows, slotsInWindow, startMs)
  );
}

function asNumber(value: unknown, label: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`${label} is not a safe integer.`);
  return number;
}

async function main(): Promise<void> {
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
    throw new Error('Staging readback accepts workflow_dispatch only.');
  }
  if (process.env.GITHUB_REF_NAME !== 'main') {
    throw new Error('Staging readback is restricted to the default main branch.');
  }

  const mode = process.env.P1_W2_READBACK_MODE as ReadbackMode;
  if (mode !== 'preflight' && mode !== 'reconcile') {
    throw new Error('P1_W2_READBACK_MODE must be preflight or reconcile.');
  }

  const url = process.env.TURSO_PRICE_DATABASE_URL ?? '';
  const authToken = process.env.STAGING_TURSO_READONLY_PRICE_AUTH_TOKEN ?? '';
  const tokenEvidence = process.env.STAGING_TURSO_READONLY_TOKEN_EVIDENCE ?? '';
  if (url !== EXPECTED_DATABASE_URL) {
    throw new Error('TURSO_PRICE_DATABASE_URL does not match the approved Staging database.');
  }
  validateReadOnlyTokenGate(authToken, tokenEvidence);

  const activeStart = process.env.P1_W2_ACTIVE_START_AT ?? '';
  const activeEnd = process.env.P1_W2_ACTIVE_END_AT ?? '';
  if (Boolean(activeStart) !== Boolean(activeEnd)) {
    throw new Error('Both W2 window repository variables must be set together.');
  }

  let preflightWindow: { startMs: number; endMs: number } | null = null;
  if (mode === 'preflight') {
    if (activeStart || activeEnd) {
      throw new Error('Run the W1 Staging verification before setting the W2 window variables.');
    }
    preflightWindow = validateW1PreflightWindow(
      process.env.P1_STAGING_W2_START_AT ?? '',
      process.env.P1_STAGING_W2_END_AT ?? ''
    );
  }

  let reconcileWindow: { startMs: number; endMs: number } | null = null;
  if (mode === 'reconcile') {
    const rawStart = process.env.P1_STAGING_W2_START_AT ?? '';
    const rawEnd = process.env.P1_STAGING_W2_END_AT ?? '';
    if (activeStart && (activeStart !== rawStart || activeEnd !== rawEnd)) {
      throw new Error('Readback inputs do not match the configured W2 window.');
    }
    reconcileWindow = validateW2Window(rawStart, rawEnd);
  }

  const client = createClient({ url, authToken });
  try {
    if (mode === 'preflight') {
      const { startMs, endMs } = preflightWindow!;
      const result = await client.execute(buildPreflightQuery(startMs, endMs));
      const rows = normalizeW1PreflightRows(result.rows);
      const slotsInWindow = asNumber(result.rows[0]?.slots_in_window, 'slots_in_window');
      const complete = isCompleteW1Preflight(rows, slotsInWindow, startMs, endMs);
      console.log(
        JSON.stringify({
          mode,
          target: 'Staging Turso',
          start_at: new Date(startMs).toISOString(),
          end_at: new Date(endMs).toISOString(),
          read_at: new Date().toISOString(),
          expected_rows: W1_PREFLIGHT_SLOTS,
          returned_rows: rows.length,
          slots_in_window_capped_at: PREFLIGHT_OVERFLOW_LIMIT,
          slots_in_window: slotsInWindow,
          complete,
          rows,
        })
      );
      if (!complete) {
        throw new Error(
          'The W1 preflight requires exactly four present half-hour keys and no extra rows in the interval.'
        );
      }
      return;
    }

    const { startMs, endMs, hardDeadlineMs } = reconcileWindow!;
    assertBeforeHardDeadline(hardDeadlineMs);
    const result = await client.execute(buildReconcileQuery(startMs, endMs));
    const completedAtMs = Date.now();
    const rows = normalizeReconcileRows(result.rows);
    const slotsInWindow = asNumber(result.rows[0]?.slots_in_window, 'slots_in_window');
    const complete = isCompleteW2Readback(rows, slotsInWindow, startMs, endMs, completedAtMs);

    console.log(
      JSON.stringify({
        mode,
        target: 'Staging Turso',
        start_at: new Date(startMs).toISOString(),
        end_at: new Date(endMs).toISOString(),
        read_at: new Date(completedAtMs).toISOString(),
        hard_deadline_at: new Date(hardDeadlineMs).toISOString(),
        deadline_met: completedAtMs < hardDeadlineMs,
        expected_rows: EXPECTED_SLOTS,
        returned_rows: rows.length,
        slots_in_window: slotsInWindow,
        complete,
        rows,
      })
    );
    if (!complete) {
      throw new Error(
        'The bounded W2 readback was incomplete or finished at or after its hard deadline.'
      );
    }
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(
      'Staging W2 readback failed:',
      error instanceof Error ? error.message : String(error)
    );
    process.exitCode = 1;
  });
}
