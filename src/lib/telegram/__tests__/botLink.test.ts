import {
  INSIGHT_TELEGRAM_BOT_URL,
  insightTelegramShareStartUrl,
  parseInsightTelegramShareStartSource,
} from '../botLink';

describe('Telegram scenario share entry links', () => {
  it.each([
    ['base_lending', 'share_base_lending'],
    ['hyperliquid_perps', 'share_hyperliquid_perps'],
    ['dex_swap', 'share_dex_swap'],
    ['prediction_market', 'share_prediction_market'],
  ] as const)('maps %s to a safe bot start payload', (scenario, source) => {
    const url = new URL(insightTelegramShareStartUrl(scenario));
    expect(url.origin + url.pathname).toBe(INSIGHT_TELEGRAM_BOT_URL);
    expect(url.searchParams.get('start')).toBe(source);
    expect(parseInsightTelegramShareStartSource(source)).toEqual({ source, scenario });
  });

  it('rejects arbitrary start parameters for attribution', () => {
    expect(parseInsightTelegramShareStartSource('share_other')).toBeNull();
    expect(parseInsightTelegramShareStartSource('share_base_lending&user=123')).toBeNull();
    expect(parseInsightTelegramShareStartSource(null)).toBeNull();
  });
});
