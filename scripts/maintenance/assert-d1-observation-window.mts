import { pathToFileURL } from 'node:url';

export const EXPECTED_SCHEDULE_CRON = '17 13 * * *';
const SLOT_START_MINUTE_UTC = 13 * 60 + 17;
const SLOT_DURATION_MS = 60 * 60 * 1000;

export function assertD1ObservationWindow(
  eventName: string | undefined,
  eventSchedule: string | undefined,
  now: Date
): string {
  if (eventName === 'workflow_dispatch') {
    return 'workflow_dispatch read-only observation is allowed and is excluded from scheduled continuity acceptance.';
  }

  if (eventName !== 'schedule') {
    throw new Error(
      `Unsupported GitHub event "${eventName ?? '(missing)'}"; expected schedule or workflow_dispatch.`
    );
  }

  if (eventSchedule !== EXPECTED_SCHEDULE_CRON) {
    throw new Error(
      `Unexpected schedule cron "${eventSchedule ?? '(missing)'}"; expected exactly "${EXPECTED_SCHEDULE_CRON}". No D1 request was made.`
    );
  }

  const actualMs = now.getTime();
  if (!Number.isFinite(actualMs)) {
    throw new Error('Current UTC time is invalid; refusing the D1 request.');
  }

  const startMs =
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) +
    SLOT_START_MINUTE_UTC * 60 * 1000;
  const endMs = startMs + SLOT_DURATION_MS;
  const startIso = new Date(startMs).toISOString();
  const endIso = new Date(endMs).toISOString();

  if (actualMs < startMs || actualMs >= endMs) {
    throw new Error(
      `Scheduled observation is outside its UTC slot: actual ${now.toISOString()}; expected ${startIso} <= time < ${endIso}. No D1 request was made.`
    );
  }

  return `Scheduled observation admitted at ${now.toISOString()} within UTC slot ${startIso} <= time < ${endIso}.`;
}

function main(): void {
  const message = assertD1ObservationWindow(
    process.env.GITHUB_EVENT_NAME,
    process.env.D1_OBSERVATION_EVENT_SCHEDULE,
    new Date()
  );
  console.log(message);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Observation window validation failed.');
    process.exitCode = 1;
  }
}
