import assert from 'node:assert/strict';
import test from 'node:test';

import {
  fitTelegramSummary,
  MAX_TELEGRAM_MESSAGE_CHARS,
  TELEGRAM_SUMMARY_BUDGET,
} from '../src/message-budget.ts';
import { formatAssessmentThreeDimensionalSummary } from '../src/telegram-evidence-summary.ts';

test('keeps a summary that fits the budget unchanged', () => {
  const parts = ['a'.repeat(100), 'b'.repeat(100)];
  assert.equal(fitTelegramSummary(parts), parts.join('\n'));
});

test('drops the optional three-dimensional block before trimming the body', () => {
  const parts = ['x'.repeat(TELEGRAM_SUMMARY_BUDGET), '数据可用性：已获取 1 / 缺失 0 / 过期 0'];
  const fitted = fitTelegramSummary(parts);
  assert.ok(fitted.length <= TELEGRAM_SUMMARY_BUDGET);
  assert.ok(!fitted.includes('数据可用性'));
  assert.ok(fitted.startsWith('x'));
});

test('preserves the signed-report tail when the body must be trimmed', () => {
  const parts = ['x'.repeat(TELEGRAM_SUMMARY_BUDGET + 1_000), '签名报告核验窗口截止（UTC）'];
  const fitted = fitTelegramSummary(parts);
  assert.ok(fitted.length <= TELEGRAM_SUMMARY_BUDGET);
  assert.ok(fitted.includes('签名报告核验窗口截止（UTC）'));
  assert.ok(fitted.length < MAX_TELEGRAM_MESSAGE_CHARS);
});

test('renders the three dimensions as one bounded line', () => {
  const line = formatAssessmentThreeDimensionalSummary(
    {
      threeDimensionalResult: {
        schema: 'insight.telegram-three-dimensional-result.v1',
        version: 1,
        marketConfigId: 'aave-v3-base-weth-usdc',
        marketConfigVersion: '2026-12-29.1',
        dataAvailability: { total: 3, available: 3, missing: 0, stale: 0, rows: [] },
        evidenceCoverage: {
          status: 'SOURCE_REPORTED',
          verified: 0,
          required: 3,
          allowEligible: false,
          priceCheckPassedButCoverageIncomplete: true,
          noteZh: '价格检查通过不等于 3/3 VERIFIED。',
          noteEn: 'A passing price check is not 3/3 VERIFIED.',
        },
        riskConclusion: {
          verdict: 'BLOCK',
          reasonCodes: ['INSUFFICIENT_EVIDENCE_COVERAGE'],
          reasons: [],
        },
        sameSourceDuplicateCount: 0,
      },
    },
    'zh'
  );
  assert.ok(line);
  assert.ok(!line?.includes('\n'));
  assert.ok(line?.includes('数据可用性'));
  assert.ok(line?.includes('0/3 VERIFIED'));
  assert.ok(line?.includes('INSUFFICIENT_EVIDENCE_COVERAGE'));
});

test('returns nothing when the assessment carries no three-dimensional result', () => {
  assert.equal(formatAssessmentThreeDimensionalSummary({ verdict: 'ALLOW' }, 'zh'), null);
  assert.equal(formatAssessmentThreeDimensionalSummary(null, 'en'), null);
});
