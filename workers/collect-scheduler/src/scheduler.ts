export interface SchedulerEnv {
  GITHUB_REPOSITORY: string;
  GITHUB_REF: string;
  GITHUB_TOKEN?: string;
  SCHEDULER_MODE?: 'dry-run' | 'dispatch';
  STAGING_COLLECTION_ENABLED?: 'true' | 'false';
  PRODUCTION_COLLECTION_ENABLED?: 'true' | 'false';
  T2_ROUTING_ENABLED?: 'true' | 'false';
}

export interface ScheduledEvent {
  cron: string;
  scheduledTime: number;
}

export const COLLECT_CRON = '*/30 * * * *';
export const HOURLY_ROUTER_CRON = '7 * * * *';
export const COLLECT_WORKFLOW = 'collect.yml';
export const DEFAULT_REF = 'main';
export const T2_WORKFLOW_CADENCE = {
  'reputation-cron.yml': 2,
  'safety-outcome-cron.yml': 2,
  'protocol-tvl-cron.yml': 4,
  'protocol-risk-params-cron.yml': 6,
  'feed-reactivation.yml': 12,
} as const;

export type T2Workflow = keyof typeof T2_WORKFLOW_CADENCE;

export interface T2Route {
  workflow: T2Workflow;
  scheduledFor: string;
}

const GITHUB_API_VERSION = '2022-11-28';

export function collectScheduledFor(event: ScheduledEvent): string {
  const scheduledFor = new Date(event.scheduledTime);
  if (!Number.isFinite(scheduledFor.getTime())) {
    throw new Error('scheduledTime must be a valid Unix timestamp in milliseconds');
  }
  if (event.cron !== COLLECT_CRON) throw new Error('Unrecognized Cron Trigger: ' + event.cron);
  if (
    scheduledFor.getUTCSeconds() !== 0 ||
    scheduledFor.getUTCMilliseconds() !== 0 ||
    (scheduledFor.getUTCMinutes() !== 0 && scheduledFor.getUTCMinutes() !== 30)
  ) {
    throw new Error('collect Cron Trigger received a non-slot scheduledTime');
  }
  return scheduledFor.toISOString();
}

export function isStagingDispatchEnabled(
  env: Pick<SchedulerEnv, 'SCHEDULER_MODE' | 'STAGING_COLLECTION_ENABLED'>
): boolean {
  return env.SCHEDULER_MODE === 'dispatch' && env.STAGING_COLLECTION_ENABLED === 'true';
}

export function isProductionDispatchEnabled(
  env: Pick<SchedulerEnv, 'SCHEDULER_MODE' | 'PRODUCTION_COLLECTION_ENABLED'>
): boolean {
  return env.SCHEDULER_MODE === 'dispatch' && env.PRODUCTION_COLLECTION_ENABLED === 'true';
}

export function isT2RoutingEnabled(
  env: Pick<SchedulerEnv, 'SCHEDULER_MODE' | 'T2_ROUTING_ENABLED'>
): boolean {
  return env.SCHEDULER_MODE === 'dispatch' && env.T2_ROUTING_ENABLED === 'true';
}

export function routeHourlyWorkflows(event: ScheduledEvent): T2Route[] {
  if (event.cron !== HOURLY_ROUTER_CRON) {
    throw new Error('Unrecognized hourly router Cron Trigger: ' + event.cron);
  }
  const scheduledFor = new Date(event.scheduledTime);
  if (
    !Number.isFinite(scheduledFor.getTime()) ||
    scheduledFor.getUTCMinutes() !== 7 ||
    scheduledFor.getUTCSeconds() !== 0 ||
    scheduledFor.getUTCMilliseconds() !== 0
  ) {
    throw new Error('hourly router Cron Trigger received a non-slot scheduledTime');
  }
  const hour = scheduledFor.getUTCHours();
  const iso = scheduledFor.toISOString();
  return (Object.entries(T2_WORKFLOW_CADENCE) as [T2Workflow, number][])
    .filter(([, everyHours]) => hour % everyHours === 0)
    .map(([workflow]) => ({ workflow, scheduledFor: iso }));
}

export async function dispatchT2Workflow(
  env: SchedulerEnv,
  route: T2Route,
  fetcher: typeof fetch | undefined = undefined
): Promise<void> {
  if (!isT2RoutingEnabled(env)) throw new Error('T2 workflow dispatch is disabled');
  await dispatchWorkflowInputs(env, route.workflow, { scheduled_for: route.scheduledFor }, fetcher);
}

export async function dispatchCollectWorkflow(
  env: SchedulerEnv,
  scheduledFor: string,
  target: 'staging' | 'production',
  fetcher: typeof fetch | undefined = undefined
): Promise<void> {
  if (target === 'staging' && !isStagingDispatchEnabled(env)) {
    throw new Error('Staging collect dispatch is disabled');
  }
  if (target === 'production' && !isProductionDispatchEnabled(env)) {
    throw new Error('Production collect dispatch is disabled');
  }
  await dispatchWorkflowInputs(
    env,
    COLLECT_WORKFLOW,
    {
      target,
      scheduled_for: scheduledFor,
      activate_production: target === 'production' ? 'true' : 'false',
    },
    fetcher
  );
}

async function dispatchWorkflowInputs(
  env: SchedulerEnv,
  workflow: string,
  inputs: Record<string, string>,
  fetcher: typeof fetch | undefined
): Promise<void> {
  if (!env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is required in dispatch mode');
  if (env.GITHUB_REF !== DEFAULT_REF) {
    throw new Error('Scheduler dispatch is restricted to the default main ref');
  }
  const request = fetcher ?? globalThis.fetch;
  if (!request) throw new Error('fetch is unavailable in this runtime');
  const repository = parseRepository(env.GITHUB_REPOSITORY);
  const response = await request(
    `https://api.github.com/repos/${repository}/actions/workflows/${workflow}/dispatches`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
      },
      body: JSON.stringify({
        ref: DEFAULT_REF,
        inputs,
      }),
    }
  );
  if (response.status !== 204) {
    throw new Error(`GitHub workflow dispatch failed for ${workflow}: HTTP ${response.status}`);
  }
}

export async function scheduled(
  event: ScheduledEvent,
  env: SchedulerEnv,
  fetcher: typeof fetch | undefined = undefined
): Promise<void> {
  if (event.cron === HOURLY_ROUTER_CRON) {
    const routes = routeHourlyWorkflows(event);
    const scheduledFor = routes[0]?.scheduledFor ?? new Date(event.scheduledTime).toISOString();
    if (env.SCHEDULER_MODE !== 'dispatch' || !isT2RoutingEnabled(env)) {
      console.log(
        JSON.stringify({
          event:
            env.SCHEDULER_MODE === 'dispatch' ? 'hourly_router_disabled' : 'hourly_router_dry_run',
          cron: event.cron,
          scheduled_for: scheduledFor,
          workflows: routes.map((route) => route.workflow),
        })
      );
      return;
    }
    for (const route of routes) await dispatchT2Workflow(env, route, fetcher);
    console.log(
      JSON.stringify({
        event: 'hourly_router_dispatched',
        cron: event.cron,
        scheduled_for: scheduledFor,
        workflows: routes.map((route) => route.workflow),
      })
    );
    return;
  }

  const scheduledFor = collectScheduledFor(event);
  if (env.SCHEDULER_MODE !== 'dispatch') {
    console.log(
      JSON.stringify({
        event: 'collect_scheduler_dry_run',
        cron: event.cron,
        scheduled_for: scheduledFor,
      })
    );
    return;
  }
  if (env.STAGING_COLLECTION_ENABLED === 'true' && env.PRODUCTION_COLLECTION_ENABLED === 'true') {
    throw new Error('Enable either Staging or Production collection dispatch, not both');
  }
  const target = isProductionDispatchEnabled(env)
    ? 'production'
    : isStagingDispatchEnabled(env)
      ? 'staging'
      : null;
  if (!target) {
    console.log(
      JSON.stringify({
        event: 'collect_scheduler_disabled',
        cron: event.cron,
        scheduled_for: scheduledFor,
      })
    );
    return;
  }
  await dispatchCollectWorkflow(env, scheduledFor, target, fetcher);
  console.log(
    JSON.stringify({
      event: 'collect_dispatched',
      target,
      cron: event.cron,
      scheduled_for: scheduledFor,
    })
  );
}

function parseRepository(repository: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error('GITHUB_REPOSITORY must use owner/repository format');
  }
  return repository;
}
