/**
 * Frozen Oracle Watch EIP-712 schema constants retained only so the immutable
 * Oracle Registry protocol release can describe previously issued receipts.
 * This module does not create, sign, or verify Oracle Watch attestations.
 */

export const WATCH_SCHEMA_VERSION = 1;
export const WATCH_SCHEMA_VERSION_V2 = 2;
/** Schema version new receipts are signed with. */
export const CURRENT_WATCH_SCHEMA_VERSION = WATCH_SCHEMA_VERSION_V2;

/**
 * How long a watch attestation is considered meaningful. Mirrors the pre-trade
 * window: the signal is live and re-evaluated continuously, so a receipt is a
 * statement about a moment, not a subscription.
 */
export const WATCH_VALID_FOR_SECONDS = 600;

/** Independence/coverage floor the quorum flag is judged against (QUORUM_MIN). */
export const WATCH_REQUIRED_PARTICIPANT_COUNT = 3;

/** Independence floor: distinct NON-DERIVED operator groups required
 *  (INDEPENDENCE_MIN in oracleWatchService). Signed alongside the observed
 *  count so a receipt is self-contained — a holder can check the independence
 *  gate without our source code. */
export const WATCH_REQUIRED_SOURCE_GROUP_COUNT = 2;

/** EIP-712 domain. Distinct `name` from the pre-trade domain so the two can
 *  never be replayed across surfaces. chainId=1 is a separator only. */
export const WATCH_DOMAIN = {
  name: 'Insight Oracle Watch',
  version: '1',
  chainId: 1,
} as const;

export const WATCH_PRIMARY_TYPE = 'OracleWatchCheck';

/**
 * v1 type layout — FROZEN. Reordering or editing these fields changes every
 * v1 UID, which would invalidate receipts already in counterparties' hands.
 * Kept exclusively so historical v1 receipts keep verifying.
 *
 * Field order is fixed — reordering changes every UID and is a schema bump.
 */
export const WATCH_TYPES = {
  OracleWatchCheck: [
    { name: 'symbol', type: 'string' },
    { name: 'subjectChainId', type: 'uint256' },
    { name: 'verdict', type: 'string' },
    { name: 'recommendation', type: 'string' },
    { name: 'reason', type: 'string' },
    { name: 'trustScore', type: 'uint256' },
    { name: 'trustLevel', type: 'string' },
    { name: 'consensusPrice', type: 'uint256' },
    { name: 'maxDeviationBps', type: 'uint256' },
    { name: 'agreementBps', type: 'uint256' },
    { name: 'participantCount', type: 'uint256' },
    { name: 'requiredParticipantCount', type: 'uint256' },
    { name: 'quorumSatisfied', type: 'bool' },
    { name: 'outlierCount', type: 'uint256' },
    { name: 'staleCount', type: 'uint256' },
    { name: 'mlRiskBps', type: 'uint256' },
    { name: 'avgReputationBps', type: 'uint256' },
    { name: 'providerObservationsHash', type: 'bytes32' },
    { name: 'requestHash', type: 'bytes32' },
    { name: 'evaluatedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;

/**
 * v2 type layout — adds the independence gate and the reason codes to the
 * signed surface.
 *
 * Three fields are new relative to v1:
 *   - `sourceGroupCount` + `requiredSourceGroupCount` + `independenceSatisfied`:
 *     the independence gate, self-verifying. Without them a holder cannot tell
 *     whether "quorum satisfied" means three independent operators or three
 *     wrappers of one operator — the exact failure pre-trade paid for in v2.1.
 *   - `reasonCodesHash`: binds the composable reason-code set (NO_COVERAGE /
 *     INSUFFICIENT_QUORUM / INSUFFICIENT_INDEPENDENCE / MAX_DEVIATION /
 *     LOW_AGREEMENT / OUTLIER_PRESENT / STALE_DATA / ML_FORWARD_RISK_HIGH) so a
 *     "pause when DANGER" policy can be explained and audited after the fact.
 *
 * v1's field order and names are preserved verbatim inside v2; the new fields
 * are inserted after `quorumSatisfied` (grouping the gates together) and after
 * `providerObservationsHash` (grouping the evidence hashes together).
 */
export const WATCH_TYPES_V2 = {
  OracleWatchCheck: [
    { name: 'symbol', type: 'string' },
    { name: 'subjectChainId', type: 'uint256' },
    { name: 'verdict', type: 'string' },
    { name: 'recommendation', type: 'string' },
    { name: 'reason', type: 'string' },
    { name: 'trustScore', type: 'uint256' },
    { name: 'trustLevel', type: 'string' },
    { name: 'consensusPrice', type: 'uint256' },
    { name: 'maxDeviationBps', type: 'uint256' },
    { name: 'agreementBps', type: 'uint256' },
    { name: 'participantCount', type: 'uint256' },
    { name: 'requiredParticipantCount', type: 'uint256' },
    { name: 'quorumSatisfied', type: 'bool' },
    { name: 'sourceGroupCount', type: 'uint256' },
    { name: 'requiredSourceGroupCount', type: 'uint256' },
    { name: 'independenceSatisfied', type: 'bool' },
    { name: 'outlierCount', type: 'uint256' },
    { name: 'staleCount', type: 'uint256' },
    { name: 'mlRiskBps', type: 'uint256' },
    { name: 'avgReputationBps', type: 'uint256' },
    { name: 'providerObservationsHash', type: 'bytes32' },
    { name: 'reasonCodesHash', type: 'bytes32' },
    { name: 'requestHash', type: 'bytes32' },
    { name: 'evaluatedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;
