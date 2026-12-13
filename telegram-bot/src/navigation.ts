import {
  INSIGHT_TELEGRAM_BILLING_URL,
  INSIGHT_TELEGRAM_SETTINGS_URL,
  INSIGHT_TELEGRAM_SUPPORT_URL,
} from '../../src/lib/telegram/botLink.ts';

export type TelegramLocale = 'en' | 'zh';
export type InsightScenario = 'base_lending' | 'hyperliquid_perps' | 'dex_swap';

export type ScenarioAvailability = Partial<Record<InsightScenario, boolean>>;

export type NavigationPage = {
  text: string;
  replyMarkup: Record<string, unknown>;
};

export function scenarioFormKeyboard(
  scenario: InsightScenario,
  url: string,
  locale: TelegramLocale
): Record<string, unknown> {
  const labels: Record<InsightScenario, { en: string; zh: string }> = {
    base_lending: { en: 'Open lending form', zh: '打开借贷表单' },
    hyperliquid_perps: { en: 'Open perpetuals form', zh: '打开永续合约表单' },
    dex_swap: { en: 'Open swap form', zh: '打开 DEX 兑换表单' },
  };
  const formUrl = new URL(url);
  formUrl.searchParams.set('tgLaunch', 'keyboard');
  return {
    keyboard: [
      [{ text: labels[scenario][locale], web_app: { url: formUrl.toString() } }],
      [{ text: '/menu' }],
    ],
    resize_keyboard: true,
    one_time_keyboard: true,
  };
}

function keyboard(rows: Record<string, unknown>[][]): Record<string, unknown> {
  return { inline_keyboard: rows };
}

function button(text: string, callback_data: string): Record<string, unknown> {
  return { text, callback_data };
}

function backButton(
  locale: TelegramLocale,
  target: 'home' | 'insight' | 'prediction' | 'account' = 'home'
): Record<string, unknown> {
  const destination =
    target === 'home'
      ? 'navigation:home'
      : target === 'insight'
        ? 'product:insight'
        : target === 'prediction'
          ? 'scenario:prediction'
          : 'product:account';
  return button(locale === 'zh' ? '返回' : 'Back', destination);
}

export function homeText(locale: TelegramLocale): string {
  return locale === 'zh'
    ? 'Insight 市场助手\n选择借贷、永续合约、DEX 交易或预测市场 Beta，查看结构、风险与报价评估。在“账户与设置”中绑定 Insight 账户、查看积分、评估历史并管理你主动开启的一次性重评提醒。\n评估只读；Bot 不连接钱包、不签署交易、不下单。'
    : 'Insight Market Assistant\nChoose lending, perpetuals, DEX swaps, or prediction markets (limited beta) for structure, risk, and quote checks. In Account & settings, link Insight, view credits and assessment history, and manage one-time reassessment reminders you opt into.\nChecks are read-only. The bot never connects a wallet, signs transactions, or places trades.';
}

export function homeKeyboard(locale: TelegramLocale): Record<string, unknown> {
  return keyboard([
    [
      button(locale === 'zh' ? '借贷风险' : 'Lending risk', 'scene:base_lending'),
      button(locale === 'zh' ? '永续合约' : 'Perpetuals', 'scene:hyperliquid_perps'),
    ],
    [
      button(locale === 'zh' ? 'DEX 交易' : 'DEX swaps', 'scene:dex_swap'),
      button(
        locale === 'zh' ? '预测市场 Beta' : 'Prediction markets · Beta',
        'scenario:prediction'
      ),
    ],
    [button(locale === 'zh' ? '账户与设置' : 'Account & settings', 'product:account')],
    [
      button(
        locale === 'zh' ? '🌐 English' : '🌐 中文',
        locale === 'zh' ? 'language:en' : 'language:zh'
      ),
    ],
  ]);
}

function insightText(locale: TelegramLocale): string {
  return locale === 'zh' ? '开始分析\n选择分析类型：' : 'Analysis\nChoose what you want to assess:';
}

function insightKeyboard(
  locale: TelegramLocale,
  available: ScenarioAvailability
): Record<string, unknown> {
  const scene = (key: InsightScenario, label: string) =>
    button(label, available[key] === false ? `scene-unavailable:${key}` : `scene:${key}`);
  return keyboard([
    [
      scene('base_lending', locale === 'zh' ? '借贷协议' : 'Lending protocols'),
      scene('hyperliquid_perps', locale === 'zh' ? '永续合约' : 'Perpetuals'),
    ],
    [scene('dex_swap', locale === 'zh' ? 'DEX 兑换' : 'DEX swap')],
    [
      button(
        locale === 'zh' ? '预测市场结构' : 'Prediction market structure',
        'scenario:prediction'
      ),
    ],
    [backButton(locale)],
  ]);
}

function scenarioEntryPage(
  scenario: InsightScenario,
  locale: TelegramLocale,
  url: string | null
): NavigationPage {
  const copy: Record<InsightScenario, { en: string; zh: string }> = {
    base_lending: {
      en: 'Lending risk assessment\nChoose a supported protocol and enter the position or action you want to check. Insight compares available protocol data with your limits and reports data time and coverage.',
      zh: '借贷风险评估\n选择支持的协议，填写需要检查的仓位或操作。Insight 会将可用协议数据与你的风险阈值比对，并标明数据时间和覆盖范围。',
    },
    hyperliquid_perps: {
      en: 'Perpetuals risk assessment\nSelect a supported venue and market, then set position and risk limits. Results use venue-specific data and clearly show its freshness and coverage.',
      zh: '永续合约风险评估\n选择支持的交易场所和市场，再填写仓位与风险阈值。结果按交易场所数据评估，并说明数据时效和覆盖范围。',
    },
    dex_swap: {
      en: 'DEX quote and route check\nChoose a supported network and route, then enter the swap amount and applicable limits. The check covers the quote and route data shown in the form.',
      zh: 'DEX 报价与路由检查\n选择支持的网络和路由，填写兑换数量及适用阈值。检查范围以表单展示的报价和路由数据为准。',
    },
  };
  return {
    text:
      url === null
        ? `${copy[scenario][locale]}\n\n${
            locale === 'zh'
              ? '此场景入口暂不可用。当前没有启动评估；请稍后重试或返回首页。'
              : 'This scenario is temporarily unavailable. No assessment was started; retry later or return home.'
          }`
        : copy[scenario][locale],
    replyMarkup: url
      ? scenarioFormKeyboard(scenario, url, locale)
      : keyboard([[backButton(locale)]]),
  };
}

function predictionText(locale: TelegramLocale): string {
  return locale === 'zh'
    ? '预测市场结构与报价检查 · Limited Beta\n选择 Polymarket、Kalshi 或 Hyperliquid HIP-4，查看已接入市场的平台关系、规则信息和可用报价；各平台覆盖范围及报价源时间以评估结果为准，未提供的数据会标为未知。HIP-4 支持搜索问题组或单个 outcome，也可用 /hip4 <outcomeId> 直接选择。只有平台明确声明互斥的结果组才会整组检查；本检查不构成预言机风险评估、不预测事件结果，也不判定最终结算。'
    : 'Prediction-market structure and quote checks · Limited Beta\nChoose Polymarket, Kalshi, or Hyperliquid HIP-4 to review connected market relationships, venue-published rules, and available quotes. Coverage and quote-source timestamps are shown per assessment; unavailable source data is marked unknown. Search HIP-4 Questions or individual outcomes, or use /hip4 <outcomeId>. Only venue-declared exclusive groups are checked together. These checks are not oracle-risk assessments, outcome forecasts, or settlement determinations.';
}

function predictionKeyboard(locale: TelegramLocale): Record<string, unknown> {
  return keyboard([
    [button('Polymarket', 'market-venue:polymarket'), button('Kalshi', 'market-venue:kalshi')],
    [button('Hyperliquid HIP-4', 'market-venue:hyperliquid_hip4')],
    [
      {
        text: locale === 'zh' ? '浏览市场' : 'Browse markets',
        url: 'https://www.oracleinsight.xyz/polymarket/markets',
      },
      {
        text: locale === 'zh' ? '查看持仓' : 'View positions',
        url: 'https://www.oracleinsight.xyz/polymarket',
      },
    ],
    [backButton(locale)],
  ]);
}

function predictionVenuePage(
  venue: 'polymarket' | 'kalshi',
  locale: TelegramLocale
): NavigationPage {
  const text =
    venue === 'polymarket'
      ? locale === 'zh'
        ? 'Polymarket 市场结构与报价检查\n发送 event 或 market 链接，或使用 /check <链接|slug|ID>。选择开放市场和结果，核对报价与费用后确认。只检查支持的市场信息，不预测事件结果。'
        : 'Polymarket structure and quote check\nSend an event or market link, or use /check <link|slug|ID>. Choose an open market and outcome, review the quote and cost, then confirm. Checks cover supported market information, not event outcomes.'
      : locale === 'zh'
        ? 'Kalshi 市场结构与报价检查\n发送市场链接或使用 /kalshi <ticker>。选择 YES 或 NO，核对报价与费用后确认。只检查支持的市场信息，不预测事件结果。'
        : 'Kalshi structure and quote check\nSend a market link or use /kalshi <ticker>. Choose YES or NO, review the quote and cost, then confirm. Checks cover supported market information, not event outcomes.';
  return {
    text,
    replyMarkup: keyboard([[backButton(locale, 'prediction')], [backButton(locale)]]),
  };
}

function accountText(locale: TelegramLocale): string {
  return locale === 'zh'
    ? '账户与设置\nBot 与 Insight API 共用同一账户积分；API Key 月度预算是额外限制。查看积分、近期用量和评估历史；重评提醒仅在你主动开启后发送，且不会自动评估或扣积分。'
    : 'Account & settings\nThe bot and Insight API share one account credit balance; API key monthly budgets are additional limits. Review credits, recent usage, and assessment history. Reassessment reminders are opt-in and never run an assessment or charge credits automatically.';
}

export function accountKeyboard(locale: TelegramLocale): Record<string, unknown> {
  return keyboard([
    [button(locale === 'zh' ? '绑定 Insight 账户' : 'Link Insight account', 'account:link')],
    [
      button(locale === 'zh' ? '账户与积分' : 'Account & credits', 'account:status'),
      button(locale === 'zh' ? '近期用量' : 'Recent usage', 'account:usage'),
    ],
    [
      button(locale === 'zh' ? '评估历史' : 'Assessment history', 'account:history'),
      button(locale === 'zh' ? '管理提醒' : 'Reminders', 'account:reminders'),
    ],
    [
      button(locale === 'zh' ? '隐私说明' : 'Privacy', 'account:privacy'),
      button(locale === 'zh' ? '语言' : 'Language', 'account:language'),
    ],
    [
      {
        text: locale === 'zh' ? '充值与完整账单' : 'Top up & full billing',
        url: INSIGHT_TELEGRAM_BILLING_URL,
      },
    ],
    [
      {
        text: locale === 'zh' ? '管理 Telegram 绑定' : 'Manage Telegram link',
        url: INSIGHT_TELEGRAM_SETTINGS_URL,
      },
    ],
    [
      button(locale === 'zh' ? '服务状态' : 'Service status', 'account:service-status'),
      { text: locale === 'zh' ? '联系支持' : 'Contact support', url: INSIGHT_TELEGRAM_SUPPORT_URL },
    ],
    [backButton(locale)],
  ]);
}

function languagePage(locale: TelegramLocale): NavigationPage {
  return {
    text: locale === 'zh' ? '选择界面语言：' : 'Choose your display language:',
    replyMarkup: keyboard([
      [button('English', 'language:en'), button('简体中文', 'language:zh')],
      [backButton(locale, 'account')],
    ]),
  };
}

export function navigationPage(
  callbackData: string,
  locale: TelegramLocale,
  options: {
    scenarioAvailability?: ScenarioAvailability;
    scenarioUrls?: Partial<Record<InsightScenario, string | null>>;
  } = {}
): NavigationPage | null {
  switch (callbackData) {
    case 'navigation:home':
      return { text: homeText(locale), replyMarkup: homeKeyboard(locale) };
    case 'product:insight':
      return {
        text: insightText(locale),
        replyMarkup: insightKeyboard(locale, options.scenarioAvailability ?? {}),
      };
    case 'scenario:prediction':
      return { text: predictionText(locale), replyMarkup: predictionKeyboard(locale) };
    case 'scene:base_lending':
      return scenarioEntryPage('base_lending', locale, options.scenarioUrls?.base_lending ?? null);
    case 'scene:hyperliquid_perps':
      return scenarioEntryPage(
        'hyperliquid_perps',
        locale,
        options.scenarioUrls?.hyperliquid_perps ?? null
      );
    case 'scene:dex_swap':
      return scenarioEntryPage('dex_swap', locale, options.scenarioUrls?.dex_swap ?? null);
    case 'venue:polymarket':
      return predictionVenuePage('polymarket', locale);
    case 'venue:kalshi':
      return predictionVenuePage('kalshi', locale);
    case 'product:account':
      return { text: accountText(locale), replyMarkup: accountKeyboard(locale) };
    case 'account:language':
      return languagePage(locale);
    default:
      return null;
  }
}

export function commandMenu(
  locale: TelegramLocale
): Array<{ command: string; description: string }> {
  return locale === 'zh'
    ? [
        { command: 'start', description: '打开 Insight 菜单' },
        { command: 'menu', description: '显示主菜单' },
        { command: 'help', description: '查看使用说明' },
        { command: 'lending', description: '评估借贷场景' },
        { command: 'perp', description: '评估永续场景' },
        { command: 'swap', description: '评估 DEX 兑换场景' },
        { command: 'check', description: '评估 Polymarket 市场' },
        { command: 'market', description: '搜索或评估预测市场' },
        { command: 'hip4', description: '评估 HIP-4 单个 outcome' },
        { command: 'kalshi', description: '评估 Kalshi 市场' },
        { command: 'multi', description: '兼容旧版多结果市场搜索' },
        { command: 'evidence', description: '获取已审核的 BLS 市场来源证据' },
        { command: 'account', description: '查看账户与积分' },
        { command: 'link', description: '绑定 Insight 账户' },
        { command: 'unlink', description: '解除 Insight 账户绑定' },
        { command: 'usage', description: '查看近期已计费评估' },
        { command: 'status', description: '查看账户与积分服务状态' },
        { command: 'support', description: '联系 Insight 支持' },
        { command: 'language', description: '切换界面语言' },
        { command: 'privacy', description: '查看隐私与数据说明' },
        { command: 'cancel', description: '取消待确认的评估' },
      ]
    : [
        { command: 'start', description: 'Open Insight menu' },
        { command: 'menu', description: 'Show the main menu' },
        { command: 'help', description: 'Read the Insight Bot usage guide' },
        { command: 'lending', description: 'Assess a lending scenario' },
        { command: 'perp', description: 'Assess a perpetuals scenario' },
        { command: 'swap', description: 'Assess a DEX swap scenario' },
        { command: 'check', description: 'Assess a Polymarket event or market' },
        { command: 'market', description: 'Search or assess prediction markets' },
        { command: 'hip4', description: 'Assess a HIP-4 outcome' },
        { command: 'kalshi', description: 'Assess a Kalshi market' },
        { command: 'multi', description: 'Legacy multi-outcome market search' },
        { command: 'evidence', description: 'Request reviewed BLS market evidence' },
        { command: 'account', description: 'View your account and credits' },
        { command: 'link', description: 'Link your Insight account' },
        { command: 'unlink', description: 'Unlink your Insight account' },
        { command: 'usage', description: 'View recent billed assessments' },
        { command: 'status', description: 'Check account and credit service status' },
        { command: 'support', description: 'Contact Insight support' },
        { command: 'language', description: 'Change the display language' },
        { command: 'privacy', description: 'Read the privacy and data notice' },
        { command: 'cancel', description: 'Cancel a pending assessment' },
      ];
}
