import {
  getOracleWatchSignal,
  type OracleWatchResult,
} from '@/lib/api/services/oracleWatchService';
import { extractBaseSymbol } from '@/lib/oracles/utils/oracleDataUtils';
import { createServiceRoleClient } from '@/lib/supabase/server';
import {
  appendFeedHealthSnapshotsOnTurso,
  readTursoFeedHealthMode,
} from '@/lib/turso/ops/feedHealthRepository';
import { mapWithConcurrency } from '@/lib/utils/concurrency';
import { createLogger } from '@/lib/utils/logger';

import {
  FEED_HEALTH_GLOBAL_SYMBOLS,
  FEED_HEALTH_CHAIN_TARGETS,
  type FeedHealthTarget,
} from './feedHealthUniverse';
import { isUnboundP1AssetSymbol } from './feedReserveSymbols';

const logger = createLogger('feed-health-collector');

export type { FeedHealthTarget } from './feedHealthUniverse';

export interface FeedHealthProviderCoverage {
  provider: string;
  success: number;
  error: number;
  unsupported: number;
  stale: number;
  outlier: number;
}

export interface FeedHealthCollectionSummary {
  attempted: number;
  evaluated: number;
  failed: number;
  quorumSatisfied: number;
  quorumMissing: number;
  collected: number;
  providerCoverage: FeedHealthProviderCoverage[];
}

/**
 * Every target the collector evaluates on each pass: the global spine plus
 * chain-specific targets that feed-health and ML consume.
 *
 * The global rows answer "is this asset healthy across every feed we see"; the
 * per-chain rows answer "is it healthy on the chain my strategy runs on" —
 * which is a different question when one chain's feed is the broken one.
 */
export const FEED_HEALTH_TARGETS: FeedHealthTarget[] = [
  ...FEED_HEALTH_GLOBAL_SYMBOLS.map((symbol) => ({ symbol })),
  ...FEED_HEALTH_CHAIN_TARGETS.map((t) => ({ symbol: t.symbol, chain: t.chain })),
];

/** Serialization bound for the fan-out across targets (mirrors reputation cron
 *  to avoid tripping upstream rate limits). */
const COLLECT_CONCURRENCY = 6;

export interface FeedHealthSnapshotRow {
  symbol: string;
  chain: string | null;
  evaluated_at: string;
  verdict: string;
  recommendation: string;
  reason: string;
  max_deviation_pct: number | null;
  agreement: number;
  participant_count: number;
  outlier_count: number;
  stale_count: number;
  consensus_price: number | null;
  ml_risk_score: number | null;
  ml_risk_level: string | null;
  avg_reputation: number | null;
  min_reputation: number | null;
  quorum_satisfied: boolean | null;
  trust_score: number | null;
  trust_level: string | null;
}

/** Map an Oracle Watch signal onto the feed_health_snapshots row shape. */
export function buildFeedHealthSnapshotRow(
  signal: OracleWatchResult,
  evaluatedAt = signal.evaluatedAt
): FeedHealthSnapshotRow {
  return {
    symbol: signal.symbol,
    chain: signal.chain,
    evaluated_at: evaluatedAt,
    verdict: signal.verdict,
    recommendation: signal.recommendation,
    reason: signal.reason,
    max_deviation_pct: signal.maxDeviationPct,
    agreement: signal.agreement,
    participant_count: signal.participantCount,
    outlier_count: signal.outlierCount,
    stale_count: signal.staleCount,
    consensus_price: signal.consensusPrice,
    ml_risk_score: signal.mlRiskScore,
    ml_risk_level: signal.mlRiskLevel,
    avg_reputation: signal.avgReputation,
    min_reputation: signal.minReputation,
    quorum_satisfied: signal.quorumSatisfied ?? null,
    trust_score: typeof signal.trustScore === 'number' ? signal.trustScore : null,
    trust_level: signal.trustLevel ?? null,
  };
}

/** Collect signals for all targets and append them to feed_health_snapshots. */
export async function collectFeedHealthSnapshots(
  targets: FeedHealthTarget[] = FEED_HEALTH_TARGETS
): Promise<FeedHealthCollectionSummary> {
  // P1 targets need a market-specific identity and consumer binding before
  // collection. The shared ML universe remains unchanged.
  const eligibleTargets = targets.filter(
    (target) => !isUnboundP1AssetSymbol(extractBaseSymbol(target.symbol))
  );
  const signals = await mapWithConcurrency(eligibleTargets, COLLECT_CONCURRENCY, async (target) => {
    try {
      return await getOracleWatchSignal(target.symbol, target.chain);
    } catch (error) {
      logger.warn('Feed-health collection failed for target', {
        symbol: target.symbol,
        chain: target.chain ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  });

  const rows = signals
    .filter((s): s is OracleWatchResult => s !== null)
    .map((s) => buildFeedHealthSnapshotRow(s));
  const evaluations = signals.filter((signal): signal is OracleWatchResult => signal !== null);
  const providerCoverage = new Map<string, FeedHealthProviderCoverage>();
  for (const signal of evaluations) {
    for (const provider of signal.providers) {
      const entry = providerCoverage.get(provider.provider) ?? {
        provider: provider.provider,
        success: 0,
        error: 0,
        unsupported: 0,
        stale: 0,
        outlier: 0,
      };
      if (provider.status === 'success') entry.success += 1;
      else if (provider.status === 'error') entry.error += 1;
      else entry.unsupported += 1;
      if (provider.isStale) entry.stale += 1;
      if (provider.isOutlier) entry.outlier += 1;
      providerCoverage.set(provider.provider, entry);
    }
  }
  const summary = (collected: number): FeedHealthCollectionSummary => ({
    attempted: eligibleTargets.length,
    evaluated: evaluations.length,
    failed: eligibleTargets.length - evaluations.length,
    quorumSatisfied: evaluations.filter((signal) => signal.quorumSatisfied).length,
    quorumMissing: evaluations.filter((signal) => !signal.quorumSatisfied).length,
    collected,
    providerCoverage: [...providerCoverage.values()].sort((a, b) =>
      a.provider.localeCompare(b.provider)
    ),
  });
  if (rows.length === 0) return summary(0);

  if (readTursoFeedHealthMode() === 'turso') {
    // Egress-retired end state: feed-health snapshots append to the Turso Ops
    // data plane, so Supabase egress never gates the hourly cadence.
    const written = await appendFeedHealthSnapshotsOnTurso(
      rows.map((row) => ({
        symbol: row.symbol,
        chain: row.chain,
        evaluatedAt: row.evaluated_at,
        verdict: row.verdict,
        recommendation: row.recommendation,
        reason: row.reason,
        maxDeviationPct: row.max_deviation_pct,
        agreement: row.agreement,
        participantCount: row.participant_count,
        outlierCount: row.outlier_count,
        staleCount: row.stale_count,
        consensusPrice: row.consensus_price,
        mlRiskScore: row.ml_risk_score,
        mlRiskLevel: row.ml_risk_level,
        avgReputation: row.avg_reputation,
        minReputation: row.min_reputation,
        quorumSatisfied: row.quorum_satisfied,
        trustScore: row.trust_score,
        trustLevel: row.trust_level,
      }))
    );
    logger.info(`Feed health collected ${written} snapshots (Turso)`);
    return summary(written);
  }

  const supabase = createServiceRoleClient();
  const { error } = await supabase.from('feed_health_snapshots').insert(rows);
  if (error) {
    throw new Error(`Failed to insert ${rows.length} feed_health_snapshots rows: ${error.message}`);
  }

  logger.info(`Feed health collected ${rows.length} snapshots`);
  return summary(rows.length);
}
