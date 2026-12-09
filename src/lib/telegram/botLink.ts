export const INSIGHT_TELEGRAM_BOT_URL = 'https://t.me/InsightMarketCheckBot';

export type InsightTelegramStartPayload = 'account_link' | 'account_linked' | 'account_unlinked';

export function insightTelegramStartUrl(payload: InsightTelegramStartPayload): string {
  const url = new URL(INSIGHT_TELEGRAM_BOT_URL);
  url.searchParams.set('start', payload);
  return url.toString();
}

export const INSIGHT_TELEGRAM_BILLING_URL = 'https://www.oracleinsight.xyz/settings?tab=billing';
export const INSIGHT_TELEGRAM_SETTINGS_URL =
  'https://www.oracleinsight.xyz/settings?tab=profile#telegram-link';
export const INSIGHT_TELEGRAM_SUPPORT_URL = 'https://www.oracleinsight.xyz/contact?source=telegram';
export const INSIGHT_TELEGRAM_SUPPORT_EMAIL = 'contact@oracleinsight.xyz';
