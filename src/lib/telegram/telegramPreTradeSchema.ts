import { z } from 'zod';

import { evaluateSwapQuotePolicy } from '../dex/swapQuotePolicy.ts';

import {
  getTelegramDexCallerPolicyFields,
  TELEGRAM_DEX_PROFILE_IDS,
  type TelegramDexCallerPolicyField,
} from './scenario-profiles.ts';

/** User-owned limits stay separate from oracle evidence and Insight's guard verdict. */
export const TelegramPreTradeCallerPolicySchema = z.discriminatedUnion('scenario', [
  z
    .object({
      scenario: z.literal('base_lending'),
      owner: z.literal('user'),
      maxProjectedLtvPct: z.number().finite().min(0).max(95),
    })
    .strict(),
  z
    .object({
      scenario: z.literal('hyperliquid_perps'),
      owner: z.literal('user'),
      maxEffectiveLeverage: z.number().finite().min(1).max(40),
      maxOrderNotionalUsd: z.number().finite().positive().max(1_000_000_000_000),
    })
    .strict(),
  z
    .object({
      scenario: z.literal('dex_swap'),
      owner: z.literal('user'),
      profileId: z.enum([...TELEGRAM_DEX_PROFILE_IDS]),
      executionMode: z.enum(['quote_only', 'guarded']),
      maxPriceImpactBps: z.number().finite().min(0).max(1_000).optional(),
      maxTwapDeviationBps: z.number().finite().min(0).max(1_000).optional(),
      maxReferenceDeviationBps: z.number().int().min(0).max(1_000).optional(),
      maxQuoteAgeSeconds: z.number().int().min(1).max(60).optional(),
      maxRouteSteps: z.number().int().min(1).max(16).optional(),
    })
    .strict()
    .superRefine((policy, context) => {
      const required = new Set(
        getTelegramDexCallerPolicyFields(policy.profileId, policy.executionMode)
      );
      for (const field of [
        'maxPriceImpactBps',
        'maxTwapDeviationBps',
        'maxReferenceDeviationBps',
        'maxQuoteAgeSeconds',
        'maxRouteSteps',
      ] as const satisfies readonly TelegramDexCallerPolicyField[]) {
        const present = policy[field] !== undefined;
        if (required.has(field) !== present) {
          context.addIssue({
            code: 'custom',
            path: [field],
            message: required.has(field)
              ? 'This route requires a limit for every supported caller-policy metric'
              : 'This route cannot evaluate this caller-policy metric',
          });
        }
      }
    }),
]);

export type TelegramPreTradeCallerPolicy = z.infer<typeof TelegramPreTradeCallerPolicySchema>;

export interface TelegramPreTradePolicyResult {
  schema: 'insight.telegram-caller-policy-result.v1';
  owner: 'user';
  scenario: TelegramPreTradeCallerPolicy['scenario'];
  status:
    | 'WITHIN_LIMIT'
    | 'LIMIT_EXCEEDED'
    | 'NOT_EVALUABLE'
    | 'PARTIALLY_EVALUATED'
    | 'NOT_ENFORCED';
  policyVerdict: 'ALLOW' | 'CAUTION' | 'BLOCK';
  combinedVerdict: 'ALLOW' | 'CAUTION' | 'BLOCK';
  insightVerdict: 'ALLOW' | 'CAUTION' | 'BLOCK';
  checks: Array<{
    name:
      | 'projected_ltv'
      | 'effective_leverage'
      | 'order_notional'
      | 'slippage_bps'
      | 'price_impact_bps'
      | 'twap_deviation_bps'
      | 'reference_deviation_bps'
      | 'quote_age_seconds'
      | 'route_steps';
    observed: number | null;
    limit: number;
    unit: 'percent' | 'x' | 'usd' | 'bps' | 'seconds' | 'steps';
    status: 'within_limit' | 'limit_exceeded' | 'not_evaluable' | 'not_enforced';
  }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Apply caller limits to the core assessment before the combined verdict is signed. */
export function evaluateTelegramPreTradeCallerPolicy(
  rawPolicy: unknown,
  scenario: TelegramPreTradeCallerPolicy['scenario'],
  assessment: unknown
): TelegramPreTradePolicyResult {
  const policy = TelegramPreTradeCallerPolicySchema.parse(rawPolicy);
  if (policy.scenario !== scenario) throw new Error('CALLER_POLICY_SCENARIO_MISMATCH');
  const source = isRecord(assessment) ? assessment : {};
  const projected = isRecord(source.projected) ? source.projected : {};
  const insightVerdict =
    source.verdict === 'ALLOW' || source.verdict === 'CAUTION' || source.verdict === 'BLOCK'
      ? source.verdict
      : 'BLOCK';
  const checks: TelegramPreTradePolicyResult['checks'] = [];

  if (policy.scenario === 'base_lending') {
    const ltv = finite(projected.ltv);
    const projectedLtvPct = ltv !== null && ltv >= 0 ? ltv * 100 : null;
    const observedPct =
      projectedLtvPct !== null && Number.isFinite(projectedLtvPct) ? projectedLtvPct : null;
    checks.push({
      name: 'projected_ltv',
      observed: observedPct,
      limit: policy.maxProjectedLtvPct,
      unit: 'percent',
      status:
        observedPct === null
          ? 'not_evaluable'
          : observedPct > policy.maxProjectedLtvPct
            ? 'limit_exceeded'
            : 'within_limit',
    });
  } else if (policy.scenario === 'hyperliquid_perps') {
    const leverage = finite(projected.effectiveLeverage);
    const notional = finite(projected.sizeUsd);
    checks.push(
      {
        name: 'effective_leverage',
        observed: leverage !== null && leverage >= 0 ? leverage : null,
        limit: policy.maxEffectiveLeverage,
        unit: 'x',
        status:
          leverage === null || leverage < 0
            ? 'not_evaluable'
            : leverage > policy.maxEffectiveLeverage
              ? 'limit_exceeded'
              : 'within_limit',
      },
      {
        name: 'order_notional',
        observed: notional !== null && notional >= 0 ? notional : null,
        limit: policy.maxOrderNotionalUsd,
        unit: 'usd',
        status:
          notional === null || notional < 0
            ? 'not_evaluable'
            : notional > policy.maxOrderNotionalUsd
              ? 'limit_exceeded'
              : 'within_limit',
      }
    );
  } else {
    const request = isRecord(source.request) ? source.request : {};
    const input = isRecord(request.input) ? request.input : {};
    const metrics = isRecord(source.policyMetrics) ? source.policyMetrics : {};
    const enforced = isRecord(metrics.enforced) ? metrics.enforced : {};
    const slippageLimit = finite(input.maxSlippageBps);
    if (
      slippageLimit !== null &&
      (slippageLimit < 0 || slippageLimit > 1_000 || !Number.isInteger(slippageLimit))
    )
      throw new Error('CALLER_POLICY_ASSESSMENT_INVALID');
    const quotePolicy = evaluateSwapQuotePolicy({
      policy: {
        ...(slippageLimit !== null ? { maxSlippageBps: slippageLimit } : {}),
        ...(policy.maxPriceImpactBps !== undefined
          ? { maxPriceImpactBps: policy.maxPriceImpactBps }
          : {}),
        ...(policy.maxTwapDeviationBps !== undefined
          ? { maxTwapDeviationBps: policy.maxTwapDeviationBps }
          : {}),
        ...(policy.maxReferenceDeviationBps !== undefined
          ? { maxReferenceDeviationBps: policy.maxReferenceDeviationBps }
          : {}),
        ...(policy.maxQuoteAgeSeconds !== undefined
          ? { maxQuoteAgeSeconds: policy.maxQuoteAgeSeconds }
          : {}),
        ...(policy.maxRouteSteps !== undefined ? { maxRouteSteps: policy.maxRouteSteps } : {}),
      },
      metrics: {
        slippageBps: finite(metrics.slippageBps),
        priceImpactBps: finite(metrics.priceImpactBps),
        twapDeviationBps: finite(metrics.twapDeviationBps),
        referenceDeviationBps: finite(metrics.referenceDeviationBps),
        quoteAgeSeconds: finite(metrics.quoteAgeSeconds),
        routeSteps: finite(metrics.routeSteps),
      },
      enforced: {
        slippage_bps: enforced.slippageBps === true,
        price_impact_bps: enforced.priceImpactBps === true,
        twap_deviation_bps: enforced.twapDeviationBps === true,
        reference_deviation_bps: enforced.referenceDeviationBps === true,
        quote_age_seconds: enforced.quoteAgeSeconds === true,
        route_steps: enforced.routeSteps === true,
      },
    });
    return {
      schema: 'insight.telegram-caller-policy-result.v1',
      owner: 'user',
      scenario,
      status: quotePolicy.status,
      policyVerdict: quotePolicy.policyVerdict,
      combinedVerdict:
        insightVerdict === 'BLOCK' || quotePolicy.policyVerdict === 'BLOCK'
          ? 'BLOCK'
          : insightVerdict === 'CAUTION' || quotePolicy.policyVerdict === 'CAUTION'
            ? 'CAUTION'
            : 'ALLOW',
      insightVerdict,
      checks: quotePolicy.checks,
    };
  }

  const status = checks.some((check) => check.status === 'limit_exceeded')
    ? 'LIMIT_EXCEEDED'
    : checks.some((check) => check.status === 'not_evaluable')
      ? 'NOT_EVALUABLE'
      : 'WITHIN_LIMIT';
  const policyVerdict = status === 'WITHIN_LIMIT' ? 'ALLOW' : 'BLOCK';
  const combinedVerdict =
    insightVerdict === 'BLOCK' || policyVerdict === 'BLOCK'
      ? 'BLOCK'
      : insightVerdict === 'CAUTION'
        ? 'CAUTION'
        : 'ALLOW';

  return {
    schema: 'insight.telegram-caller-policy-result.v1',
    owner: 'user',
    scenario,
    status,
    policyVerdict,
    combinedVerdict,
    insightVerdict,
    checks,
  };
}
