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
    const scenarios = ['base_lending', 'hyperliquid_perps', 'dex_swap'] as const;
    for (const [index, scenario] of scenarios.entries()) {
      const userId = assessmentHistoryUserId(
        { chat: { id: 123 }, from: { id: 456 } },
        { from: { id: 123 } }
      );
      assert.equal(userId, 123);
      const scenarioReceipt = {
        ...receipt,
        attestation: {
          ...receipt.attestation,
          data: { ...receipt.attestation.data, scenario },
        },
      };
      recordTelegramAssessmentHistoryInSql(sql, {
        recordId: 42 + index,
        telegramUserId: userId,
        scenario,
        verdict: 'CAUTION',
        receiptRef:
          'https://www.oracleinsight.xyz/verify?telegramReceipt=' +
          Buffer.from(JSON.stringify(scenarioReceipt)).toString('base64url') +
          '&lang=zh',
        createdAt: now,
        validUntil,
        now,
      });
    }
    const history = listTelegramAssessmentHistoryFromSql(sql, { telegramUserId: 123, now });
    assert.deepEqual(
      history.items.map((item) => item.scenario),
      [...scenarios].reverse()
    );
    assert.ok(history.items.every((item) => item.verdict === 'CAUTION'));
    assert.equal(
      listTelegramAssessmentHistoryFromSql(sql, { telegramUserId: 789, now }).items.length,
      0
    );
  } finally {
    db.close();
  }
});
