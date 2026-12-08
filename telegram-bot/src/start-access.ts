export function privateBetaStartMessage(locale: 'en' | 'zh', chatId: number): string {
  return locale === 'zh'
    ? `此 Telegram 聊天尚未获准使用本 Bot。请联系管理员开通，并提供你的 Chat ID：${chatId}。`
    : `This Telegram chat is not enabled for the private beta yet. Contact the bot owner and provide your chat ID: ${chatId}.`;
}
