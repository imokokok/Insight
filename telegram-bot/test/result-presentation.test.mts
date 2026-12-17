import assert from 'node:assert/strict';
import test from 'node:test';

import {
  lendingBasisSummary,
  multiOutcomeQuoteCaveat,
  predictionMarketConclusion,
  scenarioAssessmentFailureMessage,
  scenarioFormInvalid,
  scenarioFormPrompt,
} from '../src/result-presentation.ts';

test('prediction verdict language stays within market structure and quote scope', () => {
  const en = predictionMarketConclusion('ALLOW', 'en');
  const zh = predictionMarketConclusion('ALLOW', 'zh');

  assert.match(en, /Market structure and quote checks/);
  assert.match(
    en,
    /does not assess oracle risk, real-world event probability, or final settlement/
  );
  assert.match(zh, /市场结构与报价检查/);
  assert.match(zh, /不评估预言机风险、现实事件概率或最终结算/);
  assert.match(predictionMarketConclusion('UNKNOWN', 'zh'), /信息不足，无法评估/);
});

test('lending result states whether it used user inputs or a public position read', () => {
  assert.match(lendingBasisSummary('not_read', 'zh'), /未读取钱包仓位/);
  assert.match(lendingBasisSummary('unavailable', 'en'), /public position read was unavailable/);
  assert.match(lendingBasisSummary('observed', 'zh'), /已读取仓位仅作参考/);
  assert.match(lendingBasisSummary('observed', 'en'), /not a complete account-risk analysis/);
});

test('multi-outcome cards disclose quote-source and settlement boundaries for Kalshi and HIP-4', () => {
  assert.match(multiOutcomeQuoteCaveat('kalshi', 'zh'), /REST 回退不提供报价源时间/);
  assert.match(multiOutcomeQuoteCaveat('kalshi', 'en'), /REST fallback has no quote-source time/);
  assert.match(multiOutcomeQuoteCaveat('hyperliquid_hip4', 'en'), /not executable quotes/);
  assert.equal(multiOutcomeQuoteCaveat('polymarket', 'en'), '');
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
