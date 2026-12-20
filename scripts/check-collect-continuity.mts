/* eslint-disable no-console */
import { getTursoPriceClient } from '@/lib/turso/price/client';

const SLOT_INTERVAL_MS = 30 * 60 * 1000;
const API_VERSION = '2022-11-28';

async function issueForMissingSlots(missingSlots: readonly string[]): Promise<void> {
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!token || !repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error('GitHub issue reporting requires GITHUB_TOKEN and owner/repository');
  }
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': API_VERSION,
  };
  const root = `https://api.github.com/repos/${repository}`;
  const response = await fetch(`${root}/issues?state=open&per_page=100`, { headers });
  if (!response.ok) throw new Error(`GitHub open-issue lookup failed: HTTP ${response.status}`);
  const issues = (await response.json()) as Array<{ title?: string; pull_request?: unknown }>;
  const title = 'Collect slot continuity gap';
  if (issues.some((issue) => !issue.pull_request && issue.title === title)) {
    console.warn('[collect-continuity] an open slot-gap issue already exists');
    return;
  }
  const created = await fetch(`${root}/issues`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title,
      body:
        'Two consecutive 30-minute Turso snapshot slots were absent before the current collect run:\n\n' +
        missingSlots.map((slot) => `- ${slot}`).join('\n') +
        '\n\nThe current run will continue. Reconcile the missing-slot evidence from GitHub Actions logs.',
    }),
  });
  if (!created.ok) throw new Error(`GitHub slot-gap issue creation failed: HTTP ${created.status}`);
  console.warn('[collect-continuity] opened a deduplicated issue for two missing slots');
}

async function main(): Promise<void> {
  const raw = process.env.CRON_SCHEDULED_FOR;
  const scheduledFor = raw ? new Date(raw) : null;
  if (
    !scheduledFor ||
    !Number.isFinite(scheduledFor.getTime()) ||
    !raw?.endsWith('Z') ||
    scheduledFor.getUTCSeconds() !== 0 ||
    scheduledFor.getUTCMilliseconds() !== 0 ||
    scheduledFor.getUTCMinutes() % 30 !== 0
  ) {
    throw new Error('A UTC 30-minute CRON_SCHEDULED_FOR slot is required');
  }

  const client = getTursoPriceClient();
  const scheduledMs = scheduledFor.getTime();
  const expected = [scheduledMs - SLOT_INTERVAL_MS, scheduledMs - 2 * SLOT_INTERVAL_MS];
  const present = await Promise.all(
    expected.map(async (slotMs) => {
      const result = await client.execute({
        sql: 'SELECT 1 FROM snapshot_slots WHERE slot_ms = ? LIMIT 1',
        args: [slotMs],
      });
      return result.rows.length > 0;
    })
  );
  const missing = expected.flatMap((slotMs, index) =>
    present[index] ? [] : [new Date(slotMs).toISOString()]
  );
  console.log(
    JSON.stringify({ event: 'collect_slot_continuity', scheduled_for: raw, missing_slots: missing })
  );
  if (missing.length === 2) await issueForMissingSlots(missing);
}

main().catch((error) => {
  console.error(
    '[collect-continuity] failed:',
    error instanceof Error ? error.message : String(error)
  );
  process.exitCode = 1;
});
