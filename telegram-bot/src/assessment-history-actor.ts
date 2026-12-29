/**
 * Callback messages are sent by the bot. The person who confirmed is the
 * callback sender, while a Mini App data message is sent by the user.
 */
export function assessmentHistoryUserId(
  message: { chat: { id: number }; from?: { id: number } },
  callback?: { from: { id: number } }
): number | undefined {
  const userId = callback ? callback.from.id : message.from?.id;
  return message.chat.id > 0 && userId === message.chat.id ? userId : undefined;
}
