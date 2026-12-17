export type TelegramLocale = 'en' | 'zh';

export function predictionMarketConclusion(verdict: unknown, locale: TelegramLocale): string {
  if (verdict === 'ALLOW')
    return locale === 'zh'
      ? '市场结构与报价检查未发现已配置检查项的阻断。这不评估预言机风险、现实事件概率或最终结算。'
      : 'Market structure and quote checks found no configured blocking condition. This does not assess oracle risk, real-world event probability, or final settlement.';
  if (verdict === 'CAUTION')
    return locale === 'zh'
      ? '市场规则、结构或报价有需要复核的事项；这不是事件结果预测或结算判断。'
      : 'Market rules, structure, or quotes need review. This is not an outcome forecast or settlement determination.';
  if (verdict === 'BLOCK')
    return locale === 'zh'
      ? '本次市场结构与报价检查未通过已配置的检查项；这不代表对事件结果作出判断。'
      : 'This market structure and quote check did not pass the configured checks. It makes no determination about the event outcome.';
  return locale === 'zh'
    ? '信息不足，无法评估该市场结构或报价；未判断事件结果或最终结算。'
    : 'There is not enough information to assess this market structure or quote. No event-outcome or settlement determination was made.';
}

export function multiOutcomeQuoteCaveat(venue: unknown, locale: TelegramLocale): string {
  if (venue === 'hyperliquid_hip4')
    return locale === 'zh'
      ? 'HIP-4 数值来自批量上下文中间价，没有逐 outcome 时间戳和买卖价差；它不是可成交报价。'
      : 'HIP-4 values are bulk context midpoints without per-outcome timestamps or bid/ask spreads; they are not executable quotes.';
  if (venue === 'kalshi')
    return locale === 'zh'
      ? 'Kalshi 事件报价源时间来自其 WebSocket 盘口快照（若可用）；REST 回退不提供报价源时间。此评估不独立验证结算结果。'
      : 'Kalshi event quote-source times come from its WebSocket orderbook snapshots when available; REST fallback has no quote-source time. This assessment does not independently verify settlement.';
  return '';
}

export function lendingBasisSummary(accountReadStatus: unknown, locale: TelegramLocale): string {
  if (accountReadStatus === 'observed')
    return locale === 'zh'
      ? '评估依据：你填写的变更后抵押与债务数值；已读取仓位仅作参考，不替代完整账户风险分析。'
      : 'Assessment basis: your entered post-action collateral and debt values. The observed position is context only, not a complete account-risk analysis.';
  if (accountReadStatus === 'unavailable')
    return locale === 'zh'
      ? '评估依据：公开仓位读取不可用，本次按你填写的抵押与债务数值进行情景评估。'
      : 'Assessment basis: the public position read was unavailable, so this scenario uses your entered collateral and debt values.';
  return locale === 'zh'
    ? '评估依据：你填写的抵押与债务数值进行情景评估；未读取钱包仓位。'
    : 'Assessment basis: a scenario using your entered collateral and debt values; no wallet position was read.';
}

export function scenarioFormPrompt(locale: TelegramLocale): string {
  return locale === 'zh'
    ? '还没有发起评估。请在表单中补齐必要参数；提交后 Bot 会先显示费用和确认卡，只有确认后才读取本次评估所需数据。'
    : 'No assessment has been started. Complete the required fields in the form. The bot shows the cost and a confirmation card first, and reads assessment data only after you confirm.';
}

export function scenarioFormInvalid(locale: TelegramLocale): string {
  return locale === 'zh'
    ? '参数格式或数值不完整，未发起评估，也不会使用默认值。请改用场景表单补齐必要字段。'
    : 'The values are incomplete or invalid. No assessment was started and no defaults were applied. Use the scenario form to complete the required fields.';
}

/** Turn internal assessment and billing codes into a safe, actionable user message. */
export function scenarioAssessmentFailureMessage(
  code: string,
  refundConfirmed: boolean,
  locale: TelegramLocale
): string {
  const zh = locale === 'zh';
  let message: string;

  if (code === 'CREDIT_EXHAUSTED' || code === 'INSIGHT_HTTP_402') {
    message = zh
      ? '当前可用积分不足，无法完成本次评估。请使用 /account 查看余额和费用，充值后重新打开表单。'
      : 'Available credits cannot cover this assessment. Use /account to check your balance and cost, then reopen the form after topping up.';
  } else if (code === 'TELEGRAM_ACCOUNT_NOT_LINKED') {
    message = zh
      ? 'Insight 账户绑定已失效。请使用 /link 重新绑定，再从菜单开始评估。'
      : 'Your Insight account link is no longer active. Use /link to reconnect, then start again from the menu.';
  } else if (code === 'SCENARIO_PRICE_CHANGED') {
    message = zh
      ? '评估费用已更新，本次没有开始评估。请重新打开表单并核对新费用。'
      : 'The assessment price changed, so this attempt did not start. Reopen the form and review the current cost.';
  } else if (/^(?:SCENARIO_INPUT|INVALID_SCENARIO_INPUT|INVALID_REQUEST)/.test(code)) {
    message = zh
      ? '提交的信息与当前支持的场景不匹配。请重新打开对应表单，检查必填项后再试。'
      : 'The submitted information does not match a supported scenario. Reopen the matching form, check the required fields, and try again.';
  } else if (/KEY_REGISTRY|ATTEST|SIGNATURE|TRUST|RESULT_MISMATCH/.test(code)) {
    message = zh
      ? '暂时无法验证 Insight 的签名或可信密钥，因此没有接受这份评估。请稍后重试；若持续发生请使用 /support 联系支持。'
      : 'Insight’s signature or trusted key could not be verified, so this assessment was not accepted. Try later; use /support if the problem continues.';
  } else if (/REPORT_BINDING|REQUEST_BINDING/.test(code)) {
    message = zh
      ? '返回的报告与本次请求不匹配，系统没有接受结果。请重新打开场景表单；若问题持续请使用 /support 联系支持。'
      : 'The returned report did not match this request, so the result was not accepted. Reopen the scenario form; use /support if the problem continues.';
  } else if (
    code === 'SCENARIO_SOURCE_UNAVAILABLE' ||
    code === 'INSIGHT_FETCH_FAILED' ||
    /^INSIGHT_HTTP_(?:408|429|5\d\d)$/.test(code)
  ) {
    message = zh
      ? '当前数据源或评估服务暂不可用，没有生成可信结果。请稍后重新打开场景并获取最新数据。'
      : 'A data source or the assessment service is temporarily unavailable. No trusted result was produced. Reopen the scenario later to fetch fresh data.';
  } else {
    message = zh
      ? '本次未能生成可验证的评估结果。请从 /menu 重新开始；若问题持续，请使用 /support 联系支持。'
      : 'A verifiable assessment could not be produced. Restart from /menu; use /support if the problem continues.';
  }

  const billingStatus = refundConfirmed
    ? zh
      ? '账单状态已确认：本次未扣费或已完成冲正。'
      : 'Billing is confirmed: no charge remains for this attempt.'
    : zh
      ? '暂时无法确认本次扣费或冲正状态。请先用 /account 核对余额，再联系 /support；确认前请勿重试。'
      : 'The charge or reversal could not be confirmed. Check /account, then contact /support; do not retry until the balance is clear.';

  return `${message}\n${billingStatus}`;
}
