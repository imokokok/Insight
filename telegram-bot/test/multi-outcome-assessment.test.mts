import assert from 'node:assert/strict';
import test from 'node:test';

import { hashTypedData, keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { canonicalJsonString } from '../../src/lib/utils/canonicalJson.ts';
import {
  MULTI_OUTCOME_ASSESSMENT_DOMAIN,
  MULTI_OUTCOME_ASSESSMENT_SCHEMA,
  MULTI_OUTCOME_ASSESSMENT_TYPES,
  MULTI_OUTCOME_ATTESTATION_SCHEMA,
  parseMultiOutcomeDiscoveryResponse,
  parsePredictionMarketDiscoveryResponse,
  verifyInsightMultiOutcomeAssessment,
  type MultiOutcomeAssessmentInput,
} from '../src/multi-outcome-assessment.ts';

const account = privateKeyToAccount(
  '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
);
const now = 1_900_000_000;
const input: MultiOutcomeAssessmentInput = {
  kind: 'multi_outcome',
  venue: 'polymarket',
  groupId: 'us-election-winner',
  network: 'mainnet',
};

test('discovery response parsing binds results to each requested venue and network', () => {
  const poly = parseMultiOutcomeDiscoveryResponse(
    {
      success: true,
      data: {
        venue: 'polymarket',
        query: 'US election',
        events: [
          {
            venue: 'polymarket',
            network: 'polygon-mainnet',
            groupId: 'us-election-winner',
            title: 'US election winner',
            candidateCount: 4,
            groupDefinition: 'neg_risk',
          },
        ],
        hasMore: true,
      },
    },
    { venue: 'polymarket', network: 'mainnet', query: 'US election' }
  );
  assert.equal(poly?.groups[0]?.groupId, 'us-election-winner');
  assert.equal(poly?.nextCursor, null);

  const kalshi = parseMultiOutcomeDiscoveryResponse(
    {
      success: true,
      data: {
        venue: 'kalshi',
        query: 'fed rates',
        events: [
          {
            venue: 'kalshi',
            network: 'kalshi-mainnet',
            groupId: 'FED-26JUN',
            title: 'Fed rate decision',
            candidateCount: null,
            groupDefinition: 'kalshi_mutually_exclusive',
          },
        ],
        nextCursor: 'bounded-cursor',
        hasMore: true,
      },
    },
    { venue: 'kalshi', network: 'mainnet', query: 'fed rates' }
  );
  assert.equal(kalshi?.nextCursor, 'bounded-cursor');

  const hip4 = parseMultiOutcomeDiscoveryResponse(
    {
      success: true,
      data: {
        venue: 'hyperliquid_hip4',
        network: 'hyperliquid-testnet',
        query: 'BTC',
        events: [
          {
            venue: 'hyperliquid_hip4',
            network: 'hyperliquid-testnet',
            groupId: '0',
            title: 'BTC outcome',
            candidateCount: 3,
            groupDefinition: 'hip4_question_including_fallback',
          },
        ],
        hasMore: false,
      },
    },
    { venue: 'hyperliquid_hip4', network: 'testnet', query: 'BTC' }
  );
  assert.equal(hip4?.groups[0]?.groupId, '0');
  assert.equal(
    parseMultiOutcomeDiscoveryResponse(
      {
        success: true,
        data: {
          venue: 'kalshi',
          query: 'fed rates',
          events: [
            {
              venue: 'kalshi',
              network: 'hyperliquid-testnet',
              groupId: 'FED-26JUN',
              title: 'Wrong network',
              candidateCount: null,
            },
          ],
          hasMore: false,
        },
      },
      { venue: 'kalshi', network: 'mainnet', query: 'fed rates' }
    ),
    null
  );
});

test('unified discovery validates relationship labels before Telegram renders choices', () => {
  const events = [
    {
      venue: 'polymarket',
      network: 'polygon-mainnet',
      groupId: 'btc-price-single',
      title: 'Single BTC contract',
      candidateCount: 1,
      relationship: 'single_market',
      groupDefinition: null,
    },
    {
      venue: 'polymarket',
      network: 'polygon-mainnet',
      groupId: 'btc-price-neg-risk',
      title: 'BTC price winner',
      candidateCount: 4,
      relationship: 'mutually_exclusive',
      groupDefinition: 'neg_risk',
    },
    {
      venue: 'kalshi',
      network: 'kalshi-mainnet',
      groupId: 'KX-BTC-RELATED',
      title: 'Related BTC contracts',
      candidateCount: 3,
      relationship: 'related_markets',
      groupDefinition: null,
    },
    {
      venue: 'kalshi',
      network: 'kalshi-mainnet',
      groupId: 'KX-BTC-UNKNOWN',
      title: 'BTC event without a relationship flag',
      candidateCount: 2,
      relationship: 'unknown',
      groupDefinition: null,
    },
    {
      venue: 'hyperliquid_hip4',
      network: 'hyperliquid-mainnet',
      groupId: '12',
      title: 'HIP-4 BTC outcomes',
      candidateCount: 5,
      relationship: 'mutually_exclusive',
      groupDefinition: 'hip4_question_including_fallback',
    },
    {
      venue: 'hyperliquid_hip4',
      network: 'hyperliquid-mainnet',
      groupId: '987',
      title: 'BTC above 100k · #987',
      candidateCount: 1,
      relationship: 'single_market',
      groupDefinition: null,
    },
  ];
  const parsed = parsePredictionMarketDiscoveryResponse(
    {
      success: true,
      data: { venue: 'polymarket', query: 'BTC', events: events.slice(0, 2), hasMore: false },
    },
    { venue: 'polymarket', network: 'mainnet', query: 'BTC' }
  );
  assert.deepEqual(
    parsed?.events.map((event) => event.relationship),
    ['single_market', 'mutually_exclusive']
  );
  assert.equal(
    parsePredictionMarketDiscoveryResponse(
      {
        success: true,
        data: { venue: 'kalshi', query: 'BTC', events: [events[2], events[3]], hasMore: false },
      },
      { venue: 'kalshi', network: 'mainnet', query: 'BTC' }
    )?.events.length,
    2
  );
  assert.deepEqual(
    parsePredictionMarketDiscoveryResponse(
      {
        success: true,
        data: {
          venue: 'hyperliquid_hip4',
          query: 'BTC',
          events: [events[4], events[5]],
          hasMore: false,
        },
      },
      { venue: 'hyperliquid_hip4', network: 'mainnet', query: 'BTC' }
    )?.events.map((event) => event.relationship),
    ['mutually_exclusive', 'single_market']
  );

  const tampered = { ...events[2], relationship: 'mutually_exclusive' };
  assert.equal(
    parsePredictionMarketDiscoveryResponse(
      {
        success: true,
        data: { venue: 'kalshi', query: 'BTC', events: [tampered], hasMore: false },
      },
      { venue: 'kalshi', network: 'mainnet', query: 'BTC' }
    ),
    null
  );
  assert.equal(
    parsePredictionMarketDiscoveryResponse(
      {
        success: true,
        data: { venue: 'kalshi', query: 'BTC', events: [events[3]], hasMore: true },
      },
      { venue: 'kalshi', network: 'mainnet', query: 'BTC' }
    ),
    null
  );
});

function makeAssessment() {
  const evaluatedAt = new Date(now * 1_000).toISOString();
  const request = { scenario: 'multi_outcome_market', input };
  return {
    schema: MULTI_OUTCOME_ASSESSMENT_SCHEMA,
    verdict: 'CAUTION',
    evaluatedAt,
    venue: input.venue,
    network: 'polygon-mainnet',
    group: {
      id: input.groupId,
      title: 'US election winner',
      category: 'politics',
      semantics: 'mutually_exclusive_outcomes',
      expectedCandidates: 2,
      observedCandidates: 2,
      coverageComplete: true,
    },
    candidates: ['Alice', 'Bob'].map((name, index) => ({
      id: String(index + 1),
      name,
      lifecycle: 'open',
      yesBid: 0.45,
      yesAsk: 0.47,
      noBid: 0.53,
      noAsk: 0.55,
      yesPrice: 0.46,
      noPrice: 0.54,
      quoteSource: 'polymarket-clob',
      observedAt: evaluatedAt,
      volume24h: 1200,
      rules: {
        primary: 'Rules',
        secondary: null,
        sources: [{ name: 'Rules', url: 'https://example.com/rules' }],
      },
      rulesComplete: true,
      warnings: [],
    })),
    marketPricing: {
      basis: 'venue_implied_contract_price',
      summedYesPrice: 0.92,
      interpretation: 'Quoted contract prices only; no real-world probability forecast.',
    },
    sources: ['https://example.com/event/us-election-winner'],
    checks: [{ id: 'coverage', status: 'pass', detail: 'All candidates represented.' }],
    reasons: [],
    scope: {
      oracleConsensus: 'not_applicable_to_event_markets',
      outcomeForecast: 'not_provided',
      settlementDetermination: 'not_performed',
      transactionAuthority: 'none',
      execution: 'not_performed',
    },
    disclosure: 'Read-only market assessment.',
    evidenceContract: {
      schema: 'insight.telegram-assessment-evidence.v2',
      version: 2,
      requestHash: keccak256(toBytes(canonicalJsonString(request))),
      request,
      evaluatedAt,
      inputSources: [{ path: 'input.groupId', kind: 'user_selected' }],
      observations: [
        {
          kind: 'venue_market',
          provider: 'polymarket',
          status: 'observed',
          retrievedAt: evaluatedAt,
          observedAt: evaluatedAt,
          freshnessSeconds: 0,
          chain: null,
          attestation: null,
        },
      ],
      accountState: 'not_read',
      transactionAuthority: 'none',
    },
  };
}

async function signedEnvelope() {
  const assessment = makeAssessment();
  const assessmentHash = keccak256(toBytes(canonicalJsonString(assessment)));
  const issuedAt = now;
  const validUntil = now + 60;
  const data = {
    assessmentHash,
    venue: input.venue,
    network: 'polygon-mainnet',
    groupId: input.groupId,
    verdict: 1,
    issuedAt,
    validUntil,
    schemaVersion: 1,
  };
  const typedData = {
    domain: MULTI_OUTCOME_ASSESSMENT_DOMAIN,
    types: MULTI_OUTCOME_ASSESSMENT_TYPES,
    primaryType: 'MultiOutcomeMarketAssessment' as const,
    message: {
      ...data,
      issuedAt: BigInt(issuedAt),
      validUntil: BigInt(validUntil),
      schemaVersion: 1n,
    },
  };
  const signature = await account.signTypedData(typedData);
  return {
    success: true,
    data: {
      assessment,
      attestation: {
        schema: MULTI_OUTCOME_ATTESTATION_SCHEMA,
        decisionHash: assessmentHash,
        attestation: {
          type: 'MultiOutcomeMarketAssessment',
          schemaVersion: 1,
          uid: hashTypedData(typedData),
          attester: account.address,
          signedAt: new Date(issuedAt * 1_000).toISOString(),
          validForSeconds: 60,
          signature,
          data,
          eip712: {
            domain: MULTI_OUTCOME_ASSESSMENT_DOMAIN,
            types: MULTI_OUTCOME_ASSESSMENT_TYPES,
            primaryType: 'MultiOutcomeMarketAssessment',
          },
        },
      },
    },
  };
}

function registry() {
  return {
    public_keys: [
      {
        key_id: 'test-attester',
        public_key: account.address,
        revoked: false,
        role: 'attester',
        validFrom: new Date((now - 60) * 1_000).toISOString(),
        validUntil: null,
      },
    ],
    revoked_keys: [],
  };
}

test('multi-outcome attestation verifies the group, evidence contract, signature, and trusted key', async () => {
  const result = await verifyInsightMultiOutcomeAssessment(
    await signedEnvelope(),
    input,
    registry(),
    now + 1
  );
  assert.equal(result.valid, true);
  assert.equal(result.reason, 'OK');
  assert.equal(
    result.assessment?.group && (result.assessment.group as { id: string }).id,
    input.groupId
  );
});

test('multi-outcome verifier rejects a different group and tampered assessment bytes', async () => {
  const envelope = await signedEnvelope();
  const wrongGroup = await verifyInsightMultiOutcomeAssessment(
    envelope,
    { ...input, groupId: 'different-event' },
    registry(),
    now + 1
  );
  assert.equal(wrongGroup.valid, false);

  const response = envelope.data.assessment as ReturnType<typeof makeAssessment>;
  response.candidates[0]!.name = 'Tampered outcome';
  const tampered = await verifyInsightMultiOutcomeAssessment(envelope, input, registry(), now + 1);
  assert.equal(tampered.valid, false);
  assert.equal(tampered.reason, 'ASSESSMENT_HASH_MISMATCH');
});

test('multi-outcome verifier rejects untrusted and expired signatures', async () => {
  const envelope = await signedEnvelope();
  const untrusted = await verifyInsightMultiOutcomeAssessment(
    envelope,
    input,
    { public_keys: [], revoked_keys: [] },
    now + 1
  );
  assert.equal(untrusted.valid, false);
  assert.equal(untrusted.reason, 'SIGNER_UNTRUSTED');

  const expired = await verifyInsightMultiOutcomeAssessment(envelope, input, registry(), now + 61);
  assert.equal(expired.valid, false);
  assert.equal(expired.reason, 'EXPIRED_OR_STALE');
});
