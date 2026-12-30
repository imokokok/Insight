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

test('localizes Chinese market status and contract labels', () => {
  assert.equal(marketSessionLabel('open'), '开市');
  assert.equal(marketSessionLabel('closed'), '休市');
  assert.equal(marketSessionLabel('unknown'), '未知');
  assert.equal(marketContractLabel('perpetual'), '永续');
  assert.equal(marketContractLabel('swap'), '掉期');
});
