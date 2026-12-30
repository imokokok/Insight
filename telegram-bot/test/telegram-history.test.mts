import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  assessmentHistoryFallback,
  assessmentHistoryItemPage,
  assessmentHistoryNavigationMarkup,
  assessmentHistoryPage,
} from '../src/assessment-history-presentation.ts';
import {
  buildTelegramAssessmentReminderNotification,
  cancelTelegramAssessmentReminderInSql,
  claimDueTelegramAssessmentRemindersFromSql,
  createTelegramAssessmentReminderInSql,
  deleteExpiredTelegramAssessmentHistoryFromSql,
  deleteExpiredTelegramAssessmentRemindersFromSql,
  finishTelegramAssessmentReminderAttemptInSql,
  getTelegramAssessmentHistoryFromSql,
  listTelegramAssessmentHistoryFromSql,
  listTelegramAssessmentRemindersFromSql,
  nextTelegramAssessmentReminderAlarmAtFromSql,
  recordTelegramAssessmentHistoryInSql,
  recordTelegramStartAttributionInSql,
  TELEGRAM_ASSESSMENT_HISTORY_CLEANUP_BATCH_SIZE,
  TELEGRAM_ASSESSMENT_HISTORY_MAX_PER_USER,
  TELEGRAM_ASSESSMENT_HISTORY_PAGE_SIZE,
  TELEGRAM_ASSESSMENT_HISTORY_RETENTION_SECONDS,
  type TelegramAssessmentHistorySql,
  type TelegramAssessmentHistoryScenario,
  type TelegramAssessmentHistoryVerdict,
  TELEGRAM_ASSESSMENT_REMINDER_MAX_RETAINED_PER_USER,
} from '../src/telegram-assessment-history.ts';

const NOW = 1_800_000_000;
const SCENARIO_VALIDITY = 30 * 86_400;

function createDatabase(): { db: DatabaseSync; sql: TelegramAssessmentHistorySql } {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE updates (update_id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, completed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE user_preferences (telegram_user_id TEXT PRIMARY KEY, locale TEXT NOT NULL);
    CREATE TABLE action_handoffs (request_id TEXT PRIMARY KEY, telegram_user_id TEXT NOT NULL, status TEXT NOT NULL);
    CREATE INDEX action_handoffs_user_status ON action_handoffs(telegram_user_id, status);
    CREATE TABLE scenario_assessments (
      record_id INTEGER PRIMARY KEY,
      telegram_user_id TEXT NOT NULL,
      scenario TEXT NOT NULL,
      request_json TEXT NOT NULL,
      decision_json TEXT NOT NULL,
      valid_until INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      retention_expires_at INTEGER NOT NULL
    );
    CREATE INDEX scenario_assessments_user_time ON scenario_assessments(telegram_user_id, created_at);
    CREATE INDEX scenario_assessments_retention ON scenario_assessments(retention_expires_at);
    CREATE TABLE telegram_start_attribution (
      update_id INTEGER PRIMARY KEY,
      telegram_user_id TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL CHECK (source IN ('share_base_lending', 'share_hyperliquid_perps', 'share_dex_swap', 'direct')),
      created_at INTEGER NOT NULL
    );
    CREATE TABLE telegram_assessment_reminders (
      reminder_id TEXT PRIMARY KEY,
      telegram_user_id TEXT NOT NULL,
      scenario TEXT NOT NULL,
      locale TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      retention_expires_at INTEGER NOT NULL
    );
    CREATE INDEX telegram_assessment_reminders_user_active ON telegram_assessment_reminders(telegram_user_id, status, due_at, reminder_id);
    CREATE INDEX telegram_assessment_reminders_user_retention ON telegram_assessment_reminders(telegram_user_id, retention_expires_at);
    CREATE INDEX telegram_assessment_reminders_delivery ON telegram_assessment_reminders(status, next_attempt_at, due_at, reminder_id);
    CREATE INDEX telegram_assessment_reminders_retention ON telegram_assessment_reminders(retention_expires_at);
  `);
  const sql: TelegramAssessmentHistorySql = {
    exec<Row extends Record<string, string | number | ArrayBuffer | null>>(
      query: string,
      ...bindings: unknown[]
    ) {
      const statement = db.prepare(query);
      if (/^\s*(?:SELECT|EXPLAIN)\b/i.test(query)) {
        const rows = statement.all(...(bindings as never[]));
        return { toArray: () => rows as Row[] };
      }
      statement.run(...(bindings as never[]));
      return { toArray: () => [] as Row[] };
    },
  };
  return { db, sql };
}

function scenarioReceiptRef(
  scenario: Exclude<TelegramAssessmentHistoryScenario, 'dex_swap'>,
  verdict: Exclude<TelegramAssessmentHistoryVerdict, 'UNKNOWN'>,
  issuedAt: number
): string {
  const verdictNumber = { ALLOW: 0, CAUTION: 1, BLOCK: 2 }[verdict];
  const receipt = {
    schema: 'insight.telegram-scenario-share.v1',
    attestation: {
      type: 'TelegramScenarioAssessment',
      schemaVersion: 2,
      uid: `0x${'11'.repeat(32)}`,
      attester: `0x${'22'.repeat(20)}`,
      signature: `0x${'33'.repeat(65)}`,
      data: {
        assessmentHash: `0x${'44'.repeat(32)}`,
        scenario,
        verdict: verdictNumber,
        issuedAt,
        validUntil: issuedAt + SCENARIO_VALIDITY,
        schemaVersion: 2,
      },
    },
  };
  const encoded = Buffer.from(JSON.stringify(receipt)).toString('base64url');
  return `https://www.oracleinsight.xyz/verify?telegramReceipt=${encoded}&lang=en`;
}

function historyInput(overrides: Partial<Record<string, unknown>> = {}) {
  const createdAt = Number(overrides.createdAt ?? NOW - 1);
  const scenario = (overrides.scenario ?? 'base_lending') as Exclude<
    TelegramAssessmentHistoryScenario,
    'dex_swap'
  >;
  const verdict = (overrides.verdict ?? 'ALLOW') as Exclude<
    TelegramAssessmentHistoryVerdict,
    'UNKNOWN'
  >;
  return {
    recordId: overrides.recordId ?? 7,
    telegramUserId: overrides.telegramUserId ?? 12345,
    scenario,
    verdict,
    receiptRef: overrides.receiptRef ?? scenarioReceiptRef(scenario, verdict, createdAt),
    createdAt,
    validUntil: overrides.validUntil ?? createdAt + SCENARIO_VALIDITY,
    now: overrides.now ?? NOW,
  };
}

test('records only allowlisted summary and receipt reference, rejecting raw request fields', () => {
  const { db, sql } = createDatabase();
  const input = historyInput();
  recordTelegramAssessmentHistoryInSql(sql, input);
  const stored = db
    .prepare('SELECT request_json, decision_json FROM scenario_assessments WHERE record_id = ?')
    .get(7) as { request_json: string; decision_json: string };
  assert.deepEqual(JSON.parse(stored.request_json), {
    schema: 'insight.telegram-assessment-history.v1',
    scenario: 'base_lending',
  });
  assert.deepEqual(JSON.parse(stored.decision_json), {
    schema: 'insight.telegram-assessment-history.v1',
    verdict: 'ALLOW',
    receiptRef: input.receiptRef,
  });
  assert.doesNotMatch(
    `${stored.request_json}${stored.decision_json}`,
    /accountAddress|privateKey|fullRequest/i
  );

  assert.throws(
    () =>
      recordTelegramAssessmentHistoryInSql(sql, {
        ...historyInput({ recordId: 8 }),
        request: { accountAddress: '0x1234567890123456789012345678901234567890' },
      }),
    TypeError
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM scenario_assessments').get()?.count, 1);
  db.close();
});

test('rejects malformed IDs, enums, timestamps, cursor fields, and untrusted verification URLs', () => {
  const { db, sql } = createDatabase();
  const invalidInputs = [
    historyInput({ recordId: -1 }),
    historyInput({ telegramUserId: 0 }),
    historyInput({ scenario: 'unsupported' }),
    historyInput({ verdict: 'APPROVE' }),
    historyInput({ createdAt: NOW + 1 }),
    historyInput({ createdAt: Number.NaN }),
    historyInput({ validUntil: NOW - 2 }),
    historyInput({ receiptRef: 'https://evil.example/verify?telegramReceipt=abc' }),
    historyInput({
      receiptRef:
        'https://www.oracleinsight.xyz/verify?telegramReceipt=abc&next=https://evil.example',
    }),
  ];
  for (const input of invalidInputs)
    assert.throws(() => recordTelegramAssessmentHistoryInSql(sql, input), TypeError);
  assert.throws(
    () =>
      listTelegramAssessmentHistoryFromSql(sql, {
        telegramUserId: 12345,
        now: NOW,
        before: { createdAt: NOW, recordId: 1, extra: true } as never,
      }),
    TypeError
  );
  assert.throws(
    () => listTelegramAssessmentHistoryFromSql(sql, { telegramUserId: 12345, now: NOW, limit: 0 }),
    TypeError
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM scenario_assessments').get()?.count, 0);
  db.close();
});

test('bounds pages to 20, uses stable keyset pagination, enforces a per-user cap, and scopes ID reads', () => {
  const { db, sql } = createDatabase();
  for (let index = 0; index < TELEGRAM_ASSESSMENT_HISTORY_MAX_PER_USER + 5; index += 1) {
    const createdAt = NOW - index;
    recordTelegramAssessmentHistoryInSql(
      sql,
      historyInput({ recordId: 1_000 + index, telegramUserId: 12345, createdAt })
    );
  }
  recordTelegramAssessmentHistoryInSql(
    sql,
    historyInput({ recordId: 2_000, telegramUserId: 99999, createdAt: NOW - 1 })
  );
  assert.equal(
    db
      .prepare('SELECT COUNT(*) AS count FROM scenario_assessments WHERE telegram_user_id = ?')
      .get('12345')?.count,
    TELEGRAM_ASSESSMENT_HISTORY_MAX_PER_USER
  );

  const first = listTelegramAssessmentHistoryFromSql(sql, {
    telegramUserId: 12345,
    now: NOW,
    limit: 10_000,
  });
  assert.equal(first.items.length, TELEGRAM_ASSESSMENT_HISTORY_PAGE_SIZE);
  assert.equal(first.items[0]?.recordId, 1_000);
  assert.ok(first.nextCursor);
  const second = listTelegramAssessmentHistoryFromSql(sql, {
    telegramUserId: 12345,
    now: NOW,
    before: first.nextCursor,
  });
  assert.equal(second.items.length, TELEGRAM_ASSESSMENT_HISTORY_PAGE_SIZE);
  assert.equal(second.items[0]?.recordId, 1_020);
  assert.equal(
    second.items.some((item) => item.telegramUserId === 99999),
    false
  );
  assert.equal(
    getTelegramAssessmentHistoryFromSql(sql, { telegramUserId: 99999, recordId: 1_000, now: NOW }),
    null
  );
  assert.equal(
    getTelegramAssessmentHistoryFromSql(sql, { telegramUserId: 12345, recordId: 1_000, now: NOW })
      ?.recordId,
    1_000
  );
  db.close();
});

test('excludes and alarm-purges records at the 30-day retention boundary', () => {
  const { db, sql } = createDatabase();
  const expiredAt = NOW;
  db.prepare(
    `INSERT INTO scenario_assessments
      (record_id, telegram_user_id, scenario, request_json, decision_json, valid_until, created_at, retention_expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    70,
    '12345',
    'base_lending',
    JSON.stringify({ schema: 'legacy', accountAddress: 'must-not-return' }),
    JSON.stringify({ schema: 'legacy', report: 'must-not-return' }),
    expiredAt,
    expiredAt - TELEGRAM_ASSESSMENT_HISTORY_RETENTION_SECONDS,
    expiredAt
  );
  assert.equal(
    listTelegramAssessmentHistoryFromSql(sql, { telegramUserId: 12345, now: NOW }).items.length,
    0
  );
  assert.equal(
    getTelegramAssessmentHistoryFromSql(sql, { telegramUserId: 12345, recordId: 70, now: NOW }),
    null
  );
  deleteExpiredTelegramAssessmentHistoryFromSql(sql, NOW);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM scenario_assessments').get()?.count, 0);
  db.close();
});

test('bounds each assessment-history retention cleanup batch', () => {
  const { db, sql } = createDatabase();
  const insert = db.prepare(
    `INSERT INTO scenario_assessments
      (record_id, telegram_user_id, scenario, request_json, decision_json, valid_until, created_at, retention_expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (let index = 0; index < TELEGRAM_ASSESSMENT_HISTORY_CLEANUP_BATCH_SIZE + 1; index += 1)
    insert.run(index + 1, '12345', 'base_lending', '{}', '{}', NOW, NOW - 1, NOW - 1);
  deleteExpiredTelegramAssessmentHistoryFromSql(sql, NOW);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM scenario_assessments').get()?.count, 1);
  deleteExpiredTelegramAssessmentHistoryFromSql(sql, NOW);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM scenario_assessments').get()?.count, 0);
  db.close();
});

test('keeps legacy private-chat users out of referral attribution and records one source for new users', () => {
  const legacyDb = createDatabase();
  legacyDb.db
    .prepare('INSERT INTO updates(update_id, created_at, completed) VALUES (?, ?, 1)')
    .run(40, NOW - 5);
  const legacy = recordTelegramStartAttributionInSql(legacyDb.sql, {
    updateId: 50,
    telegramUserId: 12345,
    source: 'share_base_lending',
    now: NOW,
    isPrivateChat: true,
  });
  assert.deepEqual(legacy, { isFirstStart: false, source: 'direct' });
  legacyDb.db.close();

  const { db, sql } = createDatabase();
  const first = recordTelegramStartAttributionInSql(sql, {
    updateId: 60,
    telegramUserId: 23456,
    source: 'share_dex_swap',
    now: NOW,
    isPrivateChat: true,
  });
  assert.deepEqual(first, { isFirstStart: true, source: 'share_dex_swap' });
  const repeated = recordTelegramStartAttributionInSql(sql, {
    updateId: 61,
    telegramUserId: 23456,
    source: 'share_dex_swap',
    now: NOW + 1,
    isPrivateChat: true,
  });
  assert.deepEqual(repeated, { isFirstStart: false, source: 'share_dex_swap' });
  assert.deepEqual(Object.keys(repeated).sort(), ['isFirstStart', 'source']);
  db.close();
});

test('does not attribute or persist non-private starts, even with an allowlisted share source', () => {
  const { db, sql } = createDatabase();
  db.prepare('INSERT INTO updates(update_id, created_at, completed) VALUES (?, ?, 1)').run(
    40,
    NOW - 5
  );
  const result = recordTelegramStartAttributionInSql(sql, {
    updateId: 50,
    telegramUserId: 34567,
    source: 'share_dex_swap',
    now: NOW,
    isPrivateChat: false,
  });
  assert.deepEqual(result, { isFirstStart: false, source: 'direct' });
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM telegram_start_attribution').get()?.count,
    0
  );

  db.prepare('INSERT INTO user_preferences(telegram_user_id, locale) VALUES (?, ?)').run(
    '45678',
    'zh'
  );
  const existingUser = recordTelegramStartAttributionInSql(sql, {
    updateId: 60,
    telegramUserId: 45678,
    source: 'share_hyperliquid_perps',
    now: NOW,
    isPrivateChat: false,
  });
  assert.deepEqual(existingUser, { isFirstStart: false, source: 'direct' });

  const stored = db
    .prepare('SELECT telegram_user_id, source FROM telegram_start_attribution ORDER BY update_id')
    .all()
    .map((row) => ({
      telegram_user_id: String((row as { telegram_user_id: string }).telegram_user_id),
      source: String((row as { source: string }).source),
    }));
  assert.deepEqual(stored, []);
  db.close();
});

test('history and start-activity queries use indexed bounded access paths', () => {
  const { db } = createDatabase();
  const historyPlan = db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT record_id, created_at FROM scenario_assessments
        WHERE telegram_user_id = ? AND retention_expires_at > ?
        ORDER BY created_at DESC, record_id DESC LIMIT ?`
    )
    .all('12345', NOW, TELEGRAM_ASSESSMENT_HISTORY_PAGE_SIZE + 1)
    .map((row) => String((row as { detail: string }).detail));
  assert.ok(historyPlan.some((line) => /USING INDEX scenario_assessments_user_time/.test(line)));
  const activityPlan = db
    .prepare(
      'EXPLAIN QUERY PLAN SELECT update_id FROM updates WHERE update_id < ? ORDER BY update_id DESC LIMIT 1'
    )
    .all(12345)
    .map((row) => String((row as { detail: string }).detail));
  assert.ok(activityPlan.some((line) => line.includes('INTEGER PRIMARY KEY')));
  db.close();
});

test('creates one-day or seven-day reminders with per-user cap, private reads, and cancellation', () => {
  const { db, sql } = createDatabase();
  for (let index = 0; index < 5; index += 1) {
    assert.deepEqual(
      createTelegramAssessmentReminderInSql(sql, {
        reminderId: `reminder-${index}`,
        telegramUserId: 12345,
        scenario: 'base_lending',
        locale: 'zh',
        dueAt: NOW + 86_400,
        now: NOW,
      }),
      { created: true }
    );
  }
  assert.deepEqual(
    createTelegramAssessmentReminderInSql(sql, {
      reminderId: 'reminder-extra',
      telegramUserId: 12345,
      scenario: 'dex_swap',
      locale: 'en',
      dueAt: NOW + 7 * 86_400,
      now: NOW,
    }),
    { created: false }
  );
  assert.deepEqual(
    createTelegramAssessmentReminderInSql(sql, {
      reminderId: 'reminder-other',
      telegramUserId: 54321,
      scenario: 'hyperliquid_perps',
      locale: 'en',
      dueAt: NOW + 7 * 86_400,
      now: NOW,
    }),
    { created: true }
  );
  assert.throws(
    () =>
      createTelegramAssessmentReminderInSql(sql, {
        reminderId: 'reminder-invalid',
        telegramUserId: 12345,
        scenario: 'base_lending',
        locale: 'zh',
        dueAt: NOW + 2 * 86_400,
        now: NOW,
      }),
    TypeError
  );
  assert.deepEqual(
    listTelegramAssessmentRemindersFromSql(sql, { telegramUserId: 12345, now: NOW }),
    {
      items: Array.from({ length: 5 }, (_, index) => ({
        reminderId: `reminder-${index}`,
        scenario: 'base_lending',
        locale: 'zh',
        dueAt: NOW + 86_400,
        attempts: 0,
      })),
    }
  );
  assert.equal(
    'telegramUserId' in
      listTelegramAssessmentRemindersFromSql(sql, { telegramUserId: 12345, now: NOW }).items[0]!,
    false
  );
  assert.deepEqual(
    cancelTelegramAssessmentReminderInSql(sql, {
      reminderId: 'reminder-0',
      telegramUserId: 54321,
      now: NOW,
    }),
    { cancelled: false }
  );
  assert.deepEqual(
    cancelTelegramAssessmentReminderInSql(sql, {
      reminderId: 'reminder-0',
      telegramUserId: 12345,
      now: NOW,
    }),
    { cancelled: true }
  );
  assert.deepEqual(
    cancelTelegramAssessmentReminderInSql(sql, {
      reminderId: 'reminder-0',
      telegramUserId: 12345,
      now: NOW,
    }),
    { cancelled: false }
  );
  assert.equal(
    listTelegramAssessmentRemindersFromSql(sql, { telegramUserId: 12345, now: NOW }).items.length,
    4
  );
  db.close();
});

test('caps all retained reminder rows per user, including cancelled reminders', () => {
  const { db, sql } = createDatabase();
  for (let index = 0; index < TELEGRAM_ASSESSMENT_REMINDER_MAX_RETAINED_PER_USER; index += 1) {
    const reminderId = `retained-${String(index).padStart(3, '0')}`;
    assert.equal(
      createTelegramAssessmentReminderInSql(sql, {
        reminderId,
        telegramUserId: 12345,
        scenario: 'base_lending',
        locale: 'en',
        dueAt: NOW + 86_400,
        now: NOW,
      }).created,
      true
    );
    assert.deepEqual(
      cancelTelegramAssessmentReminderInSql(sql, {
        reminderId,
        telegramUserId: 12345,
        now: NOW,
      }),
      { cancelled: true }
    );
  }
  assert.deepEqual(
    createTelegramAssessmentReminderInSql(sql, {
      reminderId: 'retained-overflow',
      telegramUserId: 12345,
      scenario: 'base_lending',
      locale: 'en',
      dueAt: NOW + 86_400,
      now: NOW,
    }),
    { created: false }
  );
  assert.equal(
    db
      .prepare(
        'SELECT COUNT(*) AS count FROM telegram_assessment_reminders WHERE telegram_user_id = ?'
      )
      .get('12345')?.count,
    TELEGRAM_ASSESSMENT_REMINDER_MAX_RETAINED_PER_USER
  );
  db.close();
});

test('delivers reminders in batches of five with at most three attempts and a one-time reassessment message', () => {
  const { db, sql } = createDatabase();
  for (let index = 0; index < 6; index += 1) {
    const userId = 12345 + index;
    assert.equal(
      createTelegramAssessmentReminderInSql(sql, {
        reminderId: `delivery-${index}`,
        telegramUserId: userId,
        scenario: index === 5 ? 'dex_swap' : 'hyperliquid_perps',
        locale: 'en',
        dueAt: NOW + 86_400,
        now: NOW,
      }).created,
      true
    );
  }
  const dueAt = NOW + 86_400;
  assert.equal(nextTelegramAssessmentReminderAlarmAtFromSql(sql, NOW), dueAt);
  const firstBatch = claimDueTelegramAssessmentRemindersFromSql(sql, dueAt);
  assert.equal(firstBatch.length, 5);
  assert.ok(firstBatch.every((item) => item.attempts === 1));
  const notification = buildTelegramAssessmentReminderNotification(firstBatch[0]!);
  assert.match(notification.text, /will not run an assessment or incur charges/);
  assert.deepEqual(notification.reply_markup.inline_keyboard[0], [
    { text: 'Reassess', callback_data: 'scene:hyperliquid_perps' },
    { text: 'Manage reminders', callback_data: 'account:reminders' },
  ]);
  assert.deepEqual(
    buildTelegramAssessmentReminderNotification({
      reminderId: 'dex-swap-1',
      scenario: 'dex_swap',
      locale: 'zh',
    }).reply_markup.inline_keyboard[0]?.[0],
    { text: '重新评估', callback_data: 'scene:dex_swap' }
  );
  assert.deepEqual(
    buildTelegramAssessmentReminderNotification({
      reminderId: 'dex-swap-1',
      scenario: 'dex_swap',
      locale: 'zh',
    }).reply_markup.inline_keyboard[0]?.[1],
    { text: '管理提醒', callback_data: 'account:reminders' }
  );
  const secondBatch = claimDueTelegramAssessmentRemindersFromSql(sql, dueAt + 1);
  assert.equal(secondBatch.length, 1);
  assert.equal(secondBatch[0]?.scenario, 'dex_swap');
  assert.equal(secondBatch[0]?.telegramUserId, 12350);
  finishTelegramAssessmentReminderAttemptInSql(sql, {
    reminderId: secondBatch[0]!.reminderId,
    attempts: secondBatch[0]!.attempts,
    now: dueAt + 1,
    sent: true,
  });
  assert.equal(
    listTelegramAssessmentRemindersFromSql(sql, { telegramUserId: 12350, now: dueAt + 1 }).items
      .length,
    0
  );
  db.close();
});

test('stops reminder delivery after three bounded failures', () => {
  const { db, sql } = createDatabase();
  createTelegramAssessmentReminderInSql(sql, {
    reminderId: 'retry-0001',
    telegramUserId: 12345,
    scenario: 'hyperliquid_perps',
    locale: 'en',
    dueAt: NOW + 86_400,
    now: NOW,
  });
  const first = claimDueTelegramAssessmentRemindersFromSql(sql, NOW + 86_400)[0]!;
  assert.equal(first.attempts, 1);
  finishTelegramAssessmentReminderAttemptInSql(sql, {
    reminderId: first.reminderId,
    attempts: first.attempts,
    now: NOW + 86_400,
    sent: false,
  });
  const second = claimDueTelegramAssessmentRemindersFromSql(sql, NOW + 86_400 + 60)[0]!;
  assert.equal(second.attempts, 2);
  finishTelegramAssessmentReminderAttemptInSql(sql, {
    reminderId: second.reminderId,
    attempts: second.attempts,
    now: NOW + 86_400 + 60,
    sent: false,
  });
  const third = claimDueTelegramAssessmentRemindersFromSql(sql, NOW + 86_400 + 360)[0]!;
  assert.equal(third.attempts, 3);
  finishTelegramAssessmentReminderAttemptInSql(sql, {
    reminderId: third.reminderId,
    attempts: third.attempts,
    now: NOW + 86_400 + 360,
    sent: false,
  });
  assert.equal(
    db
      .prepare('SELECT status, attempts FROM telegram_assessment_reminders WHERE reminder_id = ?')
      .get('retry-0001')?.status,
    'FAILED'
  );
  assert.equal(
    db
      .prepare('SELECT attempts FROM telegram_assessment_reminders WHERE reminder_id = ?')
      .get('retry-0001')?.attempts,
    3
  );
  db.close();
});

test('history list uses short callback buttons so pagination survives Telegram limits', () => {
  const items = Array.from({ length: 20 }, (_, index) => ({
    recordId: index + 1,
    scenario: 'base_lending',
    verdict: 'CAUTION',
    summary: 'summary',
    receiptRef: scenarioReceiptRef('base_lending', 'CAUTION', NOW - index),
    createdAt: NOW - index,
    validUntil: NOW + SCENARIO_VALIDITY,
  }));
  const page = assessmentHistoryPage(
    { items, nextCursor: { createdAt: NOW - 20, recordId: 21 } },
    'en',
    true
  );
  const rows = (page.replyMarkup.inline_keyboard as Array<Array<Record<string, string>>>) ?? [];
  assert.equal(rows[0]?.[0]?.callback_data, `history:next:${NOW - 20}:21`);
  assert.ok(rows.some((row) => row.some((button) => button.callback_data === 'history:item:1')));
  assert.equal(
    rows.some((row) => row.some((button) => Boolean(button.url))),
    false
  );
  assert.ok(JSON.stringify(page.replyMarkup).length < 2_000);
  assert.ok(page.text.includes('Older assessments'));
});

test('history item page keeps receipt link and fallback preserves navigation', () => {
  const item = {
    recordId: 7,
    scenario: 'base_lending',
    verdict: 'CAUTION',
    summary: 'summary',
    receiptRef: scenarioReceiptRef('base_lending', 'CAUTION', NOW),
    createdAt: NOW,
    validUntil: NOW + SCENARIO_VALIDITY,
  };
  const page = assessmentHistoryItemPage(item, 'en');
  const rows = (page.replyMarkup.inline_keyboard as Array<Array<Record<string, string>>>) ?? [];
  assert.ok(rows.some((row) => row.some((button) => button.url?.includes('telegramReceipt='))));
  assert.equal(rows.at(-1)?.[0]?.callback_data, 'account:history');

  const fallback = assessmentHistoryFallback(page);
  const navigation = assessmentHistoryNavigationMarkup(page.replyMarkup);
  const navRows = (navigation?.inline_keyboard as Array<Array<Record<string, string>>>) ?? [];
  assert.equal(navRows[0]?.[0]?.callback_data, 'account:history');
  assert.ok(fallback.text.includes('telegramReceipt='));
  assert.equal(
    assessmentHistoryItemPage(null, 'zh').replyMarkup.inline_keyboard !== undefined,
    true
  );
});

test('expires reminder rows after 30 days and bounds reminder scheduling scans with indexes', () => {
  const { db, sql } = createDatabase();
  for (let index = 0; index < 6; index += 1)
    createTelegramAssessmentReminderInSql(sql, {
      reminderId: `expires-${index}`,
      telegramUserId: 12345 + index,
      scenario: 'dex_swap',
      locale: 'zh',
      dueAt: NOW + 86_400,
      now: NOW,
    });
  deleteExpiredTelegramAssessmentRemindersFromSql(sql, NOW + 30 * 86_400);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM telegram_assessment_reminders').get()?.count,
    1
  );
  deleteExpiredTelegramAssessmentRemindersFromSql(sql, NOW + 30 * 86_400);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM telegram_assessment_reminders').get()?.count,
    0
  );
  const deliveryPlan = db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT reminder_id FROM telegram_assessment_reminders INDEXED BY telegram_assessment_reminders_delivery
        WHERE status IN ('PENDING', 'DELIVERING') AND next_attempt_at <= ? AND due_at <= ?
          AND retention_expires_at > ? AND attempts < ?
        ORDER BY next_attempt_at, due_at, reminder_id LIMIT ?`
    )
    .all(NOW, NOW, NOW, 3, 5)
    .map((row) => String((row as { detail: string }).detail));
  assert.ok(
    deliveryPlan.some((line) => line.includes('USING INDEX telegram_assessment_reminders_delivery'))
  );
  const expiryPlan = db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT reminder_id FROM telegram_assessment_reminders INDEXED BY telegram_assessment_reminders_retention
        WHERE retention_expires_at <= ? ORDER BY retention_expires_at, reminder_id LIMIT ?`
    )
    .all(NOW, 5)
    .map((row) => String((row as { detail: string }).detail));
  assert.ok(
    expiryPlan.some((line) => line.includes('USING INDEX telegram_assessment_reminders_retention'))
  );
  db.close();
});
