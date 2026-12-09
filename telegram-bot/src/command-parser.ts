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
  | 'check'
  | 'market'
  | 'kalshi'
  | 'evidence'
  | 'evidence-record'
  | 'link'
  | 'unlink'
  | 'account'
  | 'lending'
  | 'perp'
  | 'swap'
  | 'multi'
  | 'scenario-run';

const COMMAND_PATTERN =
  /^\/(start|help|menu|usage|status|support|privacy|language|cancel|check|market|kalshi|multi|evidence-record|evidence|link|unlink|account|lending|perp|swap)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i;

export function commandOf(text: string): { command: BotCommand; args: string } | null {
  const match = COMMAND_PATTERN.exec(text.trim());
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
    command !== 'check' &&
    command !== 'market' &&
    command !== 'kalshi' &&
    command !== 'evidence' &&
    command !== 'evidence-record' &&
    command !== 'link' &&
    command !== 'unlink' &&
    command !== 'account' &&
    command !== 'lending' &&
    command !== 'perp' &&
    command !== 'swap' &&
    command !== 'multi'
  )
    return null;
  return { command, args: match[2]?.trim() ?? '' };
}

export type MultiOutcomeVenue = 'polymarket' | 'kalshi' | 'hyperliquid_hip4';

export type MultiOutcomeSearchArgs = {
  venue: MultiOutcomeVenue;
  query: string;
  network: 'mainnet' | 'testnet';
};

/** Parse a bounded /multi venue [--testnet] search-terms request. */
export function parseMultiOutcomeSearchArgs(raw: string): MultiOutcomeSearchArgs | null {
  const parts = raw.trim().split(/\s+/);
  if (parts.length < 2 || !parts[0]) return null;
  const venueInput = parts.shift()!.toLowerCase();
  const venue: MultiOutcomeVenue | null =
    venueInput === 'polymarket' || venueInput === 'poly'
      ? 'polymarket'
      : venueInput === 'kalshi'
        ? 'kalshi'
        : ['hip4', 'hyperliquid_hip4', 'hyperliquid'].includes(venueInput)
          ? 'hyperliquid_hip4'
          : null;
  if (!venue) return null;
  let network: 'mainnet' | 'testnet' = 'mainnet';
  if (parts[0]?.toLowerCase() === '--testnet' || parts[0]?.toLowerCase() === 'testnet') {
    if (venue !== 'hyperliquid_hip4') return null;
    network = 'testnet';
    parts.shift();
  }
  const query = parts.join(' ').trim();
  if (!query || query.length > 120 || /[\u0000-\u001f\u007f]/.test(query)) return null;
  return { venue, query, network };
}
