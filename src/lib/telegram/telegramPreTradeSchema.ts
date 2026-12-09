import { z } from 'zod';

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
]);

export type TelegramPreTradeCallerPolicy = z.infer<typeof TelegramPreTradeCallerPolicySchema>;

export interface TelegramPreTradePolicyResult {
  schema: 'insight.telegram-caller-policy-result.v1';
  owner: 'user';
  scenario: TelegramPreTradeCallerPolicy['scenario'];
  status: 'WITHIN_LIMIT' | 'LIMIT_EXCEEDED' | 'NOT_EVALUABLE';
  policyVerdict: 'ALLOW' | 'BLOCK';
  combinedVerdict: 'ALLOW' | 'CAUTION' | 'BLOCK';
  insightVerdict: 'ALLOW' | 'CAUTION' | 'BLOCK';
  checks: Array<{
    name: 'projected_ltv' | 'effective_leverage' | 'order_notional';
    observed: number | null;
    limit: number;
    unit: 'percent' | 'x' | 'usd';
    status: 'within_limit' | 'limit_exceeded' | 'not_evaluable';
  }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Apply a caller's limits only to an already verified Insight assessment. */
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
  } else {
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
