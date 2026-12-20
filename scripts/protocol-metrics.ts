/* eslint-disable no-console */
/**
 * Protocol metrics sync runner.
 *
 * Runs the risk-parameter job on GitHub Actions.
 * Other collection modes have been retired.
 *
 * Legacy mode requires the existing database configuration. Explicit --d1
 * requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.
 */
import { ProtocolRiskD1Http } from './lib/protocolRiskD1Http.mjs';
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

  const d1 = process.argv.slice(2).includes('--d1')
    ? new ProtocolRiskD1Http(
        process.env.CLOUDFLARE_ACCOUNT_ID ?? '',
        process.env.CLOUDFLARE_API_TOKEN ?? ''
      )
    : undefined;
  const { status, body } = await runProtocolMetrics(mode, d1 ? { riskD1: d1 } : {});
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
