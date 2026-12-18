/* eslint-disable no-console */
/**
 * Protocol metrics sync runner.
 *
 * Runs the risk-parameter job on GitHub Actions.
 * Other collection modes have been retired.
 *
 * Requires: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.
 */
import { runProtocolMetrics } from '@/app/api/cron/protocol-metrics/runner';

function parseArgs(): { mode: string } {
  const args = process.argv.slice(2);
  let mode = 'risk-params';
  for (const arg of args) {
    if (arg.startsWith('--mode=')) mode = arg.slice('--mode='.length);
  }
  return { mode };
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const { mode } = parseArgs();
  console.log(`[protocol-metrics] mode=${mode}`);

  const { status, body } = await runProtocolMetrics(mode);
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);

  if (status >= 400) {
    console.error(`[protocol-metrics] FAILED (HTTP ${status}) in ${elapsed}s:`, body);
    process.exit(1);
  }

  console.log(`[protocol-metrics] OK (HTTP ${status}) in ${elapsed}s`);
  console.log(JSON.stringify(body, null, 2));
}

main().catch((error) => {
  console.error('[protocol-metrics] unhandled error:', error);
  process.exit(1);
});
