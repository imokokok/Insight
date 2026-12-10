import assert from 'node:assert/strict';
import test from 'node:test';

import {
  lendingBasisSummary,
  multiOutcomeQuoteCaveat,
  predictionMarketConclusion,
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

test('multi-outcome cards disclose quote timestamp limits for Kalshi and HIP-4', () => {
  assert.match(multiOutcomeQuoteCaveat('kalshi', 'zh'), /本地读取时间不代表报价新鲜度/);
  assert.match(multiOutcomeQuoteCaveat('hyperliquid_hip4', 'en'), /not executable quotes/);
  assert.equal(multiOutcomeQuoteCaveat('polymarket', 'en'), '');
});

test('incomplete Telegram parameters fail closed and direct users to the structured form', () => {
  assert.match(scenarioFormPrompt('zh'), /补齐必要参数/);
  assert.match(scenarioFormInvalid('zh'), /不会使用默认值/);
  assert.match(scenarioFormInvalid('en'), /no defaults were applied/);
});
