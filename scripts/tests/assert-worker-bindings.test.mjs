import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertWorkerBindings, evaluateRequiredBindings } from '../assert-worker-bindings.mjs';

const D1_ID = '393f8622-5292-4709-98f8-300e19502fb2';
const REQUIREMENTS = {
  d1: [{ name: 'INSIGHT_TIMESERIES', databaseId: D1_ID }],
  durableObjects: ['RATE_LIMITER'],
};

function groundTruthBindings() {
  // Shape verified against production GET .../versions/{id} resources.bindings.
  return [
    { name: 'INSIGHT_TIMESERIES', type: 'd1', id: D1_ID },
    { name: 'RATE_LIMITER', type: 'durable_object_namespace' },
    { name: 'CRON_SECRET', type: 'secret_text' },
  ];
}

function mockCloudflareFetch({ deployments, versionBindings, status = 200, rawBody = null }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (status !== 200) {
      return new Response(JSON.stringify({ success: false, errors: [{ code: 9106 }] }), {
        status,
      });
    }
    if (String(url).endsWith('/deployments')) {
      return new Response(JSON.stringify({ success: true, result: { deployments } }), {
        status: 200,
      });
    }
    const versionId = String(url).split('/').pop();
    const bindings = versionBindings[versionId] ?? [];
    return new Response(
      rawBody ?? JSON.stringify({ success: true, result: { resources: { bindings } } }),
      { status: 200 }
    );
  };
  return { calls, fetchImpl };
}

test('evaluateRequiredBindings accepts D1 by id or database_id and DO namespace type', () => {
  assert.equal(evaluateRequiredBindings(groundTruthBindings(), REQUIREMENTS).ok, true);
  assert.equal(
    evaluateRequiredBindings(
      [
        { name: 'INSIGHT_TIMESERIES', type: 'd1', database_id: D1_ID },
        { name: 'RATE_LIMITER', type: 'durable_object_namespace' },
      ],
      REQUIREMENTS
    ).ok,
    true
  );
});

test('evaluateRequiredBindings rejects missing, wrong-target or wrong-type bindings', () => {
  const noD1 = groundTruthBindings().filter((b) => b.name !== 'INSIGHT_TIMESERIES');
  assert.match(
    evaluateRequiredBindings(noD1, REQUIREMENTS).missing.join(' '),
    /missing D1 binding INSIGHT_TIMESERIES/
  );

  const wrongD1 = groundTruthBindings().map((b) =>
    b.name === 'INSIGHT_TIMESERIES' ? { ...b, id: '00000000-0000-0000-0000-000000000000' } : b
  );
  assert.match(
    evaluateRequiredBindings(wrongD1, REQUIREMENTS).missing.join(' '),
    /unexpected database id/
  );

  const wrongDoType = groundTruthBindings().map((b) =>
    b.name === 'RATE_LIMITER' ? { ...b, type: 'plain_text' } : b
  );
  assert.match(
    evaluateRequiredBindings(wrongDoType, REQUIREMENTS).missing.join(' '),
    /missing Durable Object binding RATE_LIMITER/
  );
});

test('assertWorkerBindings verifies active deployment versions and sends bearer token without leaking it', async () => {
  const { calls, fetchImpl } = mockCloudflareFetch({
    deployments: [
      {
        id: 'dep-2',
        created_on: '2027-01-02T12:00:00Z',
        versions: [
          { version_id: 'ver-old', percentage: 0 },
          { version_id: 'ver-new', percentage: 100 },
        ],
      },
    ],
    versionBindings: { 'ver-new': groundTruthBindings() },
  });
  const result = await assertWorkerBindings({
    script: 'insight-web',
    requirements: REQUIREMENTS,
    apiToken: 'test-secret-token',
    accountId: 'acc-123',
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.checkedVersions, ['ver-new']);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.init.headers.Authorization, 'Bearer test-secret-token');
    assert.ok(!call.url.includes('test-secret-token'));
  }
  assert.ok(!JSON.stringify(result).includes('test-secret-token'));
});

test('assertWorkerBindings fails closed when any traffic-receiving version drops a binding', async () => {
  const { fetchImpl } = mockCloudflareFetch({
    deployments: [
      {
        id: 'dep-split',
        created_on: '2027-01-02T12:00:00Z',
        versions: [
          { version_id: 'ver-a', percentage: 50 },
          { version_id: 'ver-b', percentage: 50 },
        ],
      },
    ],
    versionBindings: {
      'ver-a': groundTruthBindings(),
      'ver-b': groundTruthBindings().filter((b) => b.name !== 'INSIGHT_TIMESERIES'),
    },
  });
  const result = await assertWorkerBindings({
    script: 'insight-web',
    requirements: REQUIREMENTS,
    apiToken: 'tok',
    accountId: 'acc',
    fetchImpl,
  });
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /ver-b/);
});

test('assertWorkerBindings fails closed when there are no active versions or deployments', async () => {
  const empty = await assertWorkerBindings({
    script: 'insight-web',
    requirements: REQUIREMENTS,
    apiToken: 'tok',
    accountId: 'acc',
    fetchImpl: mockCloudflareFetch({ deployments: [], versionBindings: {} }).fetchImpl,
  });
  assert.equal(empty.ok, false);

  const zeroTraffic = await assertWorkerBindings({
    script: 'insight-web',
    requirements: REQUIREMENTS,
    apiToken: 'tok',
    accountId: 'acc',
    fetchImpl: mockCloudflareFetch({
      deployments: [
        {
          id: 'dep',
          created_on: '2027-01-02T12:00:00Z',
          versions: [{ version_id: 'v', percentage: 0 }],
        },
      ],
      versionBindings: { v: groundTruthBindings() },
    }).fetchImpl,
  });
  assert.equal(zeroTraffic.ok, false);
});

test('assertWorkerBindings rejects non-200 or success=false API responses cleanly', async () => {
  const httpError = mockCloudflareFetch({ deployments: [], versionBindings: {}, status: 403 });
  await assert.rejects(
    assertWorkerBindings({
      script: 'insight-web',
      requirements: REQUIREMENTS,
      apiToken: 'never-leak-me',
      accountId: 'acc',
      fetchImpl: httpError.fetchImpl,
    }),
    (err) => {
      assert.match(err.message, /HTTP 403/);
      assert.ok(!err.message.includes('never-leak-me'));
      return true;
    }
  );
});

test('CLI refuses vacuous invocations and non-zero exits without credentials', () => {
  const scriptPath = fileURLToPath(new URL('../assert-worker-bindings.mjs', import.meta.url));
  const env = { ...process.env, CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: '' };
  const noReq = spawnSync(process.execPath, [scriptPath, '--script', 'insight-web'], {
    env,
    encoding: 'utf8',
  });
  assert.notEqual(noReq.status, 0);

  const badReq = spawnSync(process.execPath, [scriptPath, '--require-d1', 'NO_EQUALS_SIGN'], {
    env,
    encoding: 'utf8',
  });
  assert.notEqual(badReq.status, 0);
});
