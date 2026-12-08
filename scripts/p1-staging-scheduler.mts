import { readFile } from 'node:fs/promises';

const SCHEDULE = '7,37 * * * *';
const TARGET_WORKFLOW = 'snapshot-collect.yml';
const SCHEDULER_WORKFLOW = 'p1-staging-scheduler.yml';
const MAIN_REF = 'main';
const MAX_EVENT_LAG_MS = 10 * 60 * 1000;
const MAX_QUEUE_DELAY_MS = 10 * 60 * 1000;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const API_VERSION = '2022-11-28';

interface WorkflowRun {
  created_at: string;
  event: string;
  head_branch: string;
  path: string;
  run_started_at: string | null;
  status: string;
}

interface SchedulerConfig {
  apiUrl: string;
  repository: string;
  token: string;
}

async function main(): Promise<void> {
  const env = process.env;
  const token = requiredEnv(env.GH_TOKEN, 'GH_TOKEN');
  const repository = requiredEnv(env.GITHUB_REPOSITORY, 'GITHUB_REPOSITORY');
  const ref = requiredEnv(env.GITHUB_REF, 'GITHUB_REF');
  const runId = requiredEnv(env.GITHUB_RUN_ID, 'GITHUB_RUN_ID');
  const runAttempt = requiredEnv(env.GITHUB_RUN_ATTEMPT, 'GITHUB_RUN_ATTEMPT');
  const apiUrl = env.GITHUB_API_URL ?? 'https://api.github.com';
  const eventPath = requiredEnv(env.GITHUB_EVENT_PATH, 'GITHUB_EVENT_PATH');
  const config = { apiUrl, repository: parseRepository(repository), token };

  if (ref !== `refs/heads/${MAIN_REF}`) {
    throw new Error('The Staging scheduler is restricted to the default main branch.');
  }
  if (runAttempt !== '1') {
    console.log('Skipping a rerun to avoid dispatching the same observation slot twice.');
    return;
  }

  const event = parseJsonObject(await readFile(eventPath, 'utf8'), 'workflow event');
  if (event.schedule !== SCHEDULE) {
    throw new Error('The scheduler received an unexpected event or Cron expression.');
  }

  const run = await getWorkflowRun(config, runId);
  validateCurrentRun(run);

  const startAt = parseUtcTimestamp(
    requiredEnv(env.P1_STAGING_W2_START_AT, 'P1_STAGING_W2_START_AT')
  );
  const endAt = parseUtcTimestamp(requiredEnv(env.P1_STAGING_W2_END_AT, 'P1_STAGING_W2_END_AT'));
  if (endAt.getTime() - startAt.getTime() !== WINDOW_MS) {
    throw new Error('The configured W2 window must be exactly 24 hours.');
  }
  if (startAt.getUTCMinutes() % 30 !== 0 || endAt.getUTCMinutes() % 30 !== 0) {
    throw new Error('The W2 start and end must be on UTC half-hour boundaries.');
  }
  if (startAt.getUTCSeconds() !== 0 || startAt.getUTCMilliseconds() !== 0) {
    throw new Error('The W2 start must be on a UTC half-hour boundary.');
  }

  const slot = scheduledSlot(run.created_at, run.run_started_at);
  const slotIso = slot.toISOString();
  const now = Date.now();

  if (now >= endAt.getTime() || slot.getTime() >= endAt.getTime()) {
    await disableScheduler(config);
    console.log(`W2 window ended; disabled ${SCHEDULER_WORKFLOW}.`);
    return;
  }
  if (slot.getTime() < startAt.getTime()) {
    console.log(`Before the configured W2 window; no dispatch for ${slotIso}.`);
    return;
  }

  await dispatchStagingCollector(config, slotIso);
  console.log(`Dispatched Staging-only collector for ${slotIso}.`);
}

function scheduledSlot(createdAtRaw: string, startedAtRaw: string | null): Date {
  const createdAt = parseTimestamp(createdAtRaw, 'workflow created_at');
  const startedAt = parseTimestamp(startedAtRaw, 'workflow run_started_at');
  const minute = createdAt.getUTCMinutes();
  let tickMinute: 7 | 37;
  let hourOffset = 0;

  if (minute >= 37) tickMinute = 37;
  else if (minute >= 7) tickMinute = 7;
  else {
    tickMinute = 37;
    hourOffset = -1;
  }

  const tick = new Date(
    Date.UTC(
      createdAt.getUTCFullYear(),
      createdAt.getUTCMonth(),
      createdAt.getUTCDate(),
      createdAt.getUTCHours() + hourOffset,
      tickMinute
    )
  );
  const eventLag = createdAt.getTime() - tick.getTime();
  const queueDelay = startedAt.getTime() - createdAt.getTime();
  if (eventLag < 0 || eventLag > MAX_EVENT_LAG_MS) {
    throw new Error('GitHub created this scheduled run too late; refusing a stale slot.');
  }
  if (queueDelay < 0 || queueDelay > MAX_QUEUE_DELAY_MS) {
    throw new Error('GitHub queued this scheduled run too long; refusing a stale slot.');
  }

  const slotMinute = tickMinute === 7 ? 0 : 30;
  const slot = new Date(tick);
  slot.setUTCMinutes(slotMinute, 0, 0);
  return slot;
}

async function getWorkflowRun(config: SchedulerConfig, runId: string): Promise<WorkflowRun> {
  const value = await githubJson(
    config,
    `/repos/${config.repository}/actions/runs/${encodeURIComponent(runId)}`,
    { method: 'GET' }
  );
  if (!isRecord(value)) throw new Error('GitHub returned an invalid workflow run response.');
  return {
    created_at: requireString(value.created_at, 'workflow created_at'),
    event: requireString(value.event, 'workflow event'),
    head_branch: requireString(value.head_branch, 'workflow head_branch'),
    path: requireString(value.path, 'workflow path'),
    run_started_at:
      value.run_started_at === null
        ? null
        : requireString(value.run_started_at, 'workflow run_started_at'),
    status: requireString(value.status, 'workflow status'),
  };
}

function validateCurrentRun(run: WorkflowRun): void {
  if (run.event !== 'schedule' || run.head_branch !== MAIN_REF || run.status !== 'in_progress') {
    throw new Error('The current run is not an active scheduled run on main.');
  }
  const workflowPath = `.github/workflows/${SCHEDULER_WORKFLOW}`;
  if (!run.path.split('@', 1)[0].endsWith(workflowPath)) {
    throw new Error('The current run does not match the approved scheduler workflow.');
  }
}

async function dispatchStagingCollector(
  config: SchedulerConfig,
  scheduledFor: string
): Promise<void> {
  const value = await githubJson(
    config,
    `/repos/${config.repository}/actions/workflows/${TARGET_WORKFLOW}/dispatches`,
    {
      method: 'POST',
      body: JSON.stringify({
        ref: MAIN_REF,
        inputs: {
          scheduled_for: scheduledFor,
          staging_validation: 'true',
          turso_only_manual_validation: 'true',
        },
      }),
    }
  );
  if (value !== undefined) throw new Error('GitHub returned an unexpected dispatch response.');
}

async function disableScheduler(config: SchedulerConfig): Promise<void> {
  const response = await githubRequest(
    config,
    `/repos/${config.repository}/actions/workflows/${SCHEDULER_WORKFLOW}/disable`,
    { method: 'PUT' }
  );
  if (response.status !== 204) {
    throw new Error(`GitHub could not disable the expired scheduler (HTTP ${response.status}).`);
  }
}

async function githubJson(
  config: SchedulerConfig,
  path: string,
  init: RequestInit
): Promise<unknown> {
  const response = await githubRequest(config, path, init);
  if (!response.ok) {
    throw new Error(`GitHub API request failed (HTTP ${response.status}).`);
  }
  if (response.status === 204) return undefined;
  try {
    return await response.json();
  } catch {
    throw new Error('GitHub returned invalid JSON.');
  }
}

async function githubRequest(
  config: SchedulerConfig,
  path: string,
  init: RequestInit
): Promise<Response> {
  return fetch(`${config.apiUrl}${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': API_VERSION,
      ...init.headers,
    },
  });
}

function parseUtcTimestamp(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new Error('W2 timestamps must use canonical UTC ISO-8601 format.');
  }
  const timestamp = parseTimestamp(value, 'W2 window timestamp');
  if (timestamp.toISOString() !== value)
    throw new Error('W2 timestamp is not a canonical UTC date.');
  return timestamp;
}

function parseTimestamp(value: string | null, label: string): Date {
  if (typeof value !== 'string') throw new Error(`${label} is missing.`);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`${label} is invalid.`);
  return date;
}

function parseJsonObject(value: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
  if (!isRecord(parsed)) throw new Error(`${label} must be an object.`);
  return parsed;
}

function parseRepository(value: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
    throw new Error('GITHUB_REPOSITORY must use owner/repository format.');
  }
  return value;
}

function requiredEnv(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} is missing.`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message.slice(0, 300) : 'Unknown scheduler error.';
  console.error(`::error::${message}`);
  process.exitCode = 1;
});
