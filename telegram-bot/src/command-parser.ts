export type BotCommand =
  | 'start'
  | 'help'
  | 'menu'
  | 'usage'
  | 'status'
  | 'support'
  | 'privacy'
  | 'language'
  | 'cancel'
  | 'market'
  | 'link'
  | 'unlink'
  | 'account'
  | 'lending'
  | 'perp'
  | 'swap'
  | 'scenario-run';

const COMMAND_PATTERN =
  /^\/(start|help|menu|usage|status|support|privacy|language|cancel|market|link|unlink|account|lending|perp|swap)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i;

export function commandOf(text: string): { command: BotCommand; args: string } | null {
  const normalizedText = text.trim();
  if (normalizedText === '返回场景列表' || normalizedText.toLowerCase() === 'back to scenarios') {
    return { command: 'menu', args: '' };
  }
  const match = COMMAND_PATTERN.exec(normalizedText);
  if (!match) return null;
  const command = match[1]?.toLowerCase();
  if (
    command !== 'start' &&
    command !== 'help' &&
    command !== 'menu' &&
    command !== 'usage' &&
    command !== 'status' &&
    command !== 'support' &&
    command !== 'privacy' &&
    command !== 'language' &&
    command !== 'cancel' &&
    command !== 'market' &&
    command !== 'link' &&
    command !== 'unlink' &&
    command !== 'account' &&
    command !== 'lending' &&
    command !== 'perp' &&
    command !== 'swap'
  )
    return null;
  return { command, args: match[2]?.trim() ?? '' };
}
