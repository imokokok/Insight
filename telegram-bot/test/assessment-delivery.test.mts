import assert from 'node:assert/strict';
import test from 'node:test';

import { finishAssessmentDelivery } from '../src/assessment-delivery.ts';

test('a delivered report records history without refunding the charge', async () => {
  const events: string[] = [];
  const outcome = await finishAssessmentDelivery(true, {
    recordHistory: async () => {
      events.push('history');
    },
    refund: async () => {
      events.push('refund');
    },
  });
  assert.equal(outcome, 'delivered');
  assert.deepEqual(events, ['history']);
});

test('an undelivered report is refunded without recording history', async () => {
  const events: string[] = [];
  const outcome = await finishAssessmentDelivery(false, {
    recordHistory: async () => {
      events.push('history');
    },
    refund: async () => {
      events.push('refund');
    },
  });
  assert.equal(outcome, 'refunded');
  assert.deepEqual(events, ['refund']);
});

test('an unconfirmed refund remains pending', async () => {
  const outcome = await finishAssessmentDelivery(false, {
    recordHistory: async () => {
      throw new Error('unexpected history');
    },
    refund: async () => {
      throw new Error('unavailable');
    },
  });
  assert.equal(outcome, 'refund_pending');
});
