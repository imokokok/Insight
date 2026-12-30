import assert from 'node:assert/strict';
import test from 'node:test';

import { upstreamHttpError, upstreamTransportError } from '../src/upstream-errors.ts';

test('preserves upstream transport service identity', () => {
  const error = upstreamTransportError('KEY_REGISTRY');
  assert.equal(error.name, 'UpstreamTransportError');
  assert.equal(error.service, 'KEY_REGISTRY');
  assert.equal(error.message, 'KEY_REGISTRY_FETCH_FAILED');
});

test('preserves upstream HTTP status and bounded Retry-After interval', () => {
  const error = upstreamHttpError(
    new Response(null, { status: 429, headers: { 'retry-after': '25' } })
  );
  assert.equal(error.name, 'UpstreamHttpError');
  assert.equal(error.service, 'INSIGHT');
  assert.equal(error.status, 429);
  assert.equal(error.retryAfterSeconds, 25);
});
