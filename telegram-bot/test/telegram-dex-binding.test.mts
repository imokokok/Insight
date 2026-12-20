import assert from 'node:assert/strict';
import test from 'node:test';

import { assertTelegramDexGuardBinding } from '../src/telegram-dex-binding.ts';

const request = {
  scenario: 'dex_swap',
  input: {
    profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
    direction: 'token0-to-token1',
    amountIn: '0.1',
    maxSlippageBps: 50,
    deadlineUnixSeconds: 200,
    executionMode: 'guarded',
    recipient: '0x1111111111111111111111111111111111111111',
    sourceDecisionPriceUsd: 3_000,
    destinationDecisionPriceUsd: 1,
  },
  callerPolicy: {
    scenario: 'dex_swap',
    owner: 'user',
    profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
    executionMode: 'guarded',
    maxPriceImpactBps: 50,
    maxTwapDeviationBps: 75,
    maxReferenceDeviationBps: 100,
    maxQuoteAgeSeconds: 60,
  },
};

function guardDecision() {
  return {
    guard: {
      verdict: 'ALLOW',
      validUntil: 190,
      scope: { profileId: 'base-aerodrome-slipstream-weth-usdc-cl100', chainId: 8453 },
      policy: {
        maxSlippageBps: 50,
        maxPriceImpactBps: 50,
        maxTwapDeviationBps: 75,
        maxReferenceDeviationBps: 100,
        maxQuoteAgeSeconds: 60,
      },
      market: {
        sourceAsset: 'WETH',
        destinationAsset: 'USDC',
        exactInput: { amountInRaw: '100000000000000000' },
      },
      oracleChecks: {
        source: { decisionPriceUsd: 3_000 },
        destination: { decisionPriceUsd: 1 },
      },
      binding: { recipient: request.input.recipient },
    },
  };
}

test('Telegram binds Guard calls to the complete user request', () => {
  assert.doesNotThrow(() => assertTelegramDexGuardBinding(guardDecision(), request));
});

test('Telegram rejects Guard decisions with a different amount, recipient, or policy', () => {
  const mismatchedAmount = guardDecision();
  mismatchedAmount.guard.market.exactInput.amountInRaw = '200000000000000000';
  assert.throws(() => assertTelegramDexGuardBinding(mismatchedAmount, request));

  const mismatchedRecipient = guardDecision();
  mismatchedRecipient.guard.binding.recipient = '0x2222222222222222222222222222222222222222';
  assert.throws(() => assertTelegramDexGuardBinding(mismatchedRecipient, request));

  const mismatchedPolicy = guardDecision();
  mismatchedPolicy.guard.policy.maxSlippageBps = 100;
  assert.throws(() => assertTelegramDexGuardBinding(mismatchedPolicy, request));
});

test('Telegram rejects caller policy metadata that is not bound to the guarded route', () => {
  const mismatchedProfile = structuredClone(request);
  mismatchedProfile.callerPolicy.profileId = 'base-pancakeswap-v3-usdc-usdt';
  assert.throws(() => assertTelegramDexGuardBinding(guardDecision(), mismatchedProfile));

  const quoteOnlyPolicy = structuredClone(request);
  quoteOnlyPolicy.callerPolicy.executionMode = 'quote_only';
  assert.throws(() => assertTelegramDexGuardBinding(guardDecision(), quoteOnlyPolicy));

  const nonUserPolicy = structuredClone(request);
  nonUserPolicy.callerPolicy.owner = 'admin';
  assert.throws(() => assertTelegramDexGuardBinding(guardDecision(), nonUserPolicy));
});
