import {
  INSIGHT_TELEGRAM_BILLING_URL,
  INSIGHT_TELEGRAM_SETTINGS_URL,
  INSIGHT_TELEGRAM_SUPPORT_URL,
} from '../../src/lib/telegram/botLink.ts';

export type TelegramLocale = 'en' | 'zh';
export type InsightScenario = 'base_lending' | 'hyperliquid_perps' | 'dex_swap';

export type ScenarioAvailability = Partial<Record<InsightScenario, boolean>>;

export function localizedAssessmentReceiptUrl(reference: string, locale: TelegramLocale): string {
  const url = new URL(reference);
  url.searchParams.set('lang', locale);
  return url.toString();
}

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
    base_lending: { en: 'Fill lending form', zh: '填写借贷表单' },
    hyperliquid_perps: { en: 'Fill perpetuals form', zh: '填写永续表单' },
    dex_swap: { en: 'Fill DEX quote form', zh: '填写 DEX 报价表单' },
  };
  const formUrl = new URL(url);
  formUrl.searchParams.set('tgLaunch', 'keyboard');
  return {
    keyboard: [
      [{ text: labels[scenario][locale], web_app: { url: formUrl.toString() } }],
      [{ text: locale === 'zh' ? '返回场景列表' : 'Back to scenarios' }],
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
  target: 'home' | 'insight' | 'account' = 'home'
): Record<string, unknown> {
  const destination =
    target === 'home'
      ? 'navigation:home'
      : target === 'insight'
        ? 'product:insight'
        : 'product:account';
  return button(locale === 'zh' ? '返回' : 'Back', destination);
}

export function homeText(locale: TelegramLocale): string {
  return locale === 'zh'
    ? 'Insight 市场助手\n打开风险评估，检查借贷、永续或 DEX 报价。账户与设置可查看积分、历史记录和提醒。\n评估只读；Bot 不连接钱包、不签署交易、不下单。'
    : 'Insight Market Assistant\nOpen Risk assessment to review lending, perpetuals, or DEX quotes. Account & settings has credits, history, and reminders.\nChecks are read-only. The bot never connects a wallet, signs transactions, or places trades.';
}

export function homeKeyboard(locale: TelegramLocale): Record<string, unknown> {
  return keyboard([
    [button(locale === 'zh' ? '风险评估' : 'Risk assessment', 'product:insight')],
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
  return locale === 'zh'
    ? 'Insight 风险评估\n在同一表单选择借贷、永续或 DEX，填写参数后查看费用并确认。结果会说明判断依据、数据时效和限制。\n\n如果表单打不开，也可在聊天中发送带参数的命令。以下为示例，请替换为你的数值。\nBase Aave 借贷 /lending borrow WETH USDC 10000 2500\nHyperliquid 永续 /perp long BTC 1000 500\nBase Aerodrome 报价 /swap weth-usdc forward 0.01\n发送命令后仍需核对费用并确认。'
    : 'Insight risk assessment\nChoose lending, perpetuals, or DEX in one form. Review the cost before confirming. Results explain the evidence, timing, and limitations.\n\nIf the form does not open, send a command with your values in this chat. Examples follow.\nBase Aave lending /lending borrow WETH USDC 10000 2500\nHyperliquid perpetuals /perp long BTC 1000 500\nBase Aerodrome quote /swap weth-usdc forward 0.01\nYou will still review the cost and confirm before an assessment starts.';
}

function assessmentKeyboard(
  locale: TelegramLocale,
  urls: Partial<Record<InsightScenario, string | null>>
): Record<string, unknown> {
  const configuredUrl = Object.values(urls).find((url): url is string => typeof url === 'string');
  if (!configuredUrl) return keyboard([[backButton(locale)]]);
  const url = new URL(configuredUrl);
  url.searchParams.delete('scenario');
  url.searchParams.set('tgLaunch', 'keyboard');
  return {
    keyboard: [
      [
        {
          text: locale === 'zh' ? '打开风险评估' : 'Open risk assessment',
          web_app: { url: url.toString() },
        },
      ],
      [{ text: locale === 'zh' ? '返回场景列表' : 'Back to scenarios' }],
    ],
    resize_keyboard: true,
    one_time_keyboard: true,
  };
}

function scenarioEntryPage(
  scenario: InsightScenario,
  locale: TelegramLocale,
  url: string | null
): NavigationPage {
  const copy: Record<InsightScenario, { en: string; zh: string }> = {
    base_lending: {
      en: 'Lending risk assessment\nEnter the protocol, action, position values, and any risk limits. The result shows data time and coverage. Use the form button below the input to start; Back returns to scenarios.',
      zh: '借贷风险评估\n填写协议、操作、仓位估值和可选风险上限。结果会标明数据时间与覆盖范围。点击输入框下方的表单按钮开始，返回按钮可回到场景列表。',
    },
    hyperliquid_perps: {
      en: 'Perpetuals risk assessment\nEnter a supported venue, market, position, and any risk limits. The result shows data freshness and coverage. Use the form button below the input to start; Back returns to scenarios.',
      zh: '永续合约风险评估\n填写支持的交易场所、市场、仓位和可选风险上限。结果会标明数据时效与覆盖范围。点击输入框下方的表单按钮开始，返回按钮可回到场景列表。',
    },
    dex_swap: {
      en: 'DEX quote and route check\nEnter a supported network, route, swap amount, and limits. Results reflect the quote shown in the form. Use the form button below the input to start; Back returns to scenarios.',
      zh: 'DEX 报价与路由检查\n填写支持的网络、路线、兑换数量和阈值。结果以表单展示的报价为准。点击输入框下方的表单按钮开始，返回按钮可回到场景列表。',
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

function accountText(locale: TelegramLocale): string {
  return locale === 'zh'
    ? '账户与设置\nBot 与 Insight API 共用同一账户积分；API Key 月度预算是额外限制。查看积分、近期用量和评估历史，或发送 /history；重评提醒仅在你主动开启后发送，且不会自动评估或扣积分。'
    : 'Account & settings\nThe bot and Insight API share one account credit balance; API key monthly budgets are additional limits. Review credits, recent usage, and assessment history, or send /history. Reassessment reminders are opt-in and never run an assessment or charge credits automatically.';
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
        url: `${INSIGHT_TELEGRAM_BILLING_URL}&lang=${locale}`,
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

export function scenarioFailureKeyboard(
  scenario: InsightScenario,
  locale: TelegramLocale,
  retryAllowed: boolean,
  reassessAllowed = false
): Record<string, unknown> {
  const scenarioLabel: Record<InsightScenario, { en: string; zh: string }> = {
    base_lending: { en: 'Open lending form', zh: '重新打开借贷表单' },
    hyperliquid_perps: { en: 'Open perpetuals form', zh: '重新打开永续表单' },
    dex_swap: { en: 'Open DEX form', zh: '重新打开 DEX 表单' },
  };
  return keyboard([
    ...(reassessAllowed
      ? [[button(locale === 'zh' ? '再评估一次' : 'Assess again', `scenario-reassess:${scenario}`)]]
      : []),
    ...(retryAllowed ? [[button(scenarioLabel[scenario][locale], `scene:${scenario}`)]] : []),
    [button(locale === 'zh' ? '账户与积分' : 'Account & credits', 'account:status')],
    [{ text: locale === 'zh' ? '联系支持' : 'Contact support', url: INSIGHT_TELEGRAM_SUPPORT_URL }],
    [button(locale === 'zh' ? '返回首页' : 'Home', 'navigation:home')],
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
        replyMarkup: assessmentKeyboard(locale, options.scenarioUrls ?? {}),
      };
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
        { command: 'market', description: '查看支持的市场报价' },
        { command: 'markets', description: '查看已审核市场目录' },
        { command: 'account', description: '查看账户与积分' },
        { command: 'link', description: '绑定 Insight 账户' },
        { command: 'unlink', description: '解除 Insight 账户绑定' },
        { command: 'usage', description: '查看近期已计费评估' },
        { command: 'history', description: '查看评估历史和收据' },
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
        { command: 'market', description: 'Preview supported market quotes' },
        { command: 'markets', description: 'List reviewed markets' },
        { command: 'account', description: 'View your account and credits' },
        { command: 'link', description: 'Link your Insight account' },
        { command: 'unlink', description: 'Unlink your Insight account' },
        { command: 'usage', description: 'View recent billed assessments' },
        { command: 'history', description: 'View assessment history and receipts' },
        { command: 'status', description: 'Check account and credit service status' },
        { command: 'support', description: 'Contact Insight support' },
        { command: 'language', description: 'Change the display language' },
        { command: 'privacy', description: 'Read the privacy and data notice' },
        { command: 'cancel', description: 'Cancel a pending assessment' },
      ];
}
