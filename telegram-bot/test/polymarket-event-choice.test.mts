import assert from 'node:assert/strict';
import test from 'node:test';

import { fetchPolymarketEventChoice } from '../src/market-data.ts';

function event(relationship: unknown) {
  return {
    id: '1001',
    slug: 'presidential-election',
    title: 'Presidential election winner',
    active: true,
    closed: false,
    ...(relationship === undefined ? {} : { negRisk: relationship }),
    markets: [
      {
        id: '2001',
        slug: 'presidential-election-a',
        question: 'Will candidate A win?',
        groupItemTitle: 'Candidate A',
        active: true,
        closed: false,
        acceptingOrders: true,
        outcomes: ['Yes', 'No'],
        clobTokenIds: ['yes-token', 'no-token'],
      },
      {
        id: '2002',
        slug: 'presidential-election-b',
        question: 'Will candidate B win?',
        groupItemTitle: 'Candidate B',
        active: true,
        closed: false,
        acceptingOrders: true,
        outcomes: ['Yes', 'No'],
        clobTokenIds: ['yes-token-2', 'no-token-2'],
      },
    ],
  };
}

async function withEvent(value: unknown, callback: () => Promise<void>) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify(value), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  try {
    await callback();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('Polymarket event flow exposes group eligibility only for explicit NegRisk metadata', async () => {
  await withEvent(event(true), async () => {
    const choice = await fetchPolymarketEventChoice('presidential-election');
    assert.equal(choice.negativeRisk, true);
    assert.equal(choice.markets.length, 2);
  });

  await withEvent(event(false), async () => {
    const choice = await fetchPolymarketEventChoice('presidential-election');
    assert.equal(choice.negativeRisk, false);
  });

  await withEvent(event(undefined), async () => {
    const choice = await fetchPolymarketEventChoice('presidential-election');
    assert.equal(choice.negativeRisk, false);
  });
});
