import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { assessmentHistoryUserId } from '../src/assessment-history-actor.ts';
import {
  initializeTelegramAssessmentHistoryTables,
  listTelegramAssessmentHistoryFromSql,
  recordTelegramAssessmentHistoryInSql,
  TELEGRAM_ASSESSMENT_HISTORY_RETENTION_SECONDS,
  type TelegramAssessmentHistorySql,
} from '../src/telegram-assessment-history.ts';

test('history belongs to the person who clicked the bot message', () => {
  const message = { chat: { id: 123 }, from: { id: 456 } };
  assert.equal(assessmentHistoryUserId(message, { from: { id: 123 } }), 123);
  assert.equal(assessmentHistoryUserId(message, { from: { id: 789 } }), undefined);
});

test('history uses the sender for direct Mini App messages in private chats', () => {
  assert.equal(assessmentHistoryUserId({ chat: { id: 123 }, from: { id: 123 } }), 123);
  assert.equal(assessmentHistoryUserId({ chat: { id: 123 } }), undefined);
  assert.equal(assessmentHistoryUserId({ chat: { id: -123 }, from: { id: -123 } }), undefined);
});

test('a confirmed callback is stored and appears in the private chat history', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const sql: TelegramAssessmentHistorySql = {
      exec<Row extends Record<string, string | number | ArrayBuffer | null>>(
        query: string,
        ...bindings: unknown[]
      ) {
        const statement = db.prepare(query);
        if (/^\s*SELECT\b/i.test(query)) {
          const rows = statement.all(...(bindings as never[]));
          return { toArray: () => rows as Row[] };
        }
        statement.run(...(bindings as never[]));
        return { toArray: () => [] as Row[] };
      },
    };
    initializeTelegramAssessmentHistoryTables(sql);
    const now = 1_800_000_000;
    const validUntil = now + TELEGRAM_ASSESSMENT_HISTORY_RETENTION_SECONDS;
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
          scenario: 'base_lending',
          verdict: 1,
          issuedAt: now,
          validUntil,
          schemaVersion: 2,
        },
      },
    };
    const userId = assessmentHistoryUserId(
      { chat: { id: 123 }, from: { id: 456 } },
      { from: { id: 123 } }
    );
    assert.equal(userId, 123);
    recordTelegramAssessmentHistoryInSql(sql, {
      recordId: 42,
      telegramUserId: userId,
      scenario: 'base_lending',
      verdict: 'CAUTION',
      receiptRef: `https://www.oracleinsight.xyz/verify?telegramReceipt=${Buffer.from(JSON.stringify(receipt)).toString('base64url')}&lang=zh`,
      createdAt: now,
      validUntil,
      now,
    });
    const history = listTelegramAssessmentHistoryFromSql(sql, { telegramUserId: 123, now });
    assert.equal(history.items.length, 1);
    assert.equal(history.items[0]?.verdict, 'CAUTION');
    assert.equal(
      listTelegramAssessmentHistoryFromSql(sql, { telegramUserId: 789, now }).items.length,
      0
    );
  } finally {
    db.close();
  }
});
