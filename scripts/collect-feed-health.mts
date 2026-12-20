/* eslint-disable no-console */
import { collectFeedHealthSnapshots } from '@/lib/reports/feedHealthCollector';

async function main(): Promise<void> {
  const raw = process.env.CRON_SCHEDULED_FOR;
  const scheduledFor = raw ? new Date(raw) : null;
  if (
    !scheduledFor ||
    !Number.isFinite(scheduledFor.getTime()) ||
    scheduledFor.getUTCSeconds() !== 0 ||
    scheduledFor.getUTCMilliseconds() !== 0 ||
    scheduledFor.getUTCMinutes() % 30 !== 0
  ) {
    throw new Error('A UTC 30-minute CRON_SCHEDULED_FOR slot is required');
  }
  if (process.env.TURSO_FEED_HEALTH_MODE !== 'turso') {
    throw new Error('TURSO_FEED_HEALTH_MODE=turso is required by collect.yml');
  }

  const result = await collectFeedHealthSnapshots();
  console.log(
    JSON.stringify({
      event: 'feed_health_collected',
      scheduled_for: scheduledFor.toISOString(),
      ...result,
    })
  );
  if (result.collected === 0) throw new Error('Feed-health collection produced no snapshots');
}

main().catch((error) => {
  console.error(
    '[collect-feed-health] failed:',
    error instanceof Error ? error.message : String(error)
  );
  process.exitCode = 1;
});
