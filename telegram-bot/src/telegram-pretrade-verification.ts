import {
  evaluateTelegramPreTradeCallerPolicy,
  TelegramPreTradeCallerPolicySchema,
  type TelegramPreTradeCallerPolicy,
  type TelegramPreTradePolicyResult,
} from '../../src/lib/telegram/telegramPreTradeSchema.ts';

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Apply user-owned limits after the signed Insight assessment has verified. */
export function verifyTelegramCallerPolicy(
  rawPolicy: unknown,
  scenario: string,
  assessment: unknown
): { policy: TelegramPreTradeCallerPolicy; result: TelegramPreTradePolicyResult } | null {
  const parsed = TelegramPreTradeCallerPolicySchema.safeParse(rawPolicy);
  if (!parsed.success) throw new Error('CALLER_POLICY_INVALID');
  if (parsed.data.scenario !== scenario) throw new Error('CALLER_POLICY_SCENARIO_MISMATCH');
  if (!isRecord(assessment)) throw new Error('CALLER_POLICY_ASSESSMENT_INVALID');
  const result = evaluateTelegramPreTradeCallerPolicy(
    parsed.data,
    parsed.data.scenario,
    assessment
  );
  return { policy: parsed.data, result };
}

export function callerPolicySummary(
  rawPolicy: unknown,
  scenario: string,
  locale: 'en' | 'zh'
): string {
  const parsed = TelegramPreTradeCallerPolicySchema.safeParse(rawPolicy);
  if (!parsed.success || parsed.data.scenario !== scenario) {
    return locale === 'zh'
      ? '用户风险上限：未设置；仅运行 Insight 当前的场景检查。'
      : 'Caller limits: none set; only Insight’s configured scenario checks will run.';
  }
  const policy = parsed.data;
  if (policy.scenario === 'base_lending')
    return locale === 'zh'
      ? `用户风险上限（由你设定）：预测 LTV 不超过 ${policy.maxProjectedLtvPct}%`
      : `Your caller limit: projected LTV at or below ${policy.maxProjectedLtvPct}%`;
  return locale === 'zh'
    ? `用户风险上限（由你设定）：杠杆不超过 ${policy.maxEffectiveLeverage}×；单笔名义金额不超过 $${policy.maxOrderNotionalUsd}`
    : `Your caller limits: leverage at or below ${policy.maxEffectiveLeverage}×; order notional at or below $${policy.maxOrderNotionalUsd}`;
}

export function callerPolicyResultSummary(
  policy: TelegramPreTradeCallerPolicy,
  result: TelegramPreTradePolicyResult,
  locale: 'en' | 'zh'
): string[] {
  const checks = Array.isArray(result.checks) ? result.checks.filter(isRecord) : [];
  if (result.scenario !== policy.scenario) throw new Error('CALLER_POLICY_RESULT_MISMATCH');
  const formatValue = (value: unknown, unit: unknown) => {
    if (typeof value !== 'number' || !Number.isFinite(value))
      return locale === 'zh' ? '不可计算' : 'not evaluable';
    if (unit === 'percent') return `${value.toFixed(2)}%`;
    if (unit === 'x') return `${value.toFixed(2)}×`;
    if (unit === 'usd') return `$${value.toFixed(2)}`;
    return String(value);
  };
  const lines = checks.map((check) => {
    const name =
      check.name === 'projected_ltv'
        ? locale === 'zh'
          ? '预测 LTV'
          : 'Projected LTV'
        : check.name === 'effective_leverage'
          ? locale === 'zh'
            ? '有效杠杆'
            : 'Effective leverage'
          : locale === 'zh'
            ? '单笔名义金额'
            : 'Order notional';
    const status =
      check.status === 'within_limit'
        ? locale === 'zh'
          ? '符合上限'
          : 'within limit'
        : check.status === 'limit_exceeded'
          ? locale === 'zh'
            ? '超过上限'
            : 'limit exceeded'
          : locale === 'zh'
            ? '无法核验'
            : 'not evaluable';
    return `${name}: ${formatValue(check.observed, check.unit)} / ${formatValue(check.limit, check.unit)} · ${status}`;
  });
  const policyVerdict =
    result.policyVerdict === 'BLOCK'
      ? locale === 'zh'
        ? '阻断'
        : 'BLOCK'
      : locale === 'zh'
        ? '符合上限'
        : 'ALLOW';
  return [
    `${locale === 'zh' ? '用户策略评估' : 'Caller policy check'}: ${policyVerdict}`,
    ...lines,
    locale === 'zh'
      ? '此用户策略结果由 Telegram Bot 在核验 Insight 签名评估后单独计算，不属于 Insight 签名字段。'
      : 'The bot computed this user policy separately after verifying Insight’s signature; it is not part of Insight’s signed fields.',
  ];
}
