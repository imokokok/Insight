import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatPreviewDecimal,
  marketContractLabel,
  marketSessionLabel,
  marketUsage,
} from '../src/market-preview-format.ts';

for (const locale of ['en', 'zh'] as const) {
  test(`market usage includes every preview in ${locale}`, () => {
    const usage = marketUsage(locale);
    for (const command of ['hypercore-spot', 'xyz-catalog', 'robinhood-stock', 'variational']) {
      assert.ok(usage.includes(`/market ${command}`));
    }
    assert.match(usage, locale === 'zh' ? /用法/ : /Usage/);
  });
}

test('formats display precision without rounding tiny values to zero', () => {
  assert.equal(formatPreviewDecimal('343.77451786591445', 8), '343.77451787');
  assert.equal(formatPreviewDecimal('0.000000001', 8), '0.000000001');
  assert.equal(formatPreviewDecimal('251726124.3385997713', 2), '251,726,124.34');
});

test('localizes market status and contract labels in Chinese and English', () => {
  assert.equal(marketSessionLabel('open', 'zh'), '开市');
  assert.equal(marketSessionLabel('closed', 'zh'), '休市');
  assert.equal(marketSessionLabel('unknown', 'zh'), '未知');
  assert.equal(marketContractLabel('perpetual', 'zh'), '永续');
  assert.equal(marketContractLabel('swap', 'zh'), '掉期');
  assert.equal(marketSessionLabel('open', 'en'), 'open');
  assert.equal(marketSessionLabel('closed', 'en'), 'closed');
  assert.equal(marketSessionLabel('unknown', 'en'), 'unknown');
  assert.equal(marketContractLabel('perpetual', 'en'), 'perpetual');
  assert.equal(marketContractLabel('swap', 'en'), 'swap');
});
