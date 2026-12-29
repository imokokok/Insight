/* eslint-disable no-console */
/**
 * Publish the forward-only D1 feed registry from the reviewed reserve-plan
 * feed set: exact Chainlink AggregatorV3 proxies on six EVM chains plus exact
 * Pyth Core feed IDs on Solana mainnet and HyperEVM. Every active row carries
 * an on-chain feed identity and a fresh price observation; providers without
 * verified evidence are recorded as omitted rather than inferred from tickers.
 *
 * Run locally:
 *   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_D1_API_TOKEN=... \
 *     node --import tsx scripts/publish-forward-only-feed-registry.ts
 */
import { resolveReputationD1Binding } from '@/lib/d1/reputationRepository';
import type { ForwardOnlyD1Database } from '@/lib/d1/forwardOnlyFeedRegistryPublisher';
import { publishReviewedFeedRegistry } from '@/lib/oracles/services/feedDiscovery/publishReviewedFeedRegistry';

export async function main(): Promise<void> {
  const binding = await resolveReputationD1Binding();
  const database = binding as unknown as ForwardOnlyD1Database;
  if (
    typeof database.withSession !== 'function' ||
    typeof database.batch !== 'function' ||
    typeof database.prepare('SELECT 1').first !== 'function'
  ) {
    throw new Error('REPUTATION_D1_REGISTRY_BINDING_UNAVAILABLE');
  }
  const receipt = await publishReviewedFeedRegistry(database);
  console.log(
    JSON.stringify({
      event: 'forward_only_feed_registry_published',
      run_id: receipt.runId,
      version: receipt.version,
      row_count: receipt.rowCount,
      excluded_count: receipt.excludedCount,
      provider_count: receipt.providerCount,
      source_snapshot_sha256: receipt.sourceSnapshotSha256,
      canonical_rows_sha256: receipt.canonicalRowsSha256,
      activated: receipt.activated,
      idempotent_replay: receipt.idempotentReplay,
      hourly_written: receipt.hourlyWritten,
      observations_inserted: receipt.observationsInserted,
      observations_replayed: receipt.observationsReplayed,
    })
  );
}

main().catch((error) => {
  console.error(
    '[publish-forward-only-feed-registry] failed:',
    error instanceof Error ? error.message : String(error)
  );
  process.exitCode = 1;
});
