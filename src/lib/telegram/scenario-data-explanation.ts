import type { MarketConfig, MarketScenario, ProductScope } from './market-config';

/**
 * Per-scenario market data explanation (phase 3 of the data architecture plan).
 *
 * The three-dimensional result says whether data was available, whether the
 * evidence was verified and what the risk conclusion is. This module adds the
 * market-specific reading: which market data was actually obtained, how far
 * the price moved against the reference, and where the product scope ends.
 *
 * It is descriptive only. It never changes a verdict and never widens a
 * scope: the quote-only boundary of a DEX review stays a quote-only
 * boundary no matter how good the numbers look.
 */
export const SCENARIO_DATA_EXPLANATION_SCHEMA = 'insight.telegram-scenario-data-explanation.v1';
// The perpetual lane reports nine fields, and the consensus-versus-venue
// deviation is the last of them: an eight-field cap silently dropped the one
// number the lane is required to report on its own. The cap stays as a
// rendering bound, not as a filter on the reading.
const MAX_ITEMS = 10;

export type ExplanationItem = {
  field: string;
  label: string;
  value: string | null;
  unit: string | null;
};

export type ScenarioDataExplanation = {
  schema: typeof SCENARIO_DATA_EXPLANATION_SCHEMA;
  version: 1;
  scenario: MarketScenario;
  marketConfigId: string | null;
  marketData: {
    title: string;
    items: ExplanationItem[];
  };
  priceDeviation: {
    deviationPct: number | null;
    protocolPrice: number | null;
    referencePrice: number | null;
    limitPct: number | null;
    exceeded: boolean | null;
    noteZh: string;
    noteEn: string;
  };
  scope: {
    productScope: ProductScope;
    noteZh: string;
    noteEn: string;
  };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function formatNumber(value: number | null): string | null {
  if (value === null) return null;
  if (Math.abs(value) >= 1000) return value.toFixed(2);
  if (Math.abs(value) >= 1) return value.toFixed(4);
  return value.toFixed(6);
}

function item(
  field: string,
  label: string,
  value: string | number | null,
  unit: string | null = null
): ExplanationItem {
  const text =
    value === null || value === '' ? null : typeof value === 'number' ? formatNumber(value) : value;
  return { field, label, value: text, unit };
}

function deviationLimit(
  config: MarketConfig | null | undefined,
  symbol: string | null
): number | null {
  if (!config || !symbol) return null;
  const perAsset = config.deviationRules.perAssetMaxDeviationPct[symbol];
  if (typeof perAsset === 'number') return perAsset;
  return config.deviationRules.defaultMaxDeviationPct;
}

function lendingExplanation(args: {
  assessment: Record<string, unknown>;
  config: MarketConfig | null;
}): { items: ExplanationItem[]; deviationPct: number | null; limitPct: number | null } {
  const { assessment, config } = args;
  const market = isRecord(assessment.market) ? assessment.market : {};
  const checks = isRecord(assessment.oracleChecks) ? assessment.oracleChecks : {};
  const legs = ['collateral', 'loan']
    .map((leg) => (isRecord(checks[leg]) ? checks[leg] : null))
    .filter((leg): leg is Record<string, unknown> => leg !== null);
  const deviations = legs
    .map((leg) => numberOrNull(leg.maxDeviationPct))
    .filter((value): value is number => value !== null);
  const worst = deviations.length > 0 ? Math.max(...deviations) : null;
  const symbol =
    typeof market.collateralSymbol === 'string' ? market.collateralSymbol.toUpperCase() : null;
  const items = [
    item('parameter_source', '协议参数来源', stringOrNull(market.parameterSource)),
    item('max_ltv', '最大 LTV', numberOrNull(market.maxLtv), 'ratio'),
    item('liquidation_ltv', '清算阈值', numberOrNull(market.liquidationLtv), 'ratio'),
    item('pool_identity', '池或储备身份', config?.poolOrReserveIdentity.id ?? null),
    item('leg_count', '参与价格核对的腿数', legs.length),
    item('max_leg_deviation_pct', '各腿最大价格偏差', worst, '%'),
  ];
  return { items, deviationPct: worst, limitPct: deviationLimit(config, symbol) };
}

function perpExplanation(args: {
  assessment: Record<string, unknown>;
  config: MarketConfig | null;
}): { items: ExplanationItem[]; deviationPct: number | null; limitPct: number | null } {
  const { assessment, config } = args;
  const venue = isRecord(assessment.venue) ? assessment.venue : {};
  const scope = isRecord(assessment.scope) ? assessment.scope : {};
  const deviation = numberOrNull(venue.consensusVenueDeviationPct);
  const items = [
    item('market_id', '场所市场 ID', stringOrNull(scope.marketId)),
    item('mark_price', '场所标记价格', numberOrNull(venue.markPrice), 'USD'),
    item('index_price', '场所指数价格', numberOrNull(venue.indexPrice), 'USD'),
    item('best_bid', '最优买价', numberOrNull(venue.bestBid), 'USD'),
    item('best_ask', '最优卖价', numberOrNull(venue.bestAsk), 'USD'),
    item('spread_bps', '买卖价差', numberOrNull(venue.spreadBps), 'bps'),
    item('open_interest', '未平仓量', numberOrNull(venue.openInterest)),
    item(
      'source_freshness_seconds',
      '场所数据新鲜度',
      numberOrNull(venue.sourceFreshnessSeconds),
      's'
    ),
    item('consensus_venue_deviation_pct', '共识与场所价格偏差', deviation, '%'),
  ];
  return { items, deviationPct: deviation, limitPct: deviationLimit(config, null) };
}

function dexExplanation(args: {
  assessment: Record<string, unknown>;
  config: MarketConfig | null;
}): { items: ExplanationItem[]; deviationPct: number | null; limitPct: number | null } {
  const { assessment, config } = args;
  const quote = isRecord(assessment.quote) ? assessment.quote : {};
  const market = isRecord(assessment.market) ? assessment.market : {};
  const route = Array.isArray(quote.route) ? quote.route : [];
  const items = [
    item(
      'pool_identity',
      '已审池地址',
      config?.poolOrReserveIdentity.id ?? stringOrNull(market.pool)
    ),
    item('amount_in', '输入金额', numberOrNull(quote.amountIn)),
    item('estimated_amount_out', '预期输出', numberOrNull(quote.estimatedAmountOut)),
    item('minimum_amount_out', '最小输出', numberOrNull(quote.minimumAmountOut)),
    item('price_impact_pct', '价格影响', numberOrNull(quote.priceImpactPct), '%'),
    item('price_impact_bps', '价格影响', numberOrNull(quote.priceImpactBps), 'bps'),
    item('quote_freshness_seconds', '报价新鲜度', numberOrNull(quote.sourceFreshnessSeconds), 's'),
    item('route_steps', '路由跳数', route.length),
  ];
  return { items, deviationPct: null, limitPct: null };
}

/** Build the market-specific reading of the data the assessment actually used. */
export function buildScenarioDataExplanation(args: {
  scenario: MarketScenario;
  assessment: Record<string, unknown>;
  marketConfig?: MarketConfig | null;
}): ScenarioDataExplanation {
  const { scenario, assessment } = args;
  const config = args.marketConfig ?? null;
  const scopeNote: Record<MarketScenario, [string, string]> = {
    base_lending: [
      '评估范围为受限评估：签名、回放与执行授权语义不变，本报告不构造或提交交易。',
      'Guarded assessment scope: signature, replay and execution authorization are unchanged; this report neither constructs nor submits a transaction.',
    ],
    hyperliquid_perps: [
      '评估范围为受限评估：价格偏差单独报告，本报告不构造、不授权、不提交订单。',
      'Guarded assessment scope: price deviation is reported separately; this report neither constructs, authorizes nor submits an order.',
    ],
    dex_swap: [
      '仅报价范围：报价比较通过不等于交易已获许可，也不保证成交价格与滑点。',
      'Quote-only scope: a passing quote comparison does not authorize a trade and does not guarantee the execution price or slippage.',
    ],
  };

  const title: Record<MarketScenario, string> = {
    base_lending: '协议参数与价格数据',
    hyperliquid_perps: '场所市场数据',
    dex_swap: '池报价数据',
  };

  let items: ExplanationItem[] = [];
  let deviationPct: number | null = null;
  let limitPct: number | null = null;
  if (scenario === 'base_lending') {
    const lending = lendingExplanation({ assessment, config });
    items = lending.items;
    deviationPct = lending.deviationPct;
    limitPct = lending.limitPct;
  } else if (scenario === 'hyperliquid_perps') {
    const perp = perpExplanation({ assessment, config });
    items = perp.items;
    deviationPct = perp.deviationPct;
    limitPct = perp.limitPct;
  } else {
    const dex = dexExplanation({ assessment, config });
    items = dex.items;
    deviationPct = dex.deviationPct;
    limitPct = dex.limitPct;
  }

  const exceeded = deviationPct !== null && limitPct !== null ? deviationPct > limitPct : null;
  const deviationNote = (): [string, string] => {
    if (scenario === 'dex_swap') {
      return [
        '本池报价未绑定独立参考价格来源，报价比较不构成价格一致性证明。',
        'This pool quote has no independently bound reference price source, so a quote comparison is not a price agreement proof.',
      ];
    }
    if (deviationPct === null) {
      return [
        '本次评估没有取得可比较的价格偏差数值。',
        'No comparable price deviation figure was obtained in this assessment.',
      ];
    }
    if (limitPct === null) {
      return [
        `已取得价格偏差 ${deviationPct.toFixed(4)}%，但该市场尚未登记偏差阈值上限，偏差单独报告。`,
        `A price deviation of ${deviationPct.toFixed(4)}% was observed, but no deviation limit is registered for this market; the deviation is reported on its own.`,
      ];
    }
    if (exceeded) {
      return [
        `价格偏差 ${deviationPct.toFixed(4)}% 超过该市场阈值 ${limitPct}%，价格不可采信。`,
        `The price deviation of ${deviationPct.toFixed(4)}% exceeds the ${limitPct}% limit of this market; the price is not acceptable.`,
      ];
    }
    return [
      `价格偏差 ${deviationPct.toFixed(4)}% 在该市场阈值 ${limitPct}% 之内。`,
      `The price deviation of ${deviationPct.toFixed(4)}% is within the ${limitPct}% limit of this market.`,
    ];
  };
  const [noteZh, noteEn] = deviationNote();

  return {
    schema: SCENARIO_DATA_EXPLANATION_SCHEMA,
    version: 1,
    scenario,
    marketConfigId: config?.configId ?? null,
    marketData: { title: title[scenario], items: items.slice(0, MAX_ITEMS) },
    priceDeviation: {
      deviationPct,
      protocolPrice: null,
      referencePrice: null,
      limitPct,
      exceeded,
      noteZh,
      noteEn,
    },
    scope: {
      productScope: config?.productScope ?? 'guarded_assessment',
      noteZh: scopeNote[scenario][0],
      noteEn: scopeNote[scenario][1],
    },
  };
}

/**
 * Compact, single-line, bounded rendering of the scenario explanation.
 */
export function formatScenarioDataExplanation(value: unknown, locale: 'en' | 'zh'): string | null {
  if (!isRecord(value) || value.schema !== SCENARIO_DATA_EXPLANATION_SCHEMA) return null;
  const marketData = isRecord(value.marketData) ? value.marketData : null;
  const deviation = isRecord(value.priceDeviation) ? value.priceDeviation : null;
  const scope = isRecord(value.scope) ? value.scope : null;
  if (!marketData || !deviation || !scope) return null;
  const zh = locale === 'zh';
  const items = Array.isArray(marketData.items) ? marketData.items : [];
  const filled = items.filter((row) => isRecord(row) && typeof row.value === 'string');
  const dataText = filled
    .slice(0, 4)
    .map(
      (row) => `${String(row.label)} ${String(row.value)}${row.unit ? ` ${String(row.unit)}` : ''}`
    )
    .join('，');
  const deviationText =
    typeof deviation.deviationPct === 'number'
      ? zh
        ? `价格偏差 ${deviation.deviationPct.toFixed(4)}%`
        : `price deviation ${deviation.deviationPct.toFixed(4)}%`
      : zh
        ? '价格偏差未取得'
        : 'no price deviation obtained';
  const scopeText = zh ? String(scope.noteZh ?? '') : String(scope.noteEn ?? '');
  return [zh ? String(marketData.title ?? '') : 'market data', dataText, deviationText, scopeText]
    .filter(Boolean)
    .join(' · ')
    .slice(0, 420);
}
