/* eslint-disable no-console */
/**
 * Low-frequency shared feed-health snapshot collector.
 *
 * Runs on GitHub Actions (`/.github/workflows/oracle-watch-collect.yml`, hourly)
 * — NOT inside Vercel — so it is not bound by the 60s serverless
 * timeout. Each pass evaluates the curated target list through
 * the shared cross-oracle evaluator (consensus + ML manipulation risk +
 * provider reputation) and appends one row per symbol to `feed_health_snapshots`.
 * That table supplies feed-health features to ML training and shared safety
 * assessments.
 *
 * Run locally:
 *   npx tsx --env-file=.env.local scripts/collect-oracle-watch.ts
 *
 * Requires: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (service-role, bypasses
 * RLS — same credentials the snapshot-collect/ ml-train workflows already use).
 */
import { appendFile } from 'node:fs/promises';

import { collectFeedHealthSnapshots } from '@/lib/reports/feedHealthCollector';

async function main(): Promise<void> {
  const startedAt = Date.now();
  console.log('[feed-health-collect] starting; targets from collector module…');
  const summary = await collectFeedHealthSnapshots();
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `[feed-health-collect] done in ${elapsed}s — ` +
      `targets=${summary.attempted} evaluated=${summary.evaluated} failed=${summary.failed} ` +
      `quorum=${summary.quorumSatisfied}/${summary.evaluated} persisted=${summary.collected}`
  );
  for (const provider of summary.providerCoverage) {
    console.log(
      `[feed-health-collect] provider=${provider.provider} success=${provider.success} ` +
        `error=${provider.error} unsupported=${provider.unsupported} ` +
        `stale=${provider.stale} outlier=${provider.outlier}`
    );
  }

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const providerRows = summary.providerCoverage.map((provider) => {
      const providerName = provider.provider.replace(/[|\r\n]/g, ' ').slice(0, 80);
      return `| ${providerName} | ${provider.success} | ${provider.error} | ${provider.unsupported} | ${provider.stale} | ${provider.outlier} |`;
    });
    const markdown = [
      '### Feed-health collection',
      '',
      `- Runtime: ${elapsed}s`,
      `- Targets: ${summary.evaluated}/${summary.attempted} evaluated; ${summary.failed} exceptions`,
      `- Quorum: ${summary.quorumSatisfied}/${summary.evaluated} satisfied; ${summary.quorumMissing} missing`,
      `- Persisted snapshots: ${summary.collected}`,
      '',
      '| Provider | Success | Error | Unsupported | Stale | Outlier |',
      '| --- | ---: | ---: | ---: | ---: | ---: |',
      ...(providerRows.length > 0
        ? providerRows
        : ['| (no provider observations) | 0 | 0 | 0 | 0 | 0 |']),
      '',
    ].join('\n');
    await appendFile(summaryPath, markdown, 'utf8');
  }

  if (summary.failed > 0) {
    console.warn(
      `[feed-health-collect] ${summary.failed} target(s) failed; see provider summary above`
    );
  }
}

// Hard deadline so a hung oracle client fails the GH job fast instead of
// timing out at the workflow limit. Mirrors the snapshot-collect script.
const HARD_DEADLINE_MS = Number(process.env.FEED_HEALTH_COLLECTION_DEADLINE_MS) || 8 * 60 * 1000;
const deadlineTimer = setTimeout(() => {
  console.error(
    `[feed-health-collect] hard deadline (${HARD_DEADLINE_MS}ms) exceeded — forcing exit`
  );
  process.exit(1);
}, HARD_DEADLINE_MS);
deadlineTimer.unref?.();

main()
  .then(() => {
    clearTimeout(deadlineTimer);
    const graceTimer = setTimeout(() => process.exit(0), 2000);
    graceTimer.unref?.();
  })
  .catch((error) => {
    clearTimeout(deadlineTimer);
    console.error(
      '[feed-health-collect] unhandled error:',
      error instanceof Error ? error.message : error
    );
    process.exit(1);
  });
