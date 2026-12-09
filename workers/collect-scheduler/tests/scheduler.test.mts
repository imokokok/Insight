import assert from 'node:assert/strict';
import test from 'node:test';

// Node's native TypeScript test runner needs the .ts source suffix; keep this
// narrow suppression out of the project compiler configuration.
// @ts-expect-error TS5097 is expected for Node's direct TypeScript source import.
import * as scheduler from '../src/scheduler.ts';

const {
  collectScheduledFor,
  dispatchCollectWorkflow,
  HOURLY_ROUTER_CRON,
  isT2RoutingEnabled,
  isProductionDispatchEnabled,
  isStagingDispatchEnabled,
  routeHourlyWorkflows,
  scheduled,
} = scheduler;

test('collect scheduler resolves only exact UTC half-hour slots', () => {
  assert.equal(
    collectScheduledFor({
      cron: '*/30 * * * *',
      scheduledTime: Date.parse('2026-12-08T12:30:00.000Z'),
    }),
    '2026-12-08T12:30:00.000Z'
  );
  assert.throws(
    () =>
      collectScheduledFor({
        cron: '*/30 * * * *',
        scheduledTime: Date.parse('2026-12-08T12:15:00.000Z'),
      }),
    /non-slot scheduledTime/
  );
});

test('T2 router maps UTC :07 slots to the planned workflow cadence', () => {
  const at = (scheduledTime: string) =>
    routeHourlyWorkflows({ cron: HOURLY_ROUTER_CRON, scheduledTime: Date.parse(scheduledTime) });
  const workflows = (scheduledTime: string) => at(scheduledTime).map((route) => route.workflow);

  assert.deepEqual(workflows('2026-12-08T00:07:00.000Z'), [
    'reputation-cron.yml',
    'safety-outcome-cron.yml',
    'protocol-tvl-cron.yml',
    'protocol-risk-params-cron.yml',
    'feed-reactivation.yml',
  ]);
  assert.deepEqual(workflows('2026-12-08T02:07:00.000Z'), [
    'reputation-cron.yml',
    'safety-outcome-cron.yml',
  ]);
  assert.deepEqual(workflows('2026-12-08T06:07:00.000Z'), [
    'reputation-cron.yml',
    'safety-outcome-cron.yml',
    'protocol-risk-params-cron.yml',
  ]);
  assert.deepEqual(workflows('2026-12-08T08:07:00.000Z'), [
    'reputation-cron.yml',
    'safety-outcome-cron.yml',
    'protocol-tvl-cron.yml',
  ]);
  assert.deepEqual(workflows('2026-12-08T13:07:00.000Z'), []);
  assert.ok(
    at('2026-12-08T12:07:00.000Z').every(
      (route) => route.scheduledFor === '2026-12-08T12:07:00.000Z'
    )
  );
  assert.throws(() => at('2026-12-08T12:00:00.000Z'), /non-slot scheduledTime/);
});

test('dispatches collect.yml with the deterministic scheduled_for input', async () => {
  let requestUrl = '';
  let requestInit: RequestInit | undefined;
  await dispatchCollectWorkflow(
    {
      GITHUB_REPOSITORY: 'imokokok/Insight',
      GITHUB_REF: 'main',
      GITHUB_TOKEN: 'test-token',
      SCHEDULER_MODE: 'dispatch',
      PRODUCTION_COLLECTION_ENABLED: 'true',
    },
    '2026-12-08T12:30:00.000Z',
    'production',
    async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return new Response(null, { status: 204 });
    }
  );
  assert.equal(
    requestUrl,
    'https://api.github.com/repos/imokokok/Insight/actions/workflows/collect.yml/dispatches'
  );
  assert.equal((requestInit?.headers as Record<string, string>).Authorization, 'Bearer test-token');
  const payload = JSON.parse(String(requestInit?.body));
  assert.equal(payload.inputs.target, 'production');
  assert.equal(payload.inputs.scheduled_for, '2026-12-08T12:30:00.000Z');
  assert.equal(payload.inputs.activate_production, 'true');
});

test('fails closed when GitHub rejects the dispatch', async () => {
  await assert.rejects(
    dispatchCollectWorkflow(
      {
        GITHUB_REPOSITORY: 'imokokok/Insight',
        GITHUB_REF: 'main',
        GITHUB_TOKEN: 'test-token',
        SCHEDULER_MODE: 'dispatch',
        PRODUCTION_COLLECTION_ENABLED: 'true',
      },
      '2026-12-08T12:30:00.000Z',
      'production',
      async () => new Response(null, { status: 403 })
    ),
    /HTTP 403/
  );
});

test('dispatches every due T2 workflow on main with the exact scheduled_for slot', async () => {
  const requests: { url: string; payload: Record<string, unknown> }[] = [];
  await scheduled(
    { cron: HOURLY_ROUTER_CRON, scheduledTime: Date.parse('2026-12-08T12:07:00.000Z') },
    {
      GITHUB_REPOSITORY: 'imokokok/Insight',
      GITHUB_REF: 'main',
      GITHUB_TOKEN: 'test-token',
      SCHEDULER_MODE: 'dispatch',
      T2_ROUTING_ENABLED: 'true',
    },
    async (input, init) => {
      requests.push({ url: String(input), payload: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 204 });
    }
  );

  assert.deepEqual(
    requests.map(({ url }) => url.split('/').at(-2)),
    [
      'reputation-cron.yml',
      'safety-outcome-cron.yml',
      'protocol-tvl-cron.yml',
      'protocol-risk-params-cron.yml',
      'feed-reactivation.yml',
    ]
  );
  for (const { payload } of requests) {
    assert.equal(payload.ref, 'main');
    assert.deepEqual(payload.inputs, { scheduled_for: '2026-12-08T12:07:00.000Z' });
  }
});

test('disabled production never dispatches, even if the Worker receives a Cron tick', async () => {
  assert.equal(
    isProductionDispatchEnabled({
      SCHEDULER_MODE: 'dispatch',
      PRODUCTION_COLLECTION_ENABLED: 'false',
    }),
    false
  );
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(null, { status: 204 });
  };
  try {
    await scheduled(
      { cron: '*/30 * * * *', scheduledTime: Date.parse('2026-12-08T12:30:00.000Z') },
      {
        GITHUB_REPOSITORY: 'imokokok/Insight',
        GITHUB_REF: 'main',
        GITHUB_TOKEN: 'test-token',
        SCHEDULER_MODE: 'dispatch',
        STAGING_COLLECTION_ENABLED: 'false',
        PRODUCTION_COLLECTION_ENABLED: 'false',
      }
    );
    await scheduled(
      { cron: HOURLY_ROUTER_CRON, scheduledTime: Date.parse('2026-12-08T13:07:00.000Z') },
      {
        GITHUB_REPOSITORY: 'imokokok/Insight',
        GITHUB_REF: 'main',
        GITHUB_TOKEN: 'test-token',
        SCHEDULER_MODE: 'dispatch',
        PRODUCTION_COLLECTION_ENABLED: 'true',
        T2_ROUTING_ENABLED: 'false',
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(calls, 0);
});

test('T2 routing stays disabled unless both the mode and dedicated flag are enabled', async () => {
  assert.equal(
    isT2RoutingEnabled({ SCHEDULER_MODE: 'dispatch', T2_ROUTING_ENABLED: 'false' }),
    false
  );
  assert.equal(
    isT2RoutingEnabled({ SCHEDULER_MODE: 'dry-run', T2_ROUTING_ENABLED: 'true' }),
    false
  );
  let calls = 0;
  await scheduled(
    { cron: HOURLY_ROUTER_CRON, scheduledTime: Date.parse('2026-12-08T12:07:00.000Z') },
    {
      GITHUB_REPOSITORY: 'imokokok/Insight',
      GITHUB_REF: 'main',
      GITHUB_TOKEN: 'test-token',
      SCHEDULER_MODE: 'dispatch',
      T2_ROUTING_ENABLED: 'false',
    },
    async () => {
      calls += 1;
      return new Response(null, { status: 204 });
    }
  );
  assert.equal(calls, 0);
});

test('Staging dispatch is independent and disabled by default', async () => {
  assert.equal(
    isStagingDispatchEnabled({ SCHEDULER_MODE: 'dispatch', STAGING_COLLECTION_ENABLED: 'false' }),
    false
  );
  let body = '';
  await dispatchCollectWorkflow(
    {
      GITHUB_REPOSITORY: 'imokokok/Insight',
      GITHUB_REF: 'main',
      GITHUB_TOKEN: 'test-token',
      SCHEDULER_MODE: 'dispatch',
      STAGING_COLLECTION_ENABLED: 'true',
      PRODUCTION_COLLECTION_ENABLED: 'false',
    },
    '2026-12-08T12:30:00.000Z',
    'staging',
    async (_input, init) => {
      body = String(init?.body);
      return new Response(null, { status: 204 });
    }
  );
  const inputs = JSON.parse(body).inputs;
  assert.equal(inputs.target, 'staging');
  assert.equal(inputs.activate_production, 'false');
});
