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
    ? 'Insight 市场助手\n评估借贷、永续和 DEX 场景，也可评估 Polymarket、Kalshi 和 Hyperliquid HIP-4 预测市场。在“账户与设置”中绑定 Insight 账户、查看积分和近期用量。\n所有评估均为只读；Bot 不连接钱包、不签署交易，也不下单。'
    : 'Insight Market Assistant\nAssess lending, perpetuals, and DEX scenarios, or assess prediction markets on Polymarket, Kalshi, and Hyperliquid HIP-4. Use Account & settings to link your Insight account, check credits, and view recent usage.\nAssessments are read-only. The bot never connects to a wallet, signs transactions, or places trades.';
}

export function homeKeyboard(locale: TelegramLocale): Record<string, unknown> {
  return keyboard([
    [button(locale === 'zh' ? '开始分析' : 'Start analysis', 'product:insight')],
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
    [scene('base_lending', locale === 'zh' ? '借贷协议' : 'Lending protocols')],
    [scene('dex_swap', locale === 'zh' ? 'DEX 兑换' : 'DEX swap')],
    [scene('hyperliquid_perps', locale === 'zh' ? '永续合约' : 'Perpetuals')],
    [button(locale === 'zh' ? '预测市场' : 'Prediction markets', 'scenario:prediction')],
    [backButton(locale)],
  ]);
}

function predictionText(locale: TelegramLocale): string {
  return locale === 'zh'
    ? '预测市场评估\n选择 Polymarket、Kalshi 或 Hyperliquid HIP-4。可搜索市场；HIP-4 支持按关键词查找问题组和单个 outcome，也可用 /hip4 <outcomeId> 直接选择。只有平台明确定义的互斥组可整组评估；单个合约按平台实际 side 逐项评估。'
    : 'Prediction market assessment\nChoose Polymarket, Kalshi, or Hyperliquid HIP-4 and search for markets. HIP-4 supports question groups and individual outcomes, or use /hip4 <outcomeId> directly. Only explicitly venue-defined exclusive groups can be assessed together; individual contracts use the actual sides defined by the venue.';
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
    [backButton(locale, 'insight')],
  ]);
}

function predictionVenuePage(
  venue: 'polymarket' | 'kalshi',
  locale: TelegramLocale
): NavigationPage {
  const text =
    venue === 'polymarket'
      ? locale === 'zh'
        ? 'Polymarket\n发送 event 或 market 链接，也可使用 /check <链接|slug|ID>。选择开放市场和结果后，先核对报价与积分费用，再确认评估。'
        : 'Polymarket\nSend an event or market link, or use /check <link|slug|ID>. Choose an open market and outcome, review the quote and credit cost, then confirm the assessment.'
      : locale === 'zh'
        ? 'Kalshi\n发送市场链接或使用 /kalshi <ticker>。选择 YES 或 NO，核对报价与积分费用，再确认评估。'
        : 'Kalshi\nSend a market link or use /kalshi <ticker>. Choose YES or NO, review the quote and credit cost, then confirm the assessment.';
  return {
    text,
    replyMarkup: keyboard([[backButton(locale, 'prediction')], [backButton(locale)]]),
  };
}

function accountText(locale: TelegramLocale): string {
  return locale === 'zh'
    ? '账户与设置\nBot 与 Insight API 共用同一账户积分；API Key 月度预算是额外限制。绑定或解除账户，查看积分和近期用量，或前往网页查看完整账单。'
    : 'Account & settings\nThe bot and Insight API share one account credit balance; API key monthly budgets are additional limits. Link or unlink your account, check credits and recent usage, or open the website for the full ledger.';
}

export function accountKeyboard(locale: TelegramLocale): Record<string, unknown> {
  return keyboard([
    [button(locale === 'zh' ? '绑定 Insight 账户' : 'Link Insight account', 'account:link')],
    [
      button(locale === 'zh' ? '账户与积分' : 'Account & credits', 'account:status'),
      button(locale === 'zh' ? '近期用量' : 'Recent usage', 'account:usage'),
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
  options: { scenarioAvailability?: ScenarioAvailability } = {}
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
