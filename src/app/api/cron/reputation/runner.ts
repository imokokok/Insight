import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import { reputationService } from '@/lib/oracles/services/reputationService';
import { createLogger, normalizeError } from '@/lib/utils/logger';

const logger = createLogger('CronReputation');

export interface ReputationCronResult {
  status: number;
  body: Record<string, unknown>;
}

export interface ReputationCalculationOptions {
  /** Explicit dispatch slot. Runners pass this through for replay-safe history keys. */
  scheduledFor?: string;
  eventName?: string;
  githubRun?: {
    apiUrl?: string;
    repository?: string;
    runId?: string;
    token?: string;
  };
}

const REPUTATION_SCHEDULED_FOR_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
const POSTGRES_DISPATCH_SLOT_PATTERN =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?)([+-])(\d{2})(?::?(\d{2}))?$/;

/** Parse GitHub RFC3339 time and PostgreSQL timestamptz::text without local-zone fallback. */
export function normalizeReputationScheduledFor(value: string | undefined): string {
  const raw = value?.trim();
  if (!raw) throw new Error('CRON_SCHEDULED_FOR is required for scheduled reputation runs');

  const postgres = POSTGRES_DISPATCH_SLOT_PATTERN.exec(raw);
  const normalized = postgres
    ? `${postgres[1]}T${postgres[2]}${postgres[3]}${postgres[4]}:${postgres[5] ?? '00'}`
    : raw;
  const match = REPUTATION_SCHEDULED_FOR_PATTERN.exec(normalized);
  if (!match) {
    throw new Error('CRON_SCHEDULED_FOR must be a valid timestamp with an explicit timezone');
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offset = match[8];
  const offsetHour = offset === 'Z' ? 0 : Number(offset.slice(1, 3));
  const offsetMinute = offset === 'Z' ? 0 : Number(offset.slice(4, 6));
  const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > lastDayOfMonth ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 14 ||
    offsetMinute > 59 ||
    (offsetHour === 14 && offsetMinute !== 0)
  ) {
    throw new Error('CRON_SCHEDULED_FOR contains an invalid date, time, or timezone offset');
  }

  const instantMs = Date.parse(normalized);
  if (!Number.isFinite(instantMs)) {
    throw new Error('CRON_SCHEDULED_FOR is not a valid scheduled instant');
  }
  return new Date(instantMs).toISOString();
}

/** Resolve a native schedule to the stable creation instant of its workflow run. */
async function resolveGithubRunScheduledFor(
  context: NonNullable<ReputationCalculationOptions['githubRun']>
): Promise<string> {
  const apiUrl = context.apiUrl?.trim();
  const repository = context.repository?.trim();
  const runId = context.runId?.trim();
  const token = context.token?.trim();
  const repositoryParts = repository?.split('/');
  const validRepository =
    repositoryParts?.length === 2 &&
    repositoryParts.every((part) => /^[A-Za-z0-9_.-]+$/.test(part));
  const numericRunId = runId ? Number(runId) : Number.NaN;

  if (
    !apiUrl ||
    !repository ||
    !validRepository ||
    !runId ||
    !/^[1-9]\d*$/.test(runId) ||
    !Number.isSafeInteger(numericRunId) ||
    !token
  ) {
    throw new Error('GitHub schedule metadata is incomplete or invalid');
  }

  let apiBase: URL;
  try {
    apiBase = new URL(apiUrl);
  } catch {
    throw new Error('GitHub API URL is invalid');
  }
  if (apiBase.protocol !== 'https:' || apiBase.username || apiBase.password) {
    throw new Error('GitHub API URL must use HTTPS without embedded credentials');
  }

  const endpoint = new URL(
    'repos/' + repositoryParts[0] + '/' + repositoryParts[1] + '/actions/runs/' + runId,
    apiBase.toString().replace(/\/?$/, '/')
  );
  const response = await fetch(endpoint, {
    method: 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + token,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error('GitHub workflow run lookup failed with HTTP ' + response.status);
  }

  const metadata = (await response.json()) as {
    id?: unknown;
    event?: unknown;
    created_at?: unknown;
  };
  if (metadata.id !== numericRunId || metadata.event !== 'schedule') {
    throw new Error('GitHub workflow run metadata does not match the scheduled run');
  }
  if (typeof metadata.created_at !== 'string') {
    throw new Error('GitHub workflow run metadata has no creation timestamp');
  }
  return normalizeReputationScheduledFor(metadata.created_at);
}

/** Shared pipeline for the GitHub Actions runner and the manual HTTP fallback. */
export async function runReputationCalculation(
  options?: ReputationCalculationOptions
): Promise<ReputationCronResult> {
  try {
    let snapshotTime: string | undefined;
    if (options) {
      const explicitSlot = options.scheduledFor?.trim();
      if (explicitSlot) {
        snapshotTime = normalizeReputationScheduledFor(explicitSlot);
      } else if (options.eventName === 'schedule') {
        snapshotTime = await resolveGithubRunScheduledFor(options.githubRun ?? {});
      } else {
        snapshotTime = normalizeReputationScheduledFor(options.scheduledFor);
      }
    }
    const result =
      snapshotTime === undefined
        ? await reputationService.calculateAndStore()
        : await reputationService.calculateAndStore({ snapshotTime });
    logger.info(
      `Cron reputation calculation: ${result.success} success, ${result.failed} failed out of ${result.total}`
    );
    return {
      status: 200,
      body: {
        success: true,
        data: result,
        message: `Cron calculation complete: ${result.success}/${result.total} successful`,
      },
    };
  } catch (error) {
    logger.error('Cron reputation calculation failed', normalizeError(error));
    return { status: 500, body: { success: false, error: 'Calculation failed' } };
  }
}

/** Manual authenticated fallback; scheduled execution runs directly on GitHub Actions. */
export async function GET(request: Request) {
  const authResponse = verifyCronSecret(request);
  if (authResponse) return authResponse;

  const { status, body } = await runReputationCalculation();
  return NextResponse.json(body, { status });
}
