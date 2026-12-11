export const INSIGHT_TELEGRAM_BOT_URL = 'https://t.me/InsightMarketCheckBot';

export type TelegramShareScenario =
  | 'base_lending'
  | 'hyperliquid_perps'
  | 'dex_swap'
  | 'prediction_market';

export type TelegramShareStartSource =
  | 'share_base_lending'
  | 'share_hyperliquid_perps'
  | 'share_dex_swap'
  | 'share_prediction_market';

export type InsightTelegramStartPayload =
  | 'account_link'
  | 'account_linked'
  | 'account_unlinked'
  | TelegramShareStartSource;

export function insightTelegramStartUrl(payload: InsightTelegramStartPayload): string {
  const url = new URL(INSIGHT_TELEGRAM_BOT_URL);
  url.searchParams.set('start', payload);
  return url.toString();
}

export function insightTelegramShareStartUrl(scenario: TelegramShareScenario): string {
  const payloads: Record<TelegramShareScenario, TelegramShareStartSource> = {
    base_lending: 'share_base_lending',
    hyperliquid_perps: 'share_hyperliquid_perps',
    dex_swap: 'share_dex_swap',
    prediction_market: 'share_prediction_market',
  };
  return insightTelegramStartUrl(payloads[scenario]);
}

export function parseInsightTelegramShareStartSource(value: unknown): {
  source: TelegramShareStartSource;
  scenario: TelegramShareScenario;
} | null {
  switch (value) {
    case 'share_base_lending':
      return { source: value, scenario: 'base_lending' };
    case 'share_hyperliquid_perps':
      return { source: value, scenario: 'hyperliquid_perps' };
    case 'share_dex_swap':
      return { source: value, scenario: 'dex_swap' };
    case 'share_prediction_market':
      return { source: value, scenario: 'prediction_market' };
    default:
      return null;
  }
}

export const INSIGHT_TELEGRAM_BILLING_URL = 'https://www.oracleinsight.xyz/settings?tab=billing';
export const INSIGHT_TELEGRAM_SETTINGS_URL =
  'https://www.oracleinsight.xyz/settings?tab=profile#telegram-link';
export const INSIGHT_TELEGRAM_SUPPORT_URL = 'https://www.oracleinsight.xyz/contact?source=telegram';
export const INSIGHT_TELEGRAM_SUPPORT_EMAIL = 'contact@oracleinsight.xyz';
