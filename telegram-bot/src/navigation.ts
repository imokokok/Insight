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
    ? 'Insight Telegram 助手\n运行只读场景与预测市场评估；在账户菜单中管理 Insight 绑定、积分和近期用量。机器人不会连接钱包、签名或下单。'
    : 'Insight Telegram assistant\nRun read-only scenario and prediction-market assessments. Manage your Insight account link, credits, and recent usage from Account. The bot never connects to a wallet, signs, or places orders.';
}

export function homeKeyboard(locale: TelegramLocale): Record<string, unknown> {
  return keyboard([
    [button(locale === 'zh' ? '场景评估' : 'Scenario assessments', 'product:insight')],
    [button(locale === 'zh' ? '预测市场' : 'Prediction markets', 'scenario:prediction')],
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
    ? 'Insight 场景评估\n选择一个只读评估场景：'
    : 'Insight scenario assessments\nChoose a read-only assessment:';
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
  return locale === 'zh' ? '预测市场\n选择一个平台：' : 'Prediction markets\nChoose a venue:';
}

function predictionKeyboard(locale: TelegramLocale): Record<string, unknown> {
  return keyboard([
    [button('Polymarket', 'venue:polymarket'), button('Kalshi', 'venue:kalshi')],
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
        ? 'Polymarket\n发送开放的 event 或 market 链接，也可用 /check <链接|slug|ID>。先查看报价与费用，确认后才会重新获取评估数据。'
        : 'Polymarket\nSend an open event or market link, or use /check <link|slug|ID>. Review the quote and cost; fresh assessment data is fetched only after you confirm.'
      : locale === 'zh'
        ? 'Kalshi\n发送市场链接或用 /kalshi <ticker>。选择 YES/NO，查看报价与费用，确认后才会运行评估。'
        : 'Kalshi\nSend a market link or use /kalshi <ticker>. Choose YES/NO and review the quote and cost; assessment runs only after you confirm.';
  return {
    text,
    replyMarkup: keyboard([[backButton(locale, 'prediction')], [backButton(locale)]]),
  };
}

function accountText(locale: TelegramLocale): string {
  return locale === 'zh'
    ? '账户与设置\n管理 Insight 账户绑定、积分、近期用量和 Bot 偏好。'
    : 'Account & settings\nManage your Insight account link, credits, recent usage, and bot preferences.';
}

function accountKeyboard(locale: TelegramLocale): Record<string, unknown> {
  return keyboard([
    [button(locale === 'zh' ? '绑定 Insight 账户' : 'Link Insight account', 'account:link')],
    [
      button(locale === 'zh' ? '积分与账户' : 'Credits & account', 'account:status'),
      button(locale === 'zh' ? '近期用量' : 'Recent usage', 'account:usage'),
    ],
    [
      button(locale === 'zh' ? '隐私说明' : 'Privacy', 'account:privacy'),
      button(locale === 'zh' ? '语言' : 'Language', 'account:language'),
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
        { command: 'menu', description: '打开主菜单' },
        { command: 'help', description: '查看使用说明' },
        { command: 'language', description: '切换界面语言' },
        { command: 'account', description: '查看积分与账户' },
        { command: 'usage', description: '查看近期用量' },
        { command: 'privacy', description: '查看隐私说明' },
        { command: 'cancel', description: '取消待确认步骤' },
      ]
    : [
        { command: 'start', description: 'Open Insight menu' },
        { command: 'menu', description: 'Open the main menu' },
        { command: 'help', description: 'How to use this bot' },
        { command: 'language', description: 'Change display language' },
        { command: 'account', description: 'View credits and account' },
        { command: 'usage', description: 'View recent usage' },
        { command: 'privacy', description: 'Read the privacy notice' },
        { command: 'cancel', description: 'Cancel pending steps' },
      ];
}
