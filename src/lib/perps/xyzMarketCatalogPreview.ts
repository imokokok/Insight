import { z } from 'zod';

import {
  lastUsEquityCoreClose,
  usEquityCoreSession,
} from '../marketSessions/usEquityCoreSession.ts';

export const XYZ_PREVIEW_SYMBOLS = ['SP500', 'XYZ100', 'GOLD', 'SILVER', 'CL', 'BRENTOIL'] as const;
export type XyzPreviewSymbol = (typeof XYZ_PREVIEW_SYMBOLS)[number];

const decimal = z
  .string()
  .regex(/^\d+(?:\.\d+)?$/)
  .refine((s) => Number.isFinite(Number(s)));
const catalog = z.tuple([
  z.object({
    universe: z
      .array(z.object({ name: z.string(), isDelisted: z.boolean().optional() }))
      .max(10000),
  }),
  z
    .array(
      z.object({
        markPx: decimal,
        oraclePx: decimal,
        dayNtlVlm: decimal,
        openInterest: decimal,
      })
    )
    .max(10000),
]);

/** Summarize venue-reported catalog data. A listed market has no independent price confirmation. */
export function parseXyzCatalogPreview(payload: unknown, symbols: readonly XyzPreviewSymbol[]) {
  const [meta, contexts] = catalog.parse(payload);
  if (meta.universe.length !== contexts.length) throw new Error('XYZ_CATALOG_LENGTH_MISMATCH');
  return symbols.map((symbol) => {
    if (!(XYZ_PREVIEW_SYMBOLS as readonly string[]).includes(symbol)) {
      throw new Error('XYZ_SYMBOL_UNKNOWN');
    }
    const matches = meta.universe.flatMap((market, index) =>
      market.name === 'xyz:' + symbol ? [{ market, index }] : []
    );
    if (matches.length > 1) throw new Error('XYZ_MARKET_AMBIGUOUS');
    if (!matches.length) return { symbol, status: 'not-listed' as const };
    const { market, index } = matches[0]!;
    const ctx = contexts[index]!;
    return {
      symbol,
      status: market.isDelisted ? ('delisted' as const) : ('listed' as const),
      market: market.name,
      catalogIndex: index,
      markPrice: ctx.markPx,
      venueOraclePrice: ctx.oraclePx,
      volume24hUsd: ctx.dayNtlVlm,
      openInterestBase: ctx.openInterest,
    };
  });
}

/** Read a single public catalog snapshot. The API does not provide a quote observation time here. */
export async function previewXyzCatalog(
  symbols: readonly XyzPreviewSymbol[] = XYZ_PREVIEW_SYMBOLS,
  fetcher: typeof fetch = fetch
) {
  const response = await fetcher('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'metaAndAssetCtxs', dex: 'xyz' }),
    signal: AbortSignal.timeout(8000),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('XYZ_CATALOG_HTTP_' + response.status);
  const body = await response.text();
  if (body.length > 4_000_000) throw new Error('XYZ_CATALOG_TOO_LARGE');
  const retrieved = new Date();
  const hasIndex = symbols.some((symbol) => symbol === 'SP500' || symbol === 'XYZ100');
  return {
    source: 'hyperliquid-xyz' as const,
    observedAt: null,
    markets: parseXyzCatalogPreview(JSON.parse(body) as unknown, symbols),
    cashSession: hasIndex
      ? {
          ...usEquityCoreSession(retrieved),
          lastScheduledClose: lastUsEquityCoreClose(retrieved),
        }
      : null,
    retrievedAt: retrieved.toISOString(),
  };
}
