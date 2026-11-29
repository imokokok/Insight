import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ExternalApiError,
  fetchWithRetry,
  isInfrastructureError,
  isRetryableStatus,
} from '../audit-production-provenance.mts';

test('classifies retryable infrastructure statuses separately from API contracts', () => {
  for (const status of [408, 425, 429, 500, 502, 503, 504]) {
    assert.equal(isRetryableStatus(status), true, `HTTP ${status} should retry`);
  }
  for (const status of [200, 201, 301, 400, 401, 403, 404, 422]) {
    assert.equal(isRetryableStatus(status), false, `HTTP ${status} should not retry`);
  }
});

test('retries transient responses and returns the first successful response', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return new Response(calls < 3 ? '{"success":false}' : '{"success":true}', {
      status: calls < 3 ? 503 : 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const response = await fetchWithRetry('https://example.test/api', {}, 'test API', {
    fetchImpl,
    baseDelayMs: 0,
  });

  assert.equal(response.status, 200);
  assert.equal(calls, 3);
});

test('surfaces exhausted timeouts as infrastructure errors instead of audit findings', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };

  await assert.rejects(
    fetchWithRetry('https://example.test/api', {}, 'test API', {
      fetchImpl,
      attempts: 3,
      baseDelayMs: 0,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ExternalApiError);
      assert.equal(error.infrastructure, true);
      assert.equal(isInfrastructureError(error), true);
      return true;
    }
  );
  assert.equal(calls, 3);
});

test('does not retry a non-retryable contract response', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return new Response('not found', { status: 404 });
  };

  const response = await fetchWithRetry('https://example.test/api', {}, 'test API', {
    fetchImpl,
    baseDelayMs: 0,
  });

  assert.equal(response.status, 404);
  assert.equal(calls, 1);
});
