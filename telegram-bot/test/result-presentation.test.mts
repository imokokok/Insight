import assert from 'node:assert/strict';
import test from 'node:test';

import {
  boundAssessmentCaption,
  lendingBasisSummary,
  scenarioAssessmentFailureMessage,
  scenarioFormInvalid,
  scenarioFormPrompt,
} from '../src/result-presentation.ts';

test('lending result states whether it used user inputs or a public position read', () => {
  assert.match(lendingBasisSummary('not_read', 'zh'), /未读取钱包仓位/);
  assert.match(lendingBasisSummary('unavailable', 'en'), /public position read was unavailable/);
  assert.match(lendingBasisSummary('observed', 'zh'), /已读取仓位仅作参考/);
  assert.match(lendingBasisSummary('observed', 'en'), /not a complete account-risk analysis/);
  assert.match(lendingBasisSummary('observed_empty', 'zh'), /未发现开放仓位/);
  assert.match(lendingBasisSummary('observed_empty', 'en'), /no open positions were found/);
});

test('incomplete Telegram parameters fail closed and direct users to the structured form', () => {
  assert.match(scenarioFormPrompt('zh'), /补齐必要参数/);
  assert.match(scenarioFormInvalid('zh'), /不会使用默认值/);
  assert.match(scenarioFormInvalid('en'), /no defaults were applied/);
});

test('scenario failures give localized next steps and never expose internal error codes', () => {
  const unavailable = scenarioAssessmentFailureMessage('SCENARIO_SOURCE_UNAVAILABLE', true, 'zh');
  assert.match(unavailable, /数据源或评估服务暂不可用/);
  assert.match(unavailable, /本次未扣费或已完成冲正/);
  assert.doesNotMatch(unavailable, /SCENARIO_SOURCE_UNAVAILABLE/);

  const insufficient = scenarioAssessmentFailureMessage('CREDIT_EXHAUSTED', true, 'en');
  assert.match(insufficient, /Use \/account/);
  assert.match(insufficient, /no charge remains/);

  const unconfirmed = scenarioAssessmentFailureMessage('UNCLASSIFIED', false, 'zh');
  assert.match(unconfirmed, /请勿重试/);
  assert.match(unconfirmed, /\/support/);

  assert.match(
    scenarioAssessmentFailureMessage('SCENARIO_PRICE_CHANGED', true, 'zh'),
    /重新打开表单并核对新费用/
  );
  assert.match(
    scenarioAssessmentFailureMessage('TELEGRAM_ACCOUNT_NOT_LINKED', true, 'en'),
    /Use \/link/
  );
});

test('assessment captions preserve complete lines and summarize long evidence sources', () => {
  const source =
    '证据来源与状态（UTC） · 准入：0/1 项关键证据 VERIFIED；未满足时不返回 ALLOW: ' +
    'provider '.repeat(100);
  const lines = ['本次检查：DEX 报价评估', source];
  const caption = boundAssessmentCaption(lines, 150, 'zh');
  assert.match(caption, /0\/1 项关键证据 VERIFIED/);
  assert.match(caption, /来源详情见附件/);
  assert.ok(caption.length <= 150);
  assert.equal(caption.includes('provider'), false);
  assert.equal(boundAssessmentCaption(['one', 'two'], 20, 'en'), 'one\ntwo');
});

test('assessment captions omit oversized lines without cutting identifiers or sentences', () => {
  const caption = boundAssessmentCaption(
    ['Result: CAUTION', 'x'.repeat(200), 'Cost: 20'],
    100,
    'en'
  );
  assert.equal(
    caption,
    'Result: CAUTION\nCost: 20\nSee expanded details or the attachment for the rest.'
  );
});

test('failure fallback carries the bounded error code for diagnosis', () => {
  const zh = scenarioAssessmentFailureMessage('SCENARIO_EVIDENCE_REPLAY_FAILED', true, 'zh');
  assert.match(zh, /错误码：SCENARIO_EVIDENCE_REPLAY_FAILED/);
  assert.match(zh, /未扣费或已完成冲正/);
  const en = scenarioAssessmentFailureMessage('SOME_NEW_FAILURE_CODE', true, 'en');
  assert.match(en, /error code: SOME_NEW_FAILURE_CODE/);
  const sanitized = scenarioAssessmentFailureMessage('bad-input!<>&{}', true, 'zh');
  assert.match(sanitized, /错误码：bad-input/);
  assert.doesNotMatch(sanitized, /[<>&{}!]/);
});
