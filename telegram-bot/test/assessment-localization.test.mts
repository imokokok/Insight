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
  for (const [original, expected] of [
    [
      'The pinned Aave WETH/USDC source reads were collected, but one or more reserve/oracle replays or independent RedStone price checks did not pass.',
      /RedStone/,
    ],
    [
      'This pilot is limited to Aave V3 Base WETH collateral and USDC debt. Reserve settings are replayed.',
      /Aave V3 Base/,
    ],
    [
      'This pilot is limited to Aave V3 Ethereum WETH collateral and USDC debt. Reserve settings are replayed.',
      /Aave V3 Ethereum/,
    ],
  ] as const) {
    const localized = localizeAssessmentProse(original, 'zh');
    assert.match(localized, expected);
    assert.doesNotMatch(localized, /尚未翻译/);
  }
  assert.equal(localizeAssessmentProse('New service explanation', 'en'), 'New service explanation');
});

test('localizes venue-specific leverage explanations', () => {
  const original =
    'Leverage bands come from a static reviewed profile capped by the freshly observed venue margin requirement; Aster market parameters can change. Verify live venue configuration before execution.';
  assert.match(localizeAssessmentProse(original, 'zh'), /Aster.*市场参数可能变化/);
  assert.equal(localizeAssessmentProse(original, 'en'), original);
});

test('localizes observed block alignment and candidate venue explanations', () => {
  const block =
    'On-chain market reads were pinned to block 537993020, but block-pinned oracle price alignment was incomplete; see sameBlockOracle.';
  assert.match(localizeAssessmentProse(block, 'zh'), /537993020.*sameBlockOracle/);
  assert.equal(localizeAssessmentProse(block, 'en'), block);
  for (const original of [
    'Variational, THORChain and HyperCore remain outside this perp allowlist.',
    'Size and margin are caller-declared, and this assessment does not construct, authorize or submit an order.',
  ]) {
    assert.doesNotMatch(localizeAssessmentProse(original, 'zh'), /尚未翻译/);
    assert.equal(localizeAssessmentProse(original, 'en'), original);
  }
  const candidate =
    'The perps adapter reported UNAVAILABLE; critical inputs failed closed and ALLOW is withheld. These candidate observations are evidence-v3 SOURCE_REPORTED until identity-bound replay is registered; the Telegram evidence gate downgrades ALLOW to CAUTION and escalates unavailable/stale/conflicting sources.';
  assert.match(localizeAssessmentProse(candidate, 'zh'), /UNAVAILABLE.*SOURCE_REPORTED.*CAUTION/);
  assert.equal(localizeAssessmentProse(candidate, 'en'), candidate);
});

test('retains venue-specific context when translating candidate explanations', () => {
  const base =
    'These candidate observations are evidence-v3 SOURCE_REPORTED until identity-bound replay is registered; the Telegram evidence gate downgrades ALLOW to CAUTION and escalates unavailable/stale/conflicting sources.';
  const prefix =
    'HYPE opens only with a fresh independent CoinGecko HYPE-USD reference; a missing, stale or venue-circular reference cannot support ALLOW. ';
  const original = prefix + base;
  assert.match(localizeAssessmentProse(original, 'zh'), /HYPE.*CoinGecko.*SOURCE_REPORTED/);
  assert.equal(localizeAssessmentProse(original, 'en'), original);
});

test('localizes common lending, perp venue and dynamic safety notes in Chinese and keeps English', () => {
  for (const source of [
    'Declared post-action LTV is at or above the protocol liquidation threshold.',
    'Drift venue evidence was unavailable; the verdict rests on oracle consensus and the declared leverage band only.',
    'Aster venue evidence was unavailable; the verdict rests on oracle consensus and the declared leverage band only.',
    'Hyperliquid metadata reports this HIP-3 market is halted or delisted; it is not treated as tradable.',
    'The underlying or USDC cross-oracle check is DANGER or BLOCK.',
    'Live HIP-3 market and order-book evidence was unavailable; no ALLOW verdict is issued.',
  ]) {
    const localized = localizeAssessmentProse(source, 'zh');
    assert.doesNotMatch(localized, /尚未翻译|尚无中文译文/);
    assert.match(localized, /[\u4e00-\u9fff]/);
    assert.equal(localizeAssessmentProse(source, 'en'), source);
  }
  for (const [source, prefix] of [
    ['Required oracle safety evidence is unavailable: tx failed', /预言机安全证据不可用/],
    [
      'Reviewed protocol accounts could not be verified live: account missing',
      /无法实时核实已审核协议账户/,
    ],
  ] as const) {
    const localized = localizeAssessmentProse(source, 'zh');
    assert.match(localized, prefix);
    assert.doesNotMatch(localized, /尚未翻译|尚无中文译文/);
    assert.equal(localizeAssessmentProse(source, 'en'), source);
  }
});
