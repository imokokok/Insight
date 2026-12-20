import { getTelegramDexProfile } from '../../src/lib/telegram/scenario-profiles.ts';

import { assertSwapDecisionMatchesRequest } from './swap-request-binding.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bounded(value: unknown, minimum: number, maximum: number): value is number {
  return (
    typeof value === 'number' && Number.isFinite(value) && value >= minimum && value <= maximum
  );
}

/** Bind a signed exact-call Guard decision to the Telegram user's reviewed request. */
export function assertTelegramDexGuardBinding(
  guardDecision: Record<string, unknown>,
  request: Record<string, unknown>
): void {
  const input = isRecord(request.input) ? request.input : null;
  const policy = isRecord(request.callerPolicy) ? request.callerPolicy : null;
  const profile =
    input && typeof input.profileId === 'string' ? getTelegramDexProfile(input.profileId) : null;
  if (
    request.scenario !== 'dex_swap' ||
    !input ||
    !policy ||
    policy.scenario !== 'dex_swap' ||
    policy.owner !== 'user' ||
    policy.profileId !== input.profileId ||
    policy.executionMode !== 'guarded' ||
    policy.maxRouteSteps !== undefined ||
    !profile?.guardProfileId ||
    input.executionMode !== 'guarded' ||
    (input.direction !== 'token0-to-token1' && input.direction !== 'token1-to-token0') ||
    typeof input.amountIn !== 'string' ||
    !/^(?:0\.(?:0*[1-9][0-9]*)|[1-9][0-9]*(?:\.[0-9]+)?)$/.test(input.amountIn) ||
    typeof input.recipient !== 'string' ||
    !/^0x[a-fA-F0-9]{40}$/.test(input.recipient) ||
    !Number.isSafeInteger(input.deadlineUnixSeconds) ||
    !Number.isInteger(input.maxSlippageBps) ||
    !bounded(input.maxSlippageBps, 0, 1_000) ||
    !bounded(input.sourceDecisionPriceUsd, Number.MIN_VALUE, 1_000_000_000) ||
    !bounded(input.destinationDecisionPriceUsd, Number.MIN_VALUE, 1_000_000_000) ||
    !bounded(policy.maxPriceImpactBps, 0, 1_000) ||
    !bounded(policy.maxTwapDeviationBps, 0, 1_000) ||
    !bounded(policy.maxReferenceDeviationBps, 0, 1_000) ||
    !Number.isInteger(policy.maxQuoteAgeSeconds) ||
    !bounded(policy.maxQuoteAgeSeconds, 1, 60)
  )
    throw new Error('SCENARIO_RESPONSE_INVALID');
  assertSwapDecisionMatchesRequest(guardDecision, {
    guard: {
      profileId: profile.guardProfileId,
      direction: input.direction,
      amountIn: input.amountIn,
      recipient: input.recipient,
      deadlineUnixSeconds: input.deadlineUnixSeconds as number,
      sourceDecisionPriceUsd: input.sourceDecisionPriceUsd,
      destinationDecisionPriceUsd: input.destinationDecisionPriceUsd,
      policy: {
        maxSlippageBps: input.maxSlippageBps,
        maxPriceImpactBps: policy.maxPriceImpactBps,
        maxTwapDeviationBps: policy.maxTwapDeviationBps,
        maxReferenceDeviationBps: policy.maxReferenceDeviationBps,
        maxQuoteAgeSeconds: policy.maxQuoteAgeSeconds,
      },
    },
  });
}
