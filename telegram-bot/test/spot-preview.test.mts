import assert from 'node:assert/strict';
import test from 'node:test';

import {
  hypercoreSpotPreviewMessage,
  isHypercoreSpotPreview,
  parseHypercoreSpotPreview,
} from '../src/spot-preview.ts';

test('parses bounded spot preview arguments', () => {
  assert.equal(isHypercoreSpotPreview('hypercore-spot HYPE buy 1'), true);
  assert.equal(isHypercoreSpotPreview('polymarket example'), false);
  assert.deepEqual(parseHypercoreSpotPreview('hypercore-spot hype BUY 1.5'), {
    asset: 'HYPE',
    side: 'buy',
    size: 1.5,
  });
  for (const input of [
    'hypercore-spot HYPE buy 0',
    'hypercore-spot HYPE buy Infinity',
    'hypercore-spot UNKNOWN buy 1',
    'hypercore-spot HYPE sell 1 extra',
  ]) {
    assert.equal(parseHypercoreSpotPreview(input), null);
  }
});

test('renders a bilingual read-only preview from a public book', async () => {
  const metadata = {
    tokens: [
      { index: 0, name: 'USDC' },
      { index: 150, name: 'HYPE' },
    ],
    universe: [{ index: 107, name: '@107', tokens: [150, 0] }],
  };
  const book = {
    coin: '@107',
    time: 1754450974231,
    levels: [[{ px: '9', sz: '2', n: 1 }], [{ px: '10', sz: '2', n: 1 }]],
  };
  const fetcher: typeof fetch = async (_url, init) =>
    ({
      ok: true,
      text: async () =>
        JSON.stringify(JSON.parse(String(init?.body)).type === 'spotMeta' ? metadata : book),
    }) as Response;
  const args = { asset: 'HYPE', side: 'buy', size: 3 } as const;
  const en = await hypercoreSpotPreviewMessage(args, 'en', fetcher);
  const zh = await hypercoreSpotPreviewMessage(args, 'zh', fetcher);
  assert.match(en, /uncovered: 1/);
  assert.match(en, /Fees are excluded/);
  assert.match(zh, /未覆盖：1/);
});
