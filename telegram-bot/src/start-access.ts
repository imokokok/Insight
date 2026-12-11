export function privateBetaStartMessage(locale: 'en' | 'zh', chatId: number): string {
  return locale === 'zh'
    ? `此聊天尚未获准使用 Insight Bot 测试版。请联系 Bot 团队并提供此 Chat ID：${chatId}。`
    : `This chat isn't enabled for the Insight Bot beta yet. Contact the bot team and share this chat ID: ${chatId}.`;
}
