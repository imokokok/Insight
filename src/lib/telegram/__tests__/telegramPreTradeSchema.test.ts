import {
  evaluateTelegramPreTradeCallerPolicy,
  TelegramPreTradeCallerPolicySchema,
} from '../telegramPreTradeSchema';

describe('Telegram pre-trade caller policy', () => {
  it('applies a lending LTV limit separately from Insight verdicts', () => {
    const result = evaluateTelegramPreTradeCallerPolicy(
      {
        scenario: 'base_lending',
        owner: 'user',
        maxProjectedLtvPct: 70,
      },
      'base_lending',
      { verdict: 'CAUTION', projected: { ltv: 0.72 } }
    );

    expect(result).toMatchObject({
      status: 'LIMIT_EXCEEDED',
      policyVerdict: 'BLOCK',
      insightVerdict: 'CAUTION',
      combinedVerdict: 'BLOCK',
      checks: [
        {
          name: 'projected_ltv',
          observed: 72,
          limit: 70,
          unit: 'percent',
          status: 'limit_exceeded',
        },
      ],
    });
  });

  it('retains Insight blocks when caller limits are within range', () => {
    const result = evaluateTelegramPreTradeCallerPolicy(
      {
        scenario: 'base_lending',
        owner: 'user',
        maxProjectedLtvPct: 70,
      },
      'base_lending',
      { verdict: 'BLOCK', projected: { ltv: 0.5 } }
    );

    expect(result).toMatchObject({
      status: 'WITHIN_LIMIT',
      policyVerdict: 'ALLOW',
      insightVerdict: 'BLOCK',
      combinedVerdict: 'BLOCK',
    });
  });

  it('fails closed when a user limit cannot be evaluated', () => {
    const result = evaluateTelegramPreTradeCallerPolicy(
      {
        scenario: 'base_lending',
        owner: 'user',
        maxProjectedLtvPct: 70,
      },
      'base_lending',
      { verdict: 'ALLOW', projected: {} }
    );

    expect(result).toMatchObject({
      status: 'NOT_EVALUABLE',
      policyVerdict: 'BLOCK',
      combinedVerdict: 'BLOCK',
      checks: [{ status: 'not_evaluable', observed: null }],
    });
  });

  it('checks perp leverage and notional independently', () => {
    const policy = {
      scenario: 'hyperliquid_perps',
      owner: 'user',
      maxEffectiveLeverage: 5,
      maxOrderNotionalUsd: 10_000,
    } as const;
    const result = evaluateTelegramPreTradeCallerPolicy(policy, 'hyperliquid_perps', {
      verdict: 'ALLOW',
      projected: { effectiveLeverage: 4.5, sizeUsd: 10_001 },
    });

    expect(result).toMatchObject({
      status: 'LIMIT_EXCEEDED',
      policyVerdict: 'BLOCK',
      combinedVerdict: 'BLOCK',
      checks: [
        { name: 'effective_leverage', status: 'within_limit' },
        { name: 'order_notional', status: 'limit_exceeded' },
      ],
    });
  });

  it('evaluates DEX limits against signed quote metrics and keeps unbound checks cautious', () => {
    const policy = {
      scenario: 'dex_swap',
      owner: 'user',
      profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
      executionMode: 'guarded',
      maxPriceImpactBps: 100,
      maxTwapDeviationBps: 200,
      maxReferenceDeviationBps: 150,
      maxQuoteAgeSeconds: 60,
    } as const;
    const baseAssessment = {
      verdict: 'ALLOW',
      request: { scenario: 'dex_swap', input: { maxSlippageBps: 50 } },
      policyMetrics: {
        slippageBps: 25,
        priceImpactBps: 40,
        twapDeviationBps: 100,
        referenceDeviationBps: 50,
        quoteAgeSeconds: 8,
        routeSteps: 2,
        enforced: {
          slippageBps: true,
          priceImpactBps: true,
          twapDeviationBps: true,
          referenceDeviationBps: true,
          quoteAgeSeconds: true,
          routeSteps: true,
        },
      },
    };
    const within = evaluateTelegramPreTradeCallerPolicy(policy, 'dex_swap', baseAssessment);
    expect(within).toMatchObject({
      status: 'WITHIN_LIMIT',
      policyVerdict: 'ALLOW',
      combinedVerdict: 'ALLOW',
    });
    expect(within.checks.find(({ name }) => name === 'price_impact_bps')).toMatchObject({
      observed: 40,
      status: 'within_limit',
    });
    expect(within.checks.some(({ name }) => name === 'route_steps')).toBe(false);
    expect(
      evaluateTelegramPreTradeCallerPolicy(policy, 'dex_swap', {
        ...baseAssessment,
        policyMetrics: {
          ...baseAssessment.policyMetrics,
          slippageBps: null,
          referenceDeviationBps: null,
          enforced: {
            ...baseAssessment.policyMetrics.enforced,
            slippageBps: false,
            referenceDeviationBps: false,
          },
        },
      })
    ).toMatchObject({
      status: 'NOT_ENFORCED',
      policyVerdict: 'CAUTION',
      combinedVerdict: 'CAUTION',
    });
  });

  it('blocks exceeded DEX thresholds and reports missing enforced metrics as incomplete', () => {
    const policy = {
      scenario: 'dex_swap',
      owner: 'user',
      profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
      executionMode: 'guarded',
      maxPriceImpactBps: 100,
      maxTwapDeviationBps: 200,
      maxReferenceDeviationBps: 150,
      maxQuoteAgeSeconds: 60,
    } as const;
    const assessment = {
      verdict: 'ALLOW',
      request: { input: { maxSlippageBps: 50 } },
      policyMetrics: {
        slippageBps: 25,
        priceImpactBps: 101,
        twapDeviationBps: 100,
        referenceDeviationBps: 50,
        quoteAgeSeconds: 8,
        routeSteps: 2,
        enforced: {
          slippageBps: true,
          priceImpactBps: true,
          twapDeviationBps: true,
          referenceDeviationBps: true,
          quoteAgeSeconds: true,
          routeSteps: true,
        },
      },
    };
    expect(evaluateTelegramPreTradeCallerPolicy(policy, 'dex_swap', assessment)).toMatchObject({
      status: 'LIMIT_EXCEEDED',
      policyVerdict: 'BLOCK',
      combinedVerdict: 'BLOCK',
    });
    expect(
      evaluateTelegramPreTradeCallerPolicy(policy, 'dex_swap', {
        ...assessment,
        policyMetrics: { ...assessment.policyMetrics, priceImpactBps: null },
      })
    ).toMatchObject({ status: 'PARTIALLY_EVALUATED', policyVerdict: 'CAUTION' });
  });

  it('rejects thresholds outside reviewed UI ranges and mismatched scenarios', () => {
    expect(
      TelegramPreTradeCallerPolicySchema.safeParse({
        scenario: 'base_lending',
        owner: 'user',
        maxProjectedLtvPct: 96,
      }).success
    ).toBe(false);
    expect(
      TelegramPreTradeCallerPolicySchema.safeParse({
        scenario: 'dex_swap',
        owner: 'user',
        profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
        executionMode: 'guarded',
        maxPriceImpactBps: 100,
        maxTwapDeviationBps: 200,
        maxReferenceDeviationBps: 150,
        maxQuoteAgeSeconds: 0,
      }).success
    ).toBe(false);
    expect(
      TelegramPreTradeCallerPolicySchema.safeParse({
        scenario: 'dex_swap',
        owner: 'user',
        profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
        executionMode: 'guarded',
        maxPriceImpactBps: 100,
        maxTwapDeviationBps: 200,
        maxReferenceDeviationBps: 150,
        maxQuoteAgeSeconds: 61,
      }).success
    ).toBe(false);
    expect(() =>
      evaluateTelegramPreTradeCallerPolicy(
        { scenario: 'base_lending', owner: 'user', maxProjectedLtvPct: 70 },
        'hyperliquid_perps',
        { verdict: 'ALLOW', projected: { ltv: 0.3 } }
      )
    ).toThrow('CALLER_POLICY_SCENARIO_MISMATCH');
  });
});
