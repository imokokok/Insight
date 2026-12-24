import { getAssetClass } from '@/lib/oracles/constants/supportedSymbols';
import { getAllActiveFeedRowsWithStatus } from '@/lib/oracles/utils/dynamicFeedResolver';
import type { OracleFeed } from '@/lib/supabase/queries';
import { ORACLE_PROVIDER_VALUES } from '@/types/oracle';

interface SymbolsData {
  symbols: string[];
  oracleSymbols: Record<string, string[]>;
  categories: Record<string, string>;
}

let cachedRows: readonly OracleFeed[] | null = null;
let cachedData: SymbolsData | null = null;

/** The resolver owns freshness and refresh. Rebuild only when its rows change. */
export async function loadSymbolsFromDatabase(): Promise<SymbolsData> {
  const { feeds, errored } = await getAllActiveFeedRowsWithStatus();
  if (errored) throw new Error('Feed registry unavailable');
  if (feeds === cachedRows && cachedData) return cachedData;

  const symbols = new Set<string>();
  const oracleSymbols: Record<string, string[]> = Object.fromEntries(
    ORACLE_PROVIDER_VALUES.map((provider) => [provider, []])
  );
  const categories: Record<string, string> = {};
  for (const feed of feeds) {
    if (!feed.is_active) continue;
    const symbol = feed.symbol.replace(/\/USD$/, '');
    const provider = feed.provider.toLowerCase();
    symbols.add(symbol);
    const providerSymbols = oracleSymbols[provider] ?? [];
    if (!providerSymbols.includes(symbol)) providerSymbols.push(symbol);
    oracleSymbols[provider] = providerSymbols;
    if (!categories[symbol]) categories[symbol] = feed.category || getAssetClass(symbol);
  }
  for (const list of Object.values(oracleSymbols)) list.sort();
  cachedRows = feeds;
  cachedData = { symbols: [...symbols].sort(), oracleSymbols, categories };
  return cachedData;
}
