import { hashTypedData, keccak256, toBytes, verifyTypedData, type Address, type Hex } from 'viem';

import { isValidInsightScenarioEvidenceContract } from '../../src/lib/telegram/evidence-contract.ts';
import { canonicalJsonString } from '../../src/lib/utils/canonicalJson.ts';

import { isTrustedInsightAttester } from './key-registry.ts';

export const MULTI_OUTCOME_ASSESSMENT_SCHEMA =
  'insight.multi-outcome-market-assessment.v1' as const;
export const MULTI_OUTCOME_ATTESTATION_SCHEMA =
  'insight.multi-outcome-market-assessment-attestation.v1' as const;
export const MULTI_OUTCOME_ASSESSMENT_DOMAIN = {
  name: 'Insight Multi-Outcome Market Assessment',
  version: '1',
  chainId: 1,
} as const;
export const MULTI_OUTCOME_ASSESSMENT_TYPES = {
  MultiOutcomeMarketAssessment: [
    { name: 'assessmentHash', type: 'bytes32' },
    { name: 'venue', type: 'string' },
    { name: 'network', type: 'string' },
    { name: 'groupId', type: 'string' },
    { name: 'verdict', type: 'uint8' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;
const HASH = /^0x[\da-f]{64}$/i;
const ADDRESS = /^0x[\da-f]{40}$/i;
const SIGNATURE = /^0x[\da-f]{130}$/i;
const MAX_VALIDITY_SECONDS = 60;
const MAX_CLOCK_SKEW_SECONDS = 5;

export type MultiOutcomeAssessmentInput = {
  kind: 'multi_outcome';
  venue: 'polymarket' | 'kalshi' | 'hyperliquid_hip4';
  groupId: string;
  network: 'mainnet' | 'testnet';
};

export type MultiOutcomeDiscoveryGroup = {
  venue: MultiOutcomeAssessmentInput['venue'];
  groupId: string;
  title: string;
  candidateCount: number | null;
};

export type MultiOutcomeDiscoveryPage = {
  groups: MultiOutcomeDiscoveryGroup[];
  hasMore: boolean;
  nextCursor: string | null;
};

export type PredictionMarketRelationship =
  | 'single_market'
  | 'mutually_exclusive'
  | 'related_markets'
  | 'unknown';

export type PredictionMarketDiscoveryEvent = MultiOutcomeDiscoveryGroup & {
  relationship: PredictionMarketRelationship;
  groupDefinition:
    | 'neg_risk'
    | 'kalshi_mutually_exclusive'
    | 'hip4_question_including_fallback'
    | null;
};

export type PredictionMarketDiscoveryPage = {
  events: PredictionMarketDiscoveryEvent[];
  hasMore: boolean;
  nextCursor: string | null;
};

type Assessment = Record<string, unknown>;
type Verification = {
  valid: boolean;
  reason: string;
  assessment: Assessment | null;
  assessmentHash: string | null;
  attester: string | null;
  issuedAt: number | null;
  validUntil: number | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function expectedNetwork(input: MultiOutcomeAssessmentInput): string {
  if (input.venue === 'polymarket') return 'polygon-mainnet';
  if (input.venue === 'kalshi') return 'kalshi-mainnet';
  return input.network === 'testnet' ? 'hyperliquid-testnet' : 'hyperliquid-mainnet';
}

/** Validate the bounded server discovery response before it is placed in button state. */
export function parseMultiOutcomeDiscoveryResponse(
  value: unknown,
  expected: Pick<MultiOutcomeAssessmentInput, 'venue' | 'network'> & { query: string }
): MultiOutcomeDiscoveryPage | null {
  const response =
    isRecord(value) && value.success === true && isRecord(value.data) ? value.data : null;
  if (
    !response ||
    response.venue !== expected.venue ||
    response.query !== expected.query ||
    !Array.isArray(response.events) ||
    response.events.length > 12 ||
    typeof response.hasMore !== 'boolean'
  ) {
    return null;
  }
  const network = expectedNetwork({
    kind: 'multi_outcome',
    venue: expected.venue,
    groupId: '',
    network: expected.network,
  });
  const groups: MultiOutcomeDiscoveryGroup[] = [];
  for (const event of response.events) {
    const groupId = isRecord(event) && typeof event.groupId === 'string' ? event.groupId : '';
    const validGroupId =
      expected.venue === 'polymarket'
        ? /^[a-z0-9][a-z0-9_-]{1,199}$/i.test(groupId)
        : expected.venue === 'kalshi'
          ? /^[A-Za-z0-9._:-]{1,256}$/.test(groupId)
          : /^(0|[1-9][0-9]{0,11})$/.test(groupId);
    if (
      !isRecord(event) ||
      event.venue !== expected.venue ||
      event.network !== network ||
      typeof event.groupId !== 'string' ||
      !validGroupId ||
      typeof event.title !== 'string' ||
      !event.title.trim() ||
      event.title.length > 2_000 ||
      (event.candidateCount !== null &&
        (!Number.isSafeInteger(event.candidateCount) ||
          (event.candidateCount as number) < 2 ||
          (event.candidateCount as number) > 100_000)) ||
      (expected.venue === 'kalshi' && event.candidateCount !== null) ||
      (expected.venue !== 'kalshi' && event.candidateCount === null)
    ) {
      return null;
    }
    groups.push({
      venue: expected.venue,
      groupId: event.groupId,
      title: event.title,
      candidateCount: event.candidateCount as number | null,
    });
  }
  const cursor = response.nextCursor;
  if (
    (cursor !== undefined &&
      (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > 4_096)) ||
    (expected.venue === 'kalshi' && response.hasMore && typeof cursor !== 'string')
  ) {
    return null;
  }
  return {
    groups,
    hasMore: response.hasMore,
    nextCursor: typeof cursor === 'string' ? cursor : null,
  };
}

function parsePredictionMarketDiscoveryEvent(
  value: unknown,
  venue: MultiOutcomeAssessmentInput['venue'],
  network: string
): PredictionMarketDiscoveryEvent | null {
  if (!isRecord(value) || value.venue !== venue || value.network !== network) return null;
  const groupId = typeof value.groupId === 'string' ? value.groupId : '';
  const validGroupId =
    venue === 'polymarket'
      ? /^[a-z0-9][a-z0-9_-]{1,199}$/i.test(groupId)
      : venue === 'kalshi'
        ? /^[A-Za-z0-9._:-]{1,256}$/.test(groupId)
        : /^(0|[1-9][0-9]{0,11})$/.test(groupId);
  const count = value.candidateCount;
  const relationship = value.relationship;
  const groupDefinition = value.groupDefinition;
  if (
    !validGroupId ||
    typeof value.title !== 'string' ||
    !value.title.trim() ||
    value.title.length > 2_000 ||
    !Number.isSafeInteger(count) ||
    (count as number) < 1 ||
    (count as number) > 100_000
  )
    return null;

  const exclusiveDefinition =
    venue === 'polymarket'
      ? 'neg_risk'
      : venue === 'kalshi'
        ? 'kalshi_mutually_exclusive'
        : 'hip4_question_including_fallback';
  let validRelationship = false;
  switch (relationship) {
    case 'single_market':
      validRelationship = count === 1 && groupDefinition === null;
      break;
    case 'related_markets':
      validRelationship = (count as number) >= 2 && groupDefinition === null;
      break;
    case 'unknown':
      validRelationship =
        venue !== 'hyperliquid_hip4' && (count as number) >= 2 && groupDefinition === null;
      break;
    case 'mutually_exclusive':
      validRelationship = (count as number) >= 2 && groupDefinition === exclusiveDefinition;
      break;
  }
  if (!validRelationship || (venue === 'hyperliquid_hip4' && relationship !== 'mutually_exclusive'))
    return null;
  return {
    venue,
    groupId,
    title: value.title,
    candidateCount: count as number,
    relationship: relationship as PredictionMarketRelationship,
    groupDefinition: groupDefinition as PredictionMarketDiscoveryEvent['groupDefinition'],
  };
}

/** Validate venue relationship metadata before it drives Telegram assessment buttons. */
export function parsePredictionMarketDiscoveryResponse(
  value: unknown,
  expected: Pick<MultiOutcomeAssessmentInput, 'venue' | 'network'> & { query: string }
): PredictionMarketDiscoveryPage | null {
  const response =
    isRecord(value) && value.success === true && isRecord(value.data) ? value.data : null;
  if (
    !response ||
    response.venue !== expected.venue ||
    response.query !== expected.query ||
    !Array.isArray(response.events) ||
    response.events.length > 12 ||
    typeof response.hasMore !== 'boolean'
  )
    return null;
  const network = expectedNetwork({
    kind: 'multi_outcome',
    venue: expected.venue,
    groupId: '',
    network: expected.network,
  });
  const events = response.events.map((event) =>
    parsePredictionMarketDiscoveryEvent(event, expected.venue, network)
  );
  if (events.some((event) => event === null)) return null;
  const cursor = response.nextCursor;
  if (
    (cursor !== undefined &&
      (typeof cursor !== 'string' || cursor.length < 1 || cursor.length > 4_096)) ||
    (response.hasMore && typeof cursor !== 'string')
  )
    return null;
  return {
    events: events as PredictionMarketDiscoveryEvent[],
    hasMore: response.hasMore,
    nextCursor: typeof cursor === 'string' ? cursor : null,
  };
}

function validAssessment(value: unknown, input: MultiOutcomeAssessmentInput): value is Assessment {
  if (
    !isRecord(value) ||
    value.schema !== MULTI_OUTCOME_ASSESSMENT_SCHEMA ||
    value.venue !== input.venue ||
    value.network !== expectedNetwork(input) ||
    !['ALLOW', 'CAUTION', 'BLOCK'].includes(String(value.verdict)) ||
    typeof value.evaluatedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.evaluatedAt)) ||
    !isRecord(value.group) ||
    value.group.id !== input.groupId ||
    typeof value.group.title !== 'string' ||
    value.group.title.length > 2_000 ||
    value.group.semantics !== 'mutually_exclusive_outcomes' ||
    !Number.isSafeInteger(value.group.observedCandidates) ||
    !Array.isArray(value.candidates) ||
    value.candidates.length < 2 ||
    value.candidates.length > 101 ||
    value.group.observedCandidates !== value.candidates.length ||
    !Array.isArray(value.checks) ||
    value.checks.length > 100 ||
    !Array.isArray(value.reasons) ||
    value.reasons.length > 100 ||
    !Array.isArray(value.sources) ||
    value.sources.length > 20 ||
    !isRecord(value.scope) ||
    value.scope.transactionAuthority !== 'none' ||
    value.scope.outcomeForecast !== 'not_provided' ||
    value.scope.settlementDetermination !== 'not_performed' ||
    value.scope.execution !== 'not_performed' ||
    typeof value.disclosure !== 'string' ||
    value.disclosure.length > 4_000
  ) {
    return false;
  }
  if (
    !value.candidates.every(
      (candidate) =>
        isRecord(candidate) &&
        typeof candidate.id === 'string' &&
        candidate.id.length > 0 &&
        candidate.id.length <= 256 &&
        typeof candidate.name === 'string' &&
        candidate.name.length > 0 &&
        candidate.name.length <= 2_000 &&
        ['open', 'closed', 'settled', 'unknown'].includes(String(candidate.lifecycle)) &&
        [candidate.yesBid, candidate.yesAsk, candidate.noBid, candidate.noAsk]
          .filter((price) => price !== null)
          .every(
            (price) =>
              typeof price === 'number' && Number.isFinite(price) && price >= 0 && price <= 1
          ) &&
        (candidate.yesPrice === null ||
          (typeof candidate.yesPrice === 'number' &&
            Number.isFinite(candidate.yesPrice) &&
            candidate.yesPrice >= 0 &&
            candidate.yesPrice <= 1)) &&
        typeof candidate.quoteSource === 'string' &&
        candidate.quoteSource.length <= 200 &&
        Array.isArray(candidate.warnings) &&
        candidate.warnings.length <= 50 &&
        candidate.warnings.every((warning) => typeof warning === 'string' && warning.length <= 500)
    ) ||
    !value.checks.every(
      (check) =>
        isRecord(check) &&
        typeof check.id === 'string' &&
        check.id.length <= 120 &&
        ['pass', 'caution', 'block'].includes(String(check.status)) &&
        typeof check.detail === 'string' &&
        check.detail.length <= 2_000
    ) ||
    !value.reasons.every((reason) => typeof reason === 'string' && reason.length <= 1_000) ||
    !value.sources.every(
      (source) =>
        typeof source === 'string' && source.length <= 2_000 && source.startsWith('https://')
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Verify the signed assessment, exact requested group, evidence contract, freshness, and
 * trusted key epoch before Telegram displays the result.
 */
export async function verifyInsightMultiOutcomeAssessment(
  value: unknown,
  input: MultiOutcomeAssessmentInput,
  keyRegistry: unknown,
  now = Math.floor(Date.now() / 1_000)
): Promise<Verification> {
  const failure = (reason: string): Verification => ({
    valid: false,
    reason,
    assessment: null,
    assessmentHash: null,
    attester: null,
    issuedAt: null,
    validUntil: null,
  });
  try {
    const response =
      isRecord(value) && value.success === true && isRecord(value.data) ? value.data : value;
    if (
      !isRecord(response) ||
      !isRecord(response.assessment) ||
      !isRecord(response.attestation) ||
      !validAssessment(response.assessment, input) ||
      !isRecord(keyRegistry)
    ) {
      return failure('MALFORMED');
    }
    const assessment = response.assessment;
    const decision = response.attestation;
    const attestation = isRecord(decision.attestation) ? decision.attestation : decision;
    const data = isRecord(attestation.data) ? attestation.data : null;
    if (!data) return failure('MALFORMED');
    const verdict = assessment.verdict === 'ALLOW' ? 0 : assessment.verdict === 'CAUTION' ? 1 : 2;
    if (
      decision.schema !== MULTI_OUTCOME_ATTESTATION_SCHEMA ||
      !HASH.test(String(decision.decisionHash)) ||
      attestation.type !== 'MultiOutcomeMarketAssessment' ||
      attestation.schemaVersion !== 1 ||
      !HASH.test(String(attestation.uid)) ||
      !ADDRESS.test(String(attestation.attester)) ||
      !SIGNATURE.test(String(attestation.signature)) ||
      attestation.validForSeconds !== MAX_VALIDITY_SECONDS ||
      !HASH.test(String(data.assessmentHash)) ||
      data.venue !== input.venue ||
      data.network !== expectedNetwork(input) ||
      data.groupId !== input.groupId ||
      data.verdict !== verdict ||
      data.schemaVersion !== 1 ||
      !Number.isSafeInteger(data.issuedAt) ||
      (data.issuedAt as number) < 0 ||
      !Number.isSafeInteger(data.validUntil) ||
      (data.validUntil as number) - (data.issuedAt as number) <= 0 ||
      (data.validUntil as number) - (data.issuedAt as number) > MAX_VALIDITY_SECONDS ||
      attestation.signedAt !== new Date((data.issuedAt as number) * 1_000).toISOString() ||
      canonicalJsonString(attestation.eip712) !==
        canonicalJsonString({
          domain: MULTI_OUTCOME_ASSESSMENT_DOMAIN,
          types: MULTI_OUTCOME_ASSESSMENT_TYPES,
          primaryType: 'MultiOutcomeMarketAssessment',
        }) ||
      !isValidInsightScenarioEvidenceContract(
        assessment.evidenceContract,
        { scenario: 'multi_outcome_market', input },
        now * 1_000
      )
    ) {
      return failure('SCOPE_OR_ATTESTATION_MISMATCH');
    }
    const assessmentHash = keccak256(toBytes(canonicalJsonString(assessment)));
    if (
      assessmentHash.toLowerCase() !== String(decision.decisionHash).toLowerCase() ||
      assessmentHash.toLowerCase() !== String(data.assessmentHash).toLowerCase()
    ) {
      return failure('ASSESSMENT_HASH_MISMATCH');
    }
    const assessedAt = Math.floor(Date.parse(assessment.evaluatedAt as string) / 1_000);
    const issuedAt = data.issuedAt as number;
    const validUntil = data.validUntil as number;
    if (
      issuedAt < assessedAt ||
      validUntil > assessedAt + MAX_VALIDITY_SECONDS + 2 ||
      issuedAt > now + MAX_CLOCK_SKEW_SECONDS ||
      validUntil <= now
    ) {
      return failure('EXPIRED_OR_STALE');
    }
    const typedData = {
      domain: MULTI_OUTCOME_ASSESSMENT_DOMAIN,
      types: MULTI_OUTCOME_ASSESSMENT_TYPES,
      primaryType: 'MultiOutcomeMarketAssessment' as const,
      message: {
        assessmentHash: data.assessmentHash as Hex,
        venue: data.venue as string,
        network: data.network as string,
        groupId: data.groupId as string,
        verdict: data.verdict as number,
        issuedAt: BigInt(issuedAt),
        validUntil: BigInt(validUntil),
        schemaVersion: 1n,
      },
    };
    if (hashTypedData(typedData).toLowerCase() !== String(attestation.uid).toLowerCase())
      return failure('UID_MISMATCH');
    if (
      !(await verifyTypedData({
        ...typedData,
        address: attestation.attester as Address,
        signature: attestation.signature as Hex,
      }))
    ) {
      return failure('SIGNATURE_INVALID');
    }
    if (!isTrustedInsightAttester(keyRegistry, attestation.attester as string, issuedAt))
      return failure('SIGNER_UNTRUSTED');
    return {
      valid: true,
      reason: 'OK',
      assessment,
      assessmentHash,
      attester: attestation.attester as string,
      issuedAt,
      validUntil,
    };
  } catch {
    return failure('VERIFICATION_ERROR');
  }
}
