import { keccak256, toBytes } from 'viem';

import { canonicalJsonString } from '@/lib/utils/canonicalJson';

import {
  isValidInsightScenarioEvidenceContract,
  normalizeInsightScenarioRequest,
} from './evidence-contract';

describe('Insight Telegram assessment evidence contract', () => {
  const now = Date.parse('2026-12-09T00:00:00.000Z');
  const request = {
    scenario: 'kalshi',
    input: {
      protocolId: 'kalshi-prediction-mainnet',
      marketTicker: 'KXGDP-26DEC-T5',
      action: 'buy_yes',
    },
  };

  function contract() {
    const normalized = normalizeInsightScenarioRequest(request)!;
    const evaluatedAt = new Date(now).toISOString();
    return {
      schema: 'insight.telegram-assessment-evidence.v2',
      version: 2,
      requestHash: keccak256(toBytes(canonicalJsonString(normalized))),
      request: normalized,
      evaluatedAt,
      inputSources: [{ path: '/input/marketTicker', kind: 'user_selected' }],
      observations: [
        {
          kind: 'venue_market',
          provider: 'kalshi-public-api',
          status: 'observed',
          retrievedAt: evaluatedAt,
          observedAt: null,
          freshnessSeconds: null,
          chain: null,
          attestation: null,
        },
      ],
      accountState: 'not_read',
      transactionAuthority: 'none',
    };
  }

  it('accepts the exact normalized request and rejects request substitution', () => {
    expect(isValidInsightScenarioEvidenceContract(contract(), request, now)).toBe(true);
    expect(
      isValidInsightScenarioEvidenceContract(
        contract(),
        {
          ...request,
          input: { ...request.input, action: 'buy_no' },
        },
        now
      )
    ).toBe(false);
  });

  it('rejects future evidence and an invalid account-state disclosure', () => {
    const future = contract();
    future.evaluatedAt = new Date(now + 31_000).toISOString();
    expect(isValidInsightScenarioEvidenceContract(future, request, now)).toBe(false);

    const inconsistent = contract();
    inconsistent.accountState = 'unavailable';
    expect(isValidInsightScenarioEvidenceContract(inconsistent, request, now)).toBe(false);
  });
});
