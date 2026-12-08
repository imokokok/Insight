export interface SchedulerEnv {
  GITHUB_REPOSITORY: string;
  GITHUB_REF: string;
  GITHUB_TOKEN?: string;
  SCHEDULER_MODE?: 'dry-run' | 'dispatch';
}

export interface ScheduledEvent {
  cron: string;
  scheduledTime: number;
}

export const COLLECT_CRON = '*/30 * * * *';
export const STAGING_REF = 'main';
export const STAGING_WORKFLOW = 'snapshot-collect.yml';

const GITHUB_API_VERSION = '2022-11-28';

export function routeWorkflows(cron: string, scheduledTime: number): string[] {
  const scheduledFor = new Date(scheduledTime);
  if (!Number.isFinite(scheduledFor.getTime())) {
    throw new Error('scheduledTime must be a valid Unix timestamp in milliseconds');
  }

  if (cron !== COLLECT_CRON) {
    throw new Error('Unrecognized Cron Trigger: ' + cron);
  }
  if (scheduledFor.getUTCMinutes() !== 0 && scheduledFor.getUTCMinutes() !== 30) {
    throw new Error('collect Cron Trigger received a non-slot scheduledTime');
  }
  return [STAGING_WORKFLOW];
}

export async function dispatchWorkflow(
  env: SchedulerEnv,
  workflowFile: string,
  scheduledFor: string,
  fetcher: typeof fetch | undefined = undefined
): Promise<void> {
  if (!env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is required in dispatch mode');
  if (workflowFile !== STAGING_WORKFLOW) {
    throw new Error('Scheduler dispatch is restricted to ' + STAGING_WORKFLOW);
  }
  if (env.GITHUB_REF !== STAGING_REF) {
    throw new Error('Scheduler dispatch is restricted to the default main ref');
  }

  const request = fetcher ?? globalThis.fetch;
  if (!request) throw new Error('fetch is unavailable in this runtime');

  const repository = parseRepository(env.GITHUB_REPOSITORY);
  const reference = env.GITHUB_REF;
  const response = await request(
    'https://api.github.com/repos/' +
      repository +
      '/actions/workflows/' +
      workflowFile +
      '/dispatches',
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + env.GITHUB_TOKEN,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
      },
      body: JSON.stringify({
        ref: reference,
        inputs: {
          scheduled_for: scheduledFor,
          staging_validation: 'true',
          turso_only_manual_validation: 'true',
        },
      }),
    }
  );

  if (response.status !== 204) {
    throw new Error(
      'GitHub workflow dispatch failed for ' + workflowFile + ': HTTP ' + response.status
    );
  }
}

export async function scheduled(event: ScheduledEvent, env: SchedulerEnv): Promise<void> {
  const scheduledFor = new Date(event.scheduledTime).toISOString();
  const workflows = routeWorkflows(event.cron, event.scheduledTime);

  if (env.SCHEDULER_MODE !== 'dispatch') {
    // Cloudflare Worker structured event for the dry-run route audit.
    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify({
        event: 'scheduler_dry_run',
        cron: event.cron,
        scheduled_for: scheduledFor,
        workflows,
      })
    );
    return;
  }

  const results = await Promise.allSettled(
    workflows.map((workflow) => dispatchWorkflow(env, workflow, scheduledFor))
  );
  const failures = results.flatMap((result, index) =>
    result.status === 'rejected'
      ? [{ workflow: workflows[index], message: safeErrorMessage(result.reason) }]
      : []
  );

  // Cloudflare Worker structured event for dispatch audit.
  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify({
      event: failures.length ? 'scheduler_dispatch_partial_failure' : 'scheduler_dispatched',
      cron: event.cron,
      scheduled_for: scheduledFor,
      dispatched: workflows.length - failures.length,
      failures,
    })
  );
  if (failures.length) throw new Error('Failed to dispatch ' + failures.length + ' workflow(s)');
}

function parseRepository(repository: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error('GITHUB_REPOSITORY must use owner/repository format');
  }
  return repository;
}

function safeErrorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message.slice(0, 200) : 'Unknown dispatch failure';
}
