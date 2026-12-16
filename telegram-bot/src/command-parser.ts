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
  | 'hip4'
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
  /^\/(start|help|menu|usage|status|support|privacy|language|cancel|check|market|hip4|kalshi|multi|evidence-record|evidence|link|unlink|account|lending|perp|swap)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i;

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
    command !== 'check' &&
    command !== 'market' &&
    command !== 'hip4' &&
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

export type Hip4OutcomeArgs = {
  outcomeId: number;
  network: 'mainnet' | 'testnet';
  sideIndex: 0 | 1 | null;
};

/** Parse a direct outcome selection plus bot-internal side callback arguments. */
export function parseHip4OutcomeArgs(raw: string): Hip4OutcomeArgs | null {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 1 || parts.length > 4 || !/^(0|[1-9][0-9]{0,11})$/.test(parts[0]!))
    return null;
  const outcomeId = Number(parts.shift());
  if (!Number.isSafeInteger(outcomeId) || outcomeId < 1 || outcomeId > 1_000_000_000) return null;
  let network: 'mainnet' | 'testnet' = 'mainnet';
  let sideIndex: 0 | 1 | null = null;
  while (parts.length) {
    const flag = parts.shift()?.toLowerCase();
    if ((flag === '--testnet' || flag === 'testnet') && network === 'mainnet') {
      network = 'testnet';
    } else if (flag === '--side' && sideIndex === null) {
      const side = parts.shift();
      if (side !== '0' && side !== '1') return null;
      sideIndex = Number(side) as 0 | 1;
    } else return null;
  }
  return { outcomeId, network, sideIndex };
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
