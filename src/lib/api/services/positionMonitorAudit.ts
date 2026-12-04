/**
 * @fileoverview Position Lifecycle monitor audit log.
 *
 * `feed_health_snapshots` may provide historical coverage, while this module
 * records each position-monitor judgment returned to a caller.
 *
 * Deliberately lean: the full EIP-712 payload is recoverable by re-verifying
 * `uid`, so we store the gates and the verdict — enough to reconstruct WHY —
 * and not complete signed blobs, which would turn a hot path into a storage
 * problem.
 *
 * Issuance is conditional on this row being committed. A failed write must
 * prevent a signal or attestation from being returned as a successful check.
 */

import type { PulseAttestation } from '@/lib/attestations/pulseAttestation';
import { createLogger, normalizeError } from '@/lib/utils/logger';

import type { OracleWatchResult } from './oracleWatchService';

const logger = createLogger('position-monitor-audit');

/** Which surface issued the judgment. Drives usage-evidence reporting. */
export type PositionMonitorCheckSource = 'rest' | 'mcp';

export interface PositionMonitorAuditMeta {
  source: PositionMonitorCheckSource;
  /** API key that made the call, when known. Null for keyless calls. */
  apiKeyId?: string | null;
  latencyMs?: number;
  /** Resolved chain id the receipt is bound to, when the caller computed it. */
  subjectChainId?: number;
  /** Monitored window the judgment was issued inside, when one paid for it. */
  monitorId?: string | null;
}

/**
 * Persist one position monitor judgment before issuing it to a caller.
 */
export async function recordPositionMonitorCheck(
  signal: OracleWatchResult,
  attestation: PulseAttestation | null,
  meta: PositionMonitorAuditMeta
): Promise<void> {
  try {
    const { createServiceRoleClient } = await import('@/lib/supabase/server');
    const client = createServiceRoleClient();

    const { error } = await client.from('oracle_watch_checks').insert({
      uid: attestation?.uid ?? null,
      attested: attestation !== null,
      attester: attestation?.attester ?? null,
      schema_version: attestation?.schemaVersion ?? 1,
      valid_until: attestation ? new Date(attestation.validUntil * 1000).toISOString() : null,

      symbol: signal.symbol,
      chain: signal.chain,
      subject_chain_id: meta.subjectChainId ?? null,

      verdict: signal.verdict,
      recommendation: signal.recommendation,
      reason: signal.reason,
      reason_codes: signal.reasonCodes,

      participant_count: signal.participantCount,
      required_participant_count: signal.requiredParticipantCount,
      quorum_satisfied: signal.quorumSatisfied,
      source_group_count: signal.sourceGroupCount,
      required_source_group_count: signal.requiredSourceGroupCount,
      independence_satisfied: signal.independenceSatisfied,

      max_deviation_pct: signal.maxDeviationPct,
      agreement: signal.agreement,
      outlier_count: signal.outlierCount,
      stale_count: signal.staleCount,
      consensus_price: signal.consensusPrice,
      trust_score: signal.trustScore,
      trust_level: signal.trustLevel,
      ml_risk_score: signal.mlRiskScore,
      ml_risk_level: signal.mlRiskLevel,

      source: meta.source,
      api_key_id: meta.apiKeyId ?? null,
      window_id: meta.monitorId ?? null,
      latency_ms: meta.latencyMs ?? null,
    });

    if (error) throw error;
  } catch (error) {
    logger.warn('Position monitor audit threw', {
      symbol: signal.symbol,
      error: normalizeError(error),
    });
    throw new Error('Position monitor audit persistence failed', { cause: error });
  }
}
