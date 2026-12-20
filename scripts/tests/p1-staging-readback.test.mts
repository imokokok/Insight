import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createClient } from '@libsql/client';

import {
  assertBeforeHardDeadline,
  buildPreflightQuery,
  buildReconcileQuery,
  isCompleteW1Preflight,
  isCompleteReconcile,
  isCompleteW2Readback,
  normalizeW1PreflightRows,
  normalizeReconcileRows,
  requiredBoundary,
  validateReadOnlyTokenGate,
  validateW1PreflightWindow,
  validateW2Window,
} from '../maintenance/p1-staging-readback.mts';

const START_AT = '2026-12-09T08:30:00.000Z';
const END_AT = '2026-12-10T08:30:00.000Z';
const START_MS = Date.parse(START_AT);
const HALF_HOUR_MS = 30 * 60 * 1000;
const W1_START_AT = '2026-12-07T16:00:00.000Z';
const W1_END_AT = '2026-12-07T18:00:00.000Z';
const W1_START_MS = Date.parse(W1_START_AT);
const READBACK_WORKFLOW = readFileSync(
  new URL('../../.github/workflows/p1-staging-readback.yml', import.meta.url),
  'utf8'
);

test('requires canonical UTC half-hour boundaries', () => {
  assert.equal(requiredBoundary(START_AT, 'start_at'), START_MS);
  assert.throws(() => requiredBoundary('2026-12-09T08:15:00.000Z', 'start_at'), /:00 or :30/);
  assert.throws(() => requiredBoundary('2026-12-09T08:30:00+08:00', 'start_at'), /:00 or :30/);
  assert.throws(() => requiredBoundary('not-a-date', 'start_at'), /:00 or :30/);
});

test('rechecks the hard deadline immediately before SQL if client setup crossed it', () => {
  const hardDeadlineMs = Date.parse(END_AT) + HALF_HOUR_MS;
  const window = validateW2Window(START_AT, END_AT, hardDeadlineMs - 1);
  assert.equal(window.hardDeadlineMs, hardDeadlineMs);
  assert.doesNotThrow(() => assertBeforeHardDeadline(hardDeadlineMs, hardDeadlineMs - 1));
  assert.throws(
    () => assertBeforeHardDeadline(hardDeadlineMs, hardDeadlineMs),
    /cannot start SQL at or after its hard deadline/
  );
  assert.throws(
    () => assertBeforeHardDeadline(hardDeadlineMs, hardDeadlineMs + 1),
    /cannot start SQL at or after its hard deadline/
  );
});

test('requires a completed 24-hour interval before reconciliation', () => {
  assert.deepEqual(validateW2Window(START_AT, END_AT, Date.parse(END_AT)), {
    startMs: START_MS,
    endMs: Date.parse(END_AT),
    hardDeadlineMs: Date.parse(END_AT) + HALF_HOUR_MS,
  });
  assert.throws(
    () => validateW2Window(START_AT, '2026-12-10T09:00:00.000Z', Date.parse(END_AT)),
    /exactly 24 hours/
  );
  assert.throws(
    () => validateW2Window(START_AT, END_AT, Date.parse(END_AT) - 1),
    /cannot run before the window has ended/
  );
  assert.doesNotThrow(() =>
    validateW2Window(START_AT, END_AT, Date.parse(END_AT) + HALF_HOUR_MS - 1)
  );
  assert.throws(
    () => validateW2Window(START_AT, END_AT, Date.parse(END_AT) + HALF_HOUR_MS),
    /at or after its hard deadline/
  );
});

test('requires a separate Staging database token with read-only provenance evidence', () => {
  assert.throws(
    () => validateReadOnlyTokenGate('', 'verified:insight-staging:read-only'),
    /token is required/
  );
  assert.throws(
    () => validateReadOnlyTokenGate('test-token', ''),
    /verified single-database read-only/
  );
  assert.throws(
    () => validateReadOnlyTokenGate('test-token', 'verified:insight-staging:full-access'),
    /verified single-database read-only/
  );
  assert.doesNotThrow(() =>
    validateReadOnlyTokenGate('test-token', 'verified:insight-staging:read-only')
  );
});

test('workflow passes only the dedicated read-only Staging credential and evidence gate', () => {
  assert.match(READBACK_WORKFLOW, /secrets\.STAGING_TURSO_PRICE_READONLY_AUTH_TOKEN/);
  assert.match(READBACK_WORKFLOW, /vars\.STAGING_TURSO_READONLY_TOKEN_EVIDENCE/);
  assert.doesNotMatch(READBACK_WORKFLOW, /secrets\.STAGING_TURSO_PRICE_AUTH_TOKEN/);
  assert.match(READBACK_WORKFLOW, /^permissions:\n  contents: read$/m);
});

test('W1 preflight requires exactly a two-hour four-slot UTC interval', () => {
  assert.deepEqual(validateW1PreflightWindow(W1_START_AT, W1_END_AT), {
    startMs: W1_START_MS,
    endMs: Date.parse(W1_END_AT),
  });
  assert.throws(
    () => validateW1PreflightWindow(W1_START_AT, '2026-12-07T18:30:00.000Z'),
    /exactly two hours \(four half-hour slots\)/
  );
  assert.throws(
    () => validateW1PreflightWindow(W1_START_AT, '2026-12-07T18:15:00.000Z'),
    /:00 or :30 boundary/
  );
});

test('W1 preflight rejects any other two-hour window even when all four keys are present', () => {
  const otherStartAt = '2026-12-07T17:00:00.000Z';
  const otherEndAt = '2026-12-07T19:00:00.000Z';
  const otherStartMs = Date.parse(otherStartAt);
  const otherEndMs = Date.parse(otherEndAt);
  const otherRows = normalizeW1PreflightRows(
    Array.from({ length: 4 }, (_, n) => ({
      n,
      slot_ms: otherStartMs + n * HALF_HOUR_MS,
      result: 'present',
    }))
  );

  assert.throws(
    () => validateW1PreflightWindow(otherStartAt, otherEndAt),
    /fixed historical UTC window/
  );
  assert.equal(isCompleteW1Preflight(otherRows, 4, otherStartMs, otherEndMs), false);
});

test('W1 preflight query probes only four indexed slot keys without payloads', () => {
  const statement = buildPreflightQuery(W1_START_MS, Date.parse(W1_END_AT));
  assert.deepEqual(statement.args, [W1_START_MS, W1_START_MS, Date.parse(W1_END_AT)]);
  assert.match(statement.sql, /^\s*WITH RECURSIVE expected/i);
  assert.match(statement.sql, /n < 3/);
  assert.match(statement.sql, /WHERE slot_ms >= \? AND slot_ms < \?/);
  assert.match(statement.sql, /LIMIT 5/);
  assert.match(
    statement.sql,
    /LEFT JOIN snapshot_slots ON snapshot_slots\.slot_ms = expected\.slot_ms/
  );
  assert.doesNotMatch(
    statement.sql,
    /\b(payload|canonical_payload|INSERT|UPDATE|DELETE|REPLACE)\b/i
  );
});

test('W1 preflight requires the four exact present keys and no extra interval rows', () => {
  const rawRows = Array.from({ length: 4 }, (_, n) => ({
    n,
    slot_ms: W1_START_MS + n * HALF_HOUR_MS,
    result: 'present',
    slots_in_window: 4,
  }));
  const rows = normalizeW1PreflightRows(rawRows);
  assert.equal(rows.length, 4);
  assert.equal(isCompleteW1Preflight(rows, 4, W1_START_MS, Date.parse(W1_END_AT)), true);
  assert.equal(isCompleteW1Preflight(rows, 5, W1_START_MS, Date.parse(W1_END_AT)), false);
  assert.equal(
    isCompleteW1Preflight(rows, 4, W1_START_MS, Date.parse(W1_END_AT) + HALF_HOUR_MS),
    false
  );

  const withGap = [...rawRows];
  withGap[2] = { ...withGap[2], result: 'MISSING' };
  assert.equal(
    isCompleteW1Preflight(normalizeW1PreflightRows(withGap), 4, W1_START_MS, Date.parse(W1_END_AT)),
    false
  );

  const withWrongKey = [...rawRows];
  withWrongKey[2] = { ...withWrongKey[2], slot_ms: withWrongKey[2].slot_ms + 1 };
  assert.equal(
    isCompleteW1Preflight(
      normalizeW1PreflightRows(withWrongKey),
      4,
      W1_START_MS,
      Date.parse(W1_END_AT)
    ),
    false
  );
});

test('W1 preflight SQL returns only four expected keys and uses the slot primary key', async () => {
  const client = createClient({ url: 'file::memory:' });
  try {
    await client.execute(
      'CREATE TABLE snapshot_slots (slot_ms INTEGER PRIMARY KEY, canonical_payload TEXT NOT NULL)'
    );
    for (let n = 0; n < 4; n += 1) {
      await client.execute({
        sql: 'INSERT INTO snapshot_slots (slot_ms, canonical_payload) VALUES (?, ?)',
        args: [W1_START_MS + n * HALF_HOUR_MS, 'local-test-payload'],
      });
    }

    const statement = buildPreflightQuery(W1_START_MS, Date.parse(W1_END_AT));
    const result = await client.execute(statement);
    assert.equal(result.rows.length, 4);
    assert.deepEqual(
      result.rows.map((row) => [Number(row.n), Number(row.slot_ms), String(row.result)]),
      Array.from({ length: 4 }, (_, n) => [n, W1_START_MS + n * HALF_HOUR_MS, 'present'])
    );
    assert.deepEqual(Object.keys(result.rows[0] ?? {}).sort(), [
      'n',
      'result',
      'slot_ms',
      'slots_in_window',
    ]);
    assert.equal(Number(result.rows[0]?.slots_in_window), 4);

    const plan = await client.execute({
      sql: `EXPLAIN QUERY PLAN ${statement.sql}`,
      args: statement.args,
    });
    const details = plan.rows.map((row) => String(row.detail)).join('\n');
    assert.match(details, /SEARCH snapshot_slots USING INTEGER PRIMARY KEY/);
  } finally {
    await client.close();
  }
});

test('reconcile query generates exactly 48 keys and bounds the database range', () => {
  const statement = buildReconcileQuery(START_MS, Date.parse(END_AT));
  assert.deepEqual(statement.args, [START_MS, START_MS, Date.parse(END_AT)]);
  assert.match(statement.sql, /slot_ms \+ 1800000, n \+ 1 FROM expected WHERE n < 47/);
  assert.match(statement.sql, /slot_ms >= \? AND slot_ms < \?/);
  assert.match(
    statement.sql,
    /LEFT JOIN snapshot_slots ON snapshot_slots\.slot_ms = expected\.slot_ms/
  );
  assert.doesNotMatch(statement.sql, /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i);
});

test('accepts exactly 48 present half-hour rows and rejects any gap or count mismatch', () => {
  const rawRows = Array.from({ length: 48 }, (_, n) => ({
    n,
    slot_ms: START_MS + n * HALF_HOUR_MS,
    result: 'present',
    received_count: 144,
    candidate_count: 144,
    persisted_count: 100,
  }));
  const rows = normalizeReconcileRows(rawRows);
  assert.equal(isCompleteReconcile(rows, 48, START_MS), true);
  assert.equal(isCompleteReconcile(rows, 47, START_MS), false);
  assert.equal(
    isCompleteW2Readback(
      rows,
      48,
      START_MS,
      Date.parse(END_AT),
      Date.parse(END_AT) + HALF_HOUR_MS - 1
    ),
    true
  );
  assert.equal(
    isCompleteW2Readback(rows, 48, START_MS, Date.parse(END_AT), Date.parse(END_AT) + HALF_HOUR_MS),
    false
  );

  const withGap = [...rawRows];
  withGap[17] = { ...withGap[17], result: 'MISSING' };
  assert.equal(isCompleteReconcile(normalizeReconcileRows(withGap), 48, START_MS), false);

  const withWrongSlot = [...rawRows];
  withWrongSlot[17] = { ...withWrongSlot[17], slot_ms: withWrongSlot[17].slot_ms + 1 };
  assert.equal(isCompleteReconcile(normalizeReconcileRows(withWrongSlot), 48, START_MS), false);
});
