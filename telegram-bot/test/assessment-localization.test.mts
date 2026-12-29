import assert from 'node:assert/strict';
import test from 'node:test';

import { localizeAssessmentProse } from '../src/assessment-localization.ts';

test('Chinese result prose covers lending, perps and quote-only limitations', () => {
  const cases = [
    [
      'Oracle checks passed and declared post-action LTV remains below the conservative guard band.',
      /贷款价值比/,
    ],
    [
      'This reads venue and oracle evidence, but not your wallet or open positions. Size and margin are your estimates; it does not predict the venue liquidation engine.',
      /未读取钱包或现有仓位/,
    ],
    [
      'Quote-only mode reads the selected pool and its TWAP; it does not construct, authorize, sign, submit, or settle a transaction.',
      /不会构建/,
    ],
    [
      'The exact pool quote was cross-checked against an independent oracle-consensus benchmark.',
      /独立预言机共识基准/,
    ],
  ] as const;
  for (const [original, expected] of cases) {
    assert.match(localizeAssessmentProse(original, 'zh'), expected);
    assert.equal(localizeAssessmentProse(original, 'en'), original);
  }
});

test('dynamic explanations retain values and evidence identifiers', () => {
  assert.match(
    localizeAssessmentProse(
      'Insight cross-oracle consensus diverges 1.03% from the Hyperliquid oracle price, above the reviewed 1% advisory band.',
      'zh'
    ),
    /Hyperliquid.*1[.]03%.*1%/
  );
  assert.match(
    localizeAssessmentProse(
      'Evidence gate: SOURCE_REPORTED critical observations cannot support ALLOW (SOURCE_REPORTED: on-chain (market)).',
      'zh'
    ),
    /SOURCE_REPORTED: on-chain \(market\)/
  );
  assert.match(
    localizeAssessmentProse(
      'Evidence gate: UNMAPPED critical observations cannot support ALLOW (UNMAPPED: provider',
      'zh'
    ),
    /证据准入.*UNMAPPED: provider/
  );
  assert.match(localizeAssessmentProse('New service explanation', 'zh'), /尚未翻译/);
  assert.match(
    localizeAssessmentProse(
      'Live protocol risk parameters are unavailable or inconsistent: upstream error',
      'zh'
    ),
    /实时协议风险参数不可用或不一致/
  );
  assert.match(
    localizeAssessmentProse(
      'The pinned Aave WETH/USDC pilot read or replay was unavailable for this assessment',
      'zh'
    ),
    /专项数据不可用/
  );
  assert.equal(localizeAssessmentProse('New service explanation', 'en'), 'New service explanation');
});

test('localizes venue-specific leverage explanations', () => {
  const original =
    'Leverage bands come from a static reviewed profile capped by the freshly observed venue margin requirement; Aster market parameters can change. Verify live venue configuration before execution.';
  assert.match(localizeAssessmentProse(original, 'zh'), /Aster.*市场参数可能变化/);
  assert.equal(localizeAssessmentProse(original, 'en'), original);
});
