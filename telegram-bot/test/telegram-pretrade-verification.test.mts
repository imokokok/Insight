import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateTelegramPreTradeCallerPolicy } from '../../src/lib/telegram/telegramPreTradeSchema.ts';
import {
  callerPolicySummary,
  verifyTelegramCallerPolicy,
} from '../src/telegram-pretrade-verification.ts';

const policy = {
  scenario: 'dex_swap',
  owner: 'user',
  profileId: 'base-weth-usdc',
  executionMode: 'quote_only',
  maxPriceImpactBps: 100,
  maxTwapDeviationBps: 200,
  maxQuoteAgeSeconds: 30,
} as const;

function signedAssessment() {
  const assessment = {
    verdict: 'ALLOW',
    request: {
      scenario: 'dex_swap',
      input: { profileId: policy.profileId, executionMode: policy.executionMode },
    },
    policyMetrics: {
      slippageBps: null,
      priceImpactBps: 50,
      twapDeviationBps: 100,
      referenceDeviationBps: null,
      quoteAgeSeconds: 8,
      routeSteps: 1,
      enforced: {
        slippageBps: false,
        priceImpactBps: true,
        twapDeviationBps: true,
        referenceDeviationBps: false,
        quoteAgeSeconds: true,
        routeSteps: true,
      },
    },
  };
  const result = evaluateTelegramPreTradeCallerPolicy(policy, 'dex_swap', assessment);
  return {
    ...assessment,
    insightVerdict: 'ALLOW',
    callerPolicyResult: result,
    verdict: result.combinedVerdict,
  };
}

test('Telegram recomputes the signed user policy and shows only route-supported DEX limits', () => {
  const assessment = signedAssessment();
  assert.deepEqual(
    verifyTelegramCallerPolicy(policy, 'dex_swap', assessment)?.result,
    assessment.callerPolicyResult
  );
  const summary = callerPolicySummary(policy, 'dex_swap', 'en');
  assert.match(summary, /base-weth-usdc · quote_only/);
  assert.match(summary, /price impact/);
  assert.match(summary, /TWAP deviation/);
  assert.match(summary, /quote age/);
  assert.doesNotMatch(summary, /reference deviation|route steps|Jupiter/);
});

test('Telegram rejects a policy result or combined verdict that differs from Insight signed data', () => {
  const assessment = signedAssessment();
  assert.throws(
    () =>
      verifyTelegramCallerPolicy(policy, 'dex_swap', {
        ...assessment,
        callerPolicyResult: { ...assessment.callerPolicyResult, combinedVerdict: 'BLOCK' },
      }),
    /CALLER_POLICY_RESULT_MISMATCH/
  );
  assert.throws(
    () => verifyTelegramCallerPolicy({ ...policy, maxPriceImpactBps: 1 }, 'dex_swap', assessment),
    /CALLER_POLICY_RESULT_MISMATCH/
  );
});
