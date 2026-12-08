import { appendFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

const MINUTE_MS = 60_000;
const HALF_HOUR_MS = 30 * MINUTE_MS;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_SCHEDULE_DELAY_MS = 10 * MINUTE_MS;

export type StagingScheduleResolution = {
  capture: boolean;
  reason: 'inside-window' | 'outside-window';
  scheduledFor: string | null;
};

type ResolveStagingScheduleOptions = {
  eventName: string;
  eventSchedule: string;
  runCreatedAt: string;
  runStartedAt: string;
  refName: string;
  now: Date;
  startAt: string;
  endAt: string;
};

function parseUtcHalfHourBoundary(value: string, label: string): number {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(00|30):00(?:\.000)?Z$/.exec(value);
  if (!match) {
    throw new Error(`${label} must be a UTC ISO-8601 timestamp on a :00 or :30 boundary.`);
  }

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    throw new Error(`${label} is not a valid UTC timestamp.`);
  }
  const canonical = new Date(timestamp).toISOString().replace('.000Z', 'Z');
  const normalized = value.replace('.000Z', 'Z');
  if (canonical !== normalized) {
    throw new Error(`${label} is not a valid UTC timestamp.`);
  }

  return timestamp;
}

export function resolveStagingScheduleSlot({
  eventName,
  eventSchedule,
  runCreatedAt,
  runStartedAt,
  refName,
  now,
  startAt,
  endAt,
}: ResolveStagingScheduleOptions): StagingScheduleResolution {
  if (eventName !== 'schedule') {
    throw new Error('The P1 Staging scheduler accepts scheduled events only.');
  }
  if (refName !== 'main') {
    throw new Error('The P1 Staging scheduler is restricted to the default main branch.');
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error('The runner clock must be a valid timestamp.');
  }

  if (!startAt && !endAt) {
    return { capture: false, reason: 'outside-window', scheduledFor: null };
  }
  if (!startAt || !endAt) {
    throw new Error('Both P1_STAGING_W2_START_AT and P1_STAGING_W2_END_AT must be configured.');
  }

  const startMs = parseUtcHalfHourBoundary(startAt, 'P1_STAGING_W2_START_AT');
  const endMs = parseUtcHalfHourBoundary(endAt, 'P1_STAGING_W2_END_AT');
  if (endMs - startMs !== 24 * HOUR_MS) {
    throw new Error('The Staging W2 window must be exactly 24 hours (48 half-hour slots).');
  }

  let expectedMinute: number;
  let slotMinute: number;
  if (eventSchedule === '7 * * * *') {
    expectedMinute = 7;
    slotMinute = 0;
  } else if (eventSchedule === '37 * * * *') {
    expectedMinute = 37;
    slotMinute = 30;
  } else {
    throw new Error(`Unexpected scheduled event: ${eventSchedule || '(empty)'}.`);
  }

  const createdAtMs = Date.parse(runCreatedAt);
  if (!Number.isFinite(createdAtMs)) {
    throw new Error('The GitHub Actions run creation timestamp is required.');
  }
  const runStartedAtMs = Date.parse(runStartedAt);
  if (!Number.isFinite(runStartedAtMs)) {
    throw new Error('The GitHub Actions run start timestamp is required.');
  }

  const createdAtDate = new Date(createdAtMs);
  const hourStartMs = Date.UTC(
    createdAtDate.getUTCFullYear(),
    createdAtDate.getUTCMonth(),
    createdAtDate.getUTCDate(),
    createdAtDate.getUTCHours()
  );
  let tickMs = hourStartMs + expectedMinute * MINUTE_MS;
  if (tickMs > createdAtMs) tickMs -= HOUR_MS;

  const eventDelayMs = createdAtMs - tickMs;
  if (eventDelayMs < 0 || eventDelayMs > MAX_SCHEDULE_DELAY_MS) {
    throw new Error(
      'The GitHub schedule event was created more than 10 minutes late; refusing a backfilled capture.'
    );
  }
  const runStartDelayMs = runStartedAtMs - tickMs;
  if (runStartDelayMs < eventDelayMs || runStartDelayMs > MAX_SCHEDULE_DELAY_MS) {
    throw new Error(
      'The GitHub runner started more than 10 minutes after the schedule tick; refusing a backfilled capture.'
    );
  }
  const runnerDelayMs = now.getTime() - tickMs;
  if (runnerDelayMs < runStartDelayMs || runnerDelayMs > MAX_SCHEDULE_DELAY_MS) {
    throw new Error(
      'The scheduler exceeded the 10-minute slot window; refusing a backfilled capture.'
    );
  }

  const slotStartMs = tickMs - expectedMinute * MINUTE_MS + slotMinute * MINUTE_MS;
  const scheduledFor = new Date(slotStartMs).toISOString();
  const capture = slotStartMs >= startMs && slotStartMs < endMs;

  return {
    capture,
    reason: capture ? 'inside-window' : 'outside-window',
    scheduledFor: capture ? scheduledFor : null,
  };
}

function runFromEnvironment(): void {
  const result = resolveStagingScheduleSlot({
    eventName: process.env.GITHUB_EVENT_NAME ?? '',
    eventSchedule: process.env.GITHUB_EVENT_SCHEDULE ?? '',
    runCreatedAt: process.env.GITHUB_RUN_CREATED_AT ?? '',
    runStartedAt: process.env.GITHUB_RUN_STARTED_AT ?? '',
    refName: process.env.GITHUB_REF_NAME ?? '',
    now: new Date(),
    startAt: process.env.P1_STAGING_W2_START_AT ?? '',
    endAt: process.env.P1_STAGING_W2_END_AT ?? '',
  });

  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) throw new Error('GITHUB_OUTPUT is required.');

  appendFileSync(
    outputPath,
    `capture=${result.capture}\nreason=${result.reason}\nscheduled_for=${result.scheduledFor ?? ''}\n`
  );
  if (!result.capture) {
    console.log(
      '::notice title=Staging W2 slot skipped::The scheduled slot is outside the configured 24-hour window.'
    );
  }
}

if (process.argv[1] && pathToFileURL(resolvePath(process.argv[1])).href === import.meta.url) {
  runFromEnvironment();
}
