/* eslint-disable no-console */
import { customerEligibleMarketReferenceVenues } from '@/lib/dataRights/evidenceRights';
import {
  collectMarketReference,
  MARKET_REFERENCE_CORE_SYMBOLS,
  MARKET_REFERENCE_SYMBOLS,
} from '@/lib/marketReference/collector';
import { writeMarketReferenceRows } from '@/lib/d1/marketReferenceRepository';
import { MarketReferenceD1Http } from './lib/marketReferenceD1Http.mjs';

// The schedule expression identifies the intended slot even if a runner queues.
// Manual runs deliberately use the full existing universe.
const SLOTS = new Set(['3 * * * *', '18 * * * *', '33 * * * *', '48 * * * *']);

async function main(): Promise<void> {
  if (!process.argv.includes('--d1')) throw new Error('Explicit --d1 required');
  if (process.env.GITHUB_REF !== 'refs/heads/main')
    throw new Error('Production collection requires main');
  const event = process.env.GITHUB_EVENT_NAME;
  const slot = process.env.MARKET_REFERENCE_SCHEDULE;
  if (event !== 'workflow_dispatch' && (event !== 'schedule' || !slot || !SLOTS.has(slot))) {
    throw new Error('Unrecognized market-reference schedule');
  }
  const eligible = customerEligibleMarketReferenceVenues();
  if (eligible.length === 0) {
    console.log('[collect-market-reference-d1] skipped: no eligible source');
    return;
  }
  const db = new MarketReferenceD1Http(
    process.env.CLOUDFLARE_ACCOUNT_ID ?? '',
    process.env.CLOUDFLARE_API_TOKEN ?? ''
  );
  const symbols =
    event === 'workflow_dispatch' || slot === '3 * * * *'
      ? MARKET_REFERENCE_SYMBOLS
      : MARKET_REFERENCE_CORE_SYMBOLS;
  const snapshot = new Date();
  const { rows, summary } = await collectMarketReference(snapshot, {
    symbols,
    purpose: 'customer-facing',
  });
  // Existing adapters produce at most one row per symbol and venue.
  // The HTTP bridge accepts 32 rows, covering 8 symbols x 3 existing venues.
  if (
    rows.length > 32 ||
    rows.some((row) => row.snapshot_ts !== snapshot.toISOString()) ||
    new Set(rows.map((row) => [row.snapshot_ts, row.symbol, row.quote, row.exchange].join('|')))
      .size !== rows.length
  ) {
    throw new Error('Unexpected market-reference rows');
  }
  const result = await writeMarketReferenceRows(db, rows);
  await db.verifySnapshot(rows);
  console.log(
    `[collect-market-reference-d1] submitted=${result.submitted} inserted=${result.inserted} ` +
      `covered=${summary.covered.join(',') || '(none)'} uncovered=${summary.uncovered.join(',') || '(none)'}`
  );
  if (summary.covered.length === 0) throw new Error('Market reference has no successful coverage');
}

const deadline = setTimeout(() => {
  console.error('[collect-market-reference-d1] deadline exceeded');
  process.exit(1);
}, 300_000);
deadline.unref();
main()
  .then(() => clearTimeout(deadline))
  .catch((error) => {
    clearTimeout(deadline);
    console.error(
      '[collect-market-reference-d1]',
      error instanceof Error ? error.message : 'collection failed'
    );
    process.exitCode = 1;
  });
