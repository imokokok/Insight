import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assessmentHistoryFallback,
  assessmentHistoryPage,
} from '../src/assessment-history-presentation.ts';

const item = {
  recordId: 7,
  scenario: 'base_lending',
  verdict: 'CAUTION',
  summary: '',
  receiptRef: 'https://www.oracleinsight.xyz/verify?telegramReceipt=example&lang=en',
  createdAt: 1_800_000_000,
  validUntil: 1_800_086_400,
};

test('history presents localized empty states and a return action', () => {
  for (const locale of ['en', 'zh'] as const) {
    const page = assessmentHistoryPage({ items: [], nextCursor: null }, locale);
    assert.match(page.text, locale === 'zh' ? /暂无评估记录/ : /No assessments yet/);
    const rows = page.replyMarkup.inline_keyboard as Array<Array<Record<string, string>>>;
    assert.equal(rows[0]?.[0]?.callback_data, 'product:account');
  }
});

test('history shows dated results, localized receipt links and older-page navigation', () => {
  for (const locale of ['en', 'zh'] as const) {
    const page = assessmentHistoryPage(
      { items: [item], nextCursor: { createdAt: item.createdAt, recordId: item.recordId } },
      locale
    );
    assert.match(page.text, locale === 'zh' ? /借贷 · CAUTION/ : /Lending · CAUTION/);
    assert.match(page.text, /UTC/);
    assert.match(page.text, locale === 'zh' ? /更早记录/ : /Older assessments/);
    const rows = page.replyMarkup.inline_keyboard as Array<Array<Record<string, string>>>;
    assert.equal(rows[0]?.[0]?.callback_data, `history:next:${item.createdAt}:${item.recordId}`);
    assert.equal(rows[1]?.[0]?.callback_data, 'product:account');
    const receipt = new URL(rows[2]![0]!.url!);
    assert.equal(receipt.searchParams.get('lang'), locale);
    assert.equal(receipt.searchParams.get('telegramReceipt'), 'example');
  }
});

test('history keeps the older-page button first on a full 20-item page', () => {
  const items = Array.from({ length: 20 }, (_, index) => ({
    ...item,
    recordId: index + 1,
    createdAt: item.createdAt - index * 60,
  }));
  const page = assessmentHistoryPage(
    { items, nextCursor: { createdAt: items[19]!.createdAt, recordId: items[19]!.recordId } },
    'zh'
  );
  const rows = page.replyMarkup.inline_keyboard as Array<Array<Record<string, string>>>;
  assert.equal(rows.length, 22);
  assert.equal(
    rows[0]?.[0]?.callback_data,
    `history:next:${items[19]!.createdAt}:${items[19]!.recordId}`
  );
  assert.equal(rows[1]?.[0]?.callback_data, 'product:account');
  assert.match(page.text, /点击「更早记录」继续查看/);
});

test('history fallback preserves receipt links and navigation without URL buttons', () => {
  const page = assessmentHistoryPage(
    { items: [item], nextCursor: { createdAt: item.createdAt, recordId: item.recordId } },
    'en'
  );
  const fallback = assessmentHistoryFallback(page);
  assert.match(fallback.text, /<a href="https:\/\/www.oracleinsight.xyz\/verify\?/);
  assert.match(fallback.text, /&amp;lang=en/);
  const rows = fallback.replyMarkup.inline_keyboard as Array<Array<Record<string, string>>>;
  assert.ok(rows.flat().every((button) => !button.url && button.callback_data));
  assert.equal(rows[0]?.[0]?.callback_data, `history:next:${item.createdAt}:${item.recordId}`);
});
