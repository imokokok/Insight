import { z } from 'zod';

/**
 * Conditional Extended exchange (RedStone-backed) market reference reader for
 * `SP500` (`SPX500m-USD`) and `BRENTOIL` (`XBR-USD`).
 *
 * Design constraints from the 2026-12-26 Feed audit:
 * - Batches both markets into a single public HTTP GET request (no API key).
 * - Preserves source identity, `status`, `isOffHours`, and `tradingHours`.
 * - Off-hours prices may fall back to Extended's own order book per RedStone
 *   docs, so observations are flagged conditional (`affectsVerdict: false`).
 * - `TECH100m-USD` is intentionally excluded from `XYZ100` substitution because
 *   Nasdaq-100 does not match trade[XYZ]'s proprietary XYZ100 index formula.
 */

export const EXTENDED_MARKETS_ENDPOINT =
  'https://api.starknet.extended.exchange/api/v1/info/markets';

export const EXTENDED_USER_AGENT = 'InsightFeedReference/1.0';

export const EXTENDED_REFERENCE_SPECS = {
  SP500: {
    market: 'SPX500m-USD',
    provider: 'extended-redstone:SPX500m-USD',
    marketId: 'extended:perp:SPX500m-USD',
    basis: 'futures-converted-index',
    caveat:
      'Extended SPX500m-USD tracks a futures-converted S&P 500 index; off-hours quotes may reflect exchange order book pricing.',
  },
  CL: {
    market: 'WTI-USD',
    provider: 'extended-redstone:WTI-USD',
    marketId: 'extended:perp:WTI-USD',
    basis: 'roll-schedule-unverified',
    caveat:
      'Extended WTI-USD roll weights are not yet reconciled against trade[XYZ] CL roll schedules; off-hours quotes may reflect exchange order book pricing.',
  },
  BRENTOIL: {
    market: 'XBR-USD',
    provider: 'extended-redstone:XBR-USD',
    marketId: 'extended:perp:XBR-USD',
    basis: 'roll-schedule-unverified',
    caveat:
      'Extended XBR-USD roll weights are not yet reconciled against trade[XYZ] BRENTOIL roll schedules; off-hours quotes may reflect exchange order book pricing.',
  },
} as const;

export type ExtendedReferenceAsset = keyof typeof EXTENDED_REFERENCE_SPECS;

export type ExtendedReferenceStatus = 'active_conditional' | 'off_hours_conditional' | 'inactive';

export interface XyzExtendedReference {
  asset: ExtendedReferenceAsset;
  market: string;
  provider: string;
  marketId: string;
  endpoint: string;
  indexPrice: number | null;
  markPrice: number | null;
  referencePrice: number | null;
  marketStatus: string;
  isOffHours: boolean | null;
  tradingHours: string | null;
  referenceStatus: ExtendedReferenceStatus;
  basis: (typeof EXTENDED_REFERENCE_SPECS)[ExtendedReferenceAsset]['basis'];
  caveat: string;
  retrievedAt: string;
  purpose: 'conditional-external-reference';
  affectsVerdict: false;
}

const numericString = z
  .union([z.string(), z.number()])
  .transform((value) => (typeof value === 'number' ? value : Number(value)))
  .refine((value) => Number.isFinite(value) && value > 0);

const extendedMarketRowSchema = z
  .object({
    name: z.string().min(1),
    status: z.string().min(1),
    isOffHours: z.boolean().optional(),
    tradingHours: z.string().optional(),
    marketStats: z
      .object({
        indexPrice: numericString.optional(),
        markPrice: numericString.optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const extendedResponseSchema = z.object({
  status: z.literal('OK'),
  data: z.array(extendedMarketRowSchema).max(20),
});

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('Extended reference response exceeds its byte limit');
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Extended reference response exceeds its byte limit');
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function buildExtendedMarketsUrl(
  assets: readonly ExtendedReferenceAsset[] = ['SP500', 'CL', 'BRENTOIL']
): string {
  const uniqueAssets = [...new Set(assets)];
  const params = new URLSearchParams();
  for (const asset of uniqueAssets) {
    params.append('market', EXTENDED_REFERENCE_SPECS[asset].market);
  }
  return `${EXTENDED_MARKETS_ENDPOINT}?${params.toString()}`;
}

/**
 * Fetch conditional Extended pricing references in a single batched HTTP GET.
 * Fails closed: returns an empty record on any HTTP, size, or schema failure.
 */
export async function readXyzExtendedReferences(
  assets: readonly ExtendedReferenceAsset[] = ['SP500', 'CL', 'BRENTOIL'],
  fetcher: typeof fetch = fetch,
  nowMs = Date.now()
): Promise<Partial<Record<ExtendedReferenceAsset, XyzExtendedReference>>> {
  const uniqueAssets = [...new Set(assets)].filter((asset): asset is ExtendedReferenceAsset =>
    Object.hasOwn(EXTENDED_REFERENCE_SPECS, asset)
  );
  if (uniqueAssets.length === 0 || !Number.isSafeInteger(nowMs)) return {};

  const endpoint = buildExtendedMarketsUrl(uniqueAssets);
  try {
    const response = await fetcher(endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': EXTENDED_USER_AGENT,
      },
      signal: AbortSignal.timeout(6_000),
      cache: 'no-store',
    });
    if (!response.ok) return {};
    const rawText = await readBoundedText(response, 65_536);
    const parsed = extendedResponseSchema.parse(JSON.parse(rawText) as unknown);
    const rowsByMarket = new Map(parsed.data.map((row) => [row.name, row]));
    const retrievedAt = new Date(nowMs).toISOString();
    const result: Partial<Record<ExtendedReferenceAsset, XyzExtendedReference>> = {};

    for (const asset of uniqueAssets) {
      const spec = EXTENDED_REFERENCE_SPECS[asset];
      const row = rowsByMarket.get(spec.market);
      if (!row) continue;

      const indexPrice = row.marketStats?.indexPrice ?? null;
      const markPrice = row.marketStats?.markPrice ?? null;
      const referencePrice = indexPrice ?? markPrice;
      const isOffHours = typeof row.isOffHours === 'boolean' ? row.isOffHours : null;
      const referenceStatus: ExtendedReferenceStatus =
        row.status !== 'ACTIVE' || referencePrice === null
          ? 'inactive'
          : isOffHours === true
            ? 'off_hours_conditional'
            : 'active_conditional';

      result[asset] = {
        asset,
        market: spec.market,
        provider: spec.provider,
        marketId: spec.marketId,
        endpoint,
        indexPrice,
        markPrice,
        referencePrice,
        marketStatus: row.status,
        isOffHours,
        tradingHours: row.tradingHours ?? null,
        referenceStatus,
        basis: spec.basis,
        caveat: spec.caveat,
        retrievedAt,
        purpose: 'conditional-external-reference',
        affectsVerdict: false,
      };
    }

    return result;
  } catch {
    return {};
  }
}

export async function readXyzExtendedReference(
  asset: ExtendedReferenceAsset,
  fetcher: typeof fetch = fetch,
  nowMs = Date.now()
): Promise<XyzExtendedReference | null> {
  const results = await readXyzExtendedReferences([asset], fetcher, nowMs);
  return results[asset] ?? null;
}

export interface ExtendedNasdaq100IndicativeReference {
  market: 'TECH100m-USD';
  provider: 'extended-redstone:TECH100m-USD';
  marketId: 'extended:perp:TECH100m-USD';
  endpoint: string;
  indexPrice: number | null;
  markPrice: number | null;
  referencePrice: number | null;
  marketStatus: string;
  isOffHours: boolean | null;
  tradingHours: string | null;
  referenceStatus: ExtendedReferenceStatus;
  indicativeOnly: true;
  /** Explicitly never substitutes for trade[XYZ] XYZ100 proprietary index. */
  substitutesFor: null;
  caveat: string;
  retrievedAt: string;
  affectsVerdict: false;
}

/**
 * Fetch Extended TECH100m-USD strictly as an indicative Nasdaq-100 context
 * reference. It does NOT substitute for `XYZ100`, which tracks trade[XYZ]'s
 * proprietary U.S. 100 index (spot index during cash session, cost-of-carry
 * discounted CME NQ futures outside cash session).
 */
export async function readXyzExtendedNasdaq100Indicative(
  fetcher: typeof fetch = fetch,
  nowMs = Date.now()
): Promise<ExtendedNasdaq100IndicativeReference | null> {
  if (!Number.isSafeInteger(nowMs)) return null;
  const endpoint = `${EXTENDED_MARKETS_ENDPOINT}?market=TECH100m-USD`;
  try {
    const response = await fetcher(endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': EXTENDED_USER_AGENT,
      },
      signal: AbortSignal.timeout(6_000),
      cache: 'no-store',
    });
    if (!response.ok) return null;
    const rawText = await readBoundedText(response, 65_536);
    const parsed = extendedResponseSchema.parse(JSON.parse(rawText) as unknown);
    const row = parsed.data.find((entry) => entry.name === 'TECH100m-USD');
    if (!row) return null;
    const indexPrice = row.marketStats?.indexPrice ?? null;
    const markPrice = row.marketStats?.markPrice ?? null;
    const referencePrice = indexPrice ?? markPrice;
    const isOffHours = typeof row.isOffHours === 'boolean' ? row.isOffHours : null;
    const referenceStatus: ExtendedReferenceStatus =
      row.status !== 'ACTIVE' || referencePrice === null
        ? 'inactive'
        : isOffHours === true
          ? 'off_hours_conditional'
          : 'active_conditional';
    return {
      market: 'TECH100m-USD',
      provider: 'extended-redstone:TECH100m-USD',
      marketId: 'extended:perp:TECH100m-USD',
      endpoint,
      indexPrice,
      markPrice,
      referencePrice,
      marketStatus: row.status,
      isOffHours,
      tradingHours: row.tradingHours ?? null,
      referenceStatus,
      indicativeOnly: true,
      substitutesFor: null,
      caveat:
        'Indicative Nasdaq-100 reference only; does not replace trade[XYZ] XYZ100 proprietary index.',
      retrievedAt: new Date(nowMs).toISOString(),
      affectsVerdict: false,
    };
  } catch {
    return null;
  }
}
