/** Bounded read-only directory for Hyperliquid HIP-3 DEXes and markets. */

import {
  HYPERLIQUID_HIP3_ORACLE_CHAIN_ID,
  hyperliquidHip3MarketProfile,
  isHyperliquidHip3ReviewedDex,
} from './hyperliquidHip3Profiles';

export const HYPERLIQUID_HIP3_INFO_URL = 'https://api.hyperliquid.xyz/info' as const;
const MAX_DEXES = 10_000;
const MAX_MARKETS = 100_000;
const MAX_PAGE_SIZE = 200;
const MAX_RESPONSE_BYTES = 4_000_000;
type JsonRecord = Record<string, unknown>;
type Fetcher = typeof fetch;

export class HyperliquidHip3CatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HyperliquidHip3CatalogError';
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function identifier(value: string, field: string): string {
  const normalized = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(normalized)) {
    throw new HyperliquidHip3CatalogError(`${field} must be a bounded Hyperliquid identifier.`);
  }
  return normalized;
}

function boundedPage(offset: number, limit: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_MARKETS) {
    throw new HyperliquidHip3CatalogError('offset is outside the supported range.');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new HyperliquidHip3CatalogError(`limit must be between 1 and ${MAX_PAGE_SIZE}.`);
  }
}

async function info(body: JsonRecord, fetcher: Fetcher, signal?: AbortSignal): Promise<unknown> {
  const timeout = new AbortController();
  const timeoutId = setTimeout(() => timeout.abort(), 8_000);
  try {
    const response = await fetcher(HYPERLIQUID_HIP3_INFO_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
    });
    if (!response.ok)
      throw new HyperliquidHip3CatalogError('Hyperliquid HIP-3 catalog is unavailable.');
    if (!response.body)
      throw new HyperliquidHip3CatalogError('Hyperliquid returned an empty HIP-3 response.');
    if (typeof response.body.getReader !== 'function') {
      // Compatibility for test/runtime Response implementations without a
      // streaming body; production Workers take the bounded stream path below.
      const text = await response.text();
      if (text.length > MAX_RESPONSE_BYTES)
        throw new HyperliquidHip3CatalogError('Hyperliquid HIP-3 response is too large.');
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new HyperliquidHip3CatalogError('Hyperliquid returned invalid HIP-3 JSON.');
      }
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let byteLength = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new HyperliquidHip3CatalogError('Hyperliquid HIP-3 response is too large.');
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    } catch {
      throw new HyperliquidHip3CatalogError('Hyperliquid returned invalid HIP-3 JSON.');
    }
  } catch (error) {
    if (error instanceof HyperliquidHip3CatalogError) throw error;
    throw new HyperliquidHip3CatalogError('Hyperliquid HIP-3 catalog is unavailable.');
  } finally {
    clearTimeout(timeoutId);
  }
}

function address(value: unknown): string | null {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value)
    ? value.toLowerCase()
    : null;
}

function optionalNumber(value: unknown, allowZero = true): number | null {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(parsed) && (allowZero ? parsed >= 0 : parsed > 0) ? parsed : null;
}

function optionalSignedNumber(value: unknown): number | null {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function dexList(value: unknown) {
  if (!Array.isArray(value) || value.length > MAX_DEXES) {
    throw new HyperliquidHip3CatalogError('Hyperliquid returned invalid perp DEX metadata.');
  }
  return value.flatMap((entry, dexIndex) => {
    if (dexIndex === 0 || !isRecord(entry) || typeof entry.name !== 'string') return [];
    const name = identifier(entry.name, 'DEX name');
    return [
      {
        name,
        fullName: typeof entry.fullName === 'string' ? entry.fullName.slice(0, 160) : null,
        deployer: address(entry.deployer),
        oracleUpdater: address(entry.oracleUpdater),
        dexIndex,
        assessmentAvailable: isHyperliquidHip3ReviewedDex(name),
        status: 'REVIEW_REQUIRED' as const,
      },
    ];
  });
}

export async function listHyperliquidHip3Dexes(
  input: {
    fetcher?: Fetcher;
    signal?: AbortSignal;
  } = {}
) {
  const dexes = dexList(await info({ type: 'perpDexs' }, input.fetcher ?? fetch, input.signal));
  return {
    schema: 'insight.hyperliquid-hip3-dex-directory.v1' as const,
    network: 'hyperliquid:mainnet' as const,
    status: 'REVIEW_REQUIRED' as const,
    dexes,
    caveats: [
      'DEX metadata is exchange-reported and does not validate a deployer oracle or settlement specification.',
      'The canonical first perp DEX is omitted; this directory lists builder-deployed HIP-3 DEXes only.',
    ],
  };
}

export async function getHyperliquidHip3MarketCatalog(input: {
  dex: string;
  offset: number;
  limit: number;
  fetcher?: Fetcher;
  now?: () => number;
  signal?: AbortSignal;
}) {
  const dexName = identifier(input.dex, 'dex');
  boundedPage(input.offset, input.limit);
  const fetcher = input.fetcher ?? fetch;
  const dexesValue = await info({ type: 'perpDexs' }, fetcher, input.signal);
  const dexes = dexList(dexesValue);
  const dexIndex = dexes.find((entry) => entry.name === dexName)?.dexIndex;
  if (dexIndex === undefined)
    throw new HyperliquidHip3CatalogError('Requested builder-deployed perp DEX was not found.');

  const contextValue = await info(
    { type: 'metaAndAssetCtxs', dex: dexName },
    fetcher,
    input.signal
  );
  if (
    !Array.isArray(contextValue) ||
    contextValue.length !== 2 ||
    !isRecord(contextValue[0]) ||
    !Array.isArray(contextValue[0].universe) ||
    contextValue[0].universe.length > MAX_MARKETS ||
    !Array.isArray(contextValue[1])
  ) {
    throw new HyperliquidHip3CatalogError('Hyperliquid returned invalid HIP-3 market contexts.');
  }
  const universe = contextValue[0].universe;
  const contexts = contextValue[1];
  if (universe.length !== contexts.length || universe.length > 10_000) {
    throw new HyperliquidHip3CatalogError(
      'HIP-3 market metadata and context indexes do not align.'
    );
  }
  const nowMs = (input.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0)
    throw new HyperliquidHip3CatalogError('Observation time is invalid.');
  const markets = universe.map((entry, marketIndex) => {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !isRecord(contexts[marketIndex])) {
      throw new HyperliquidHip3CatalogError('Hyperliquid returned invalid HIP-3 market metadata.');
    }
    const context = contexts[marketIndex] as JsonRecord;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(entry.name)) {
      throw new HyperliquidHip3CatalogError('Hyperliquid returned an invalid HIP-3 market name.');
    }
    const qualifiedCoin = entry.name.startsWith(`${dexName}:`)
      ? entry.name
      : `${dexName}:${entry.name}`;
    const coin = qualifiedCoin.slice(dexName.length + 1);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(coin)) {
      throw new HyperliquidHip3CatalogError(
        'Hyperliquid returned a market name outside the selected DEX.'
      );
    }
    const markPrice = optionalNumber(context.markPx, false);
    const oraclePrice = optionalNumber(context.oraclePx, false);
    const deviationBps =
      markPrice !== null && oraclePrice !== null
        ? ((markPrice - oraclePrice) / oraclePrice) * 10_000
        : null;
    const impactPrices =
      Array.isArray(context.impactPxs) && context.impactPxs.length === 2
        ? context.impactPxs.map((value) => optionalNumber(value, false))
        : null;
    const szDecimals = entry.szDecimals;
    if (!Number.isSafeInteger(szDecimals) || Number(szDecimals) < 0 || Number(szDecimals) > 18) {
      throw new HyperliquidHip3CatalogError('Hyperliquid returned invalid HIP-3 size decimals.');
    }
    return {
      coin,
      qualifiedCoin,
      marketIndex,
      assetIndex: 100_000 + dexIndex * 10_000 + marketIndex,
      status:
        entry.isDelisted === true ? ('MARKET_DELISTED' as const) : ('REVIEW_REQUIRED' as const),
      sizeDecimals: Number(szDecimals),
      assessmentAvailable: hyperliquidHip3MarketProfile(dexName, coin) !== null,
      assessmentOracleChainId:
        hyperliquidHip3MarketProfile(dexName, coin) !== null
          ? HYPERLIQUID_HIP3_ORACLE_CHAIN_ID
          : null,
      maxLeverage: optionalNumber(entry.maxLeverage, false),
      marginMode:
        entry.marginMode === 'strictIsolated' || entry.marginMode === 'noCross'
          ? entry.marginMode
          : null,
      onlyIsolated: typeof entry.onlyIsolated === 'boolean' ? entry.onlyIsolated : null,
      growthMode: typeof entry.growthMode === 'string' ? entry.growthMode.slice(0, 32) : null,
      markPrice,
      oraclePrice,
      markOracleDeviationBps:
        deviationBps !== null && Number.isFinite(deviationBps) ? deviationBps : null,
      fundingRate: optionalSignedNumber(context.funding),
      openInterest: optionalNumber(context.openInterest),
      dayNotionalVolume: optionalNumber(context.dayNtlVlm),
      impactPrices: impactPrices
        ? ([impactPrices[0] ?? null, impactPrices[1] ?? null] as const)
        : null,
    };
  });
  return {
    schema: 'insight.hyperliquid-hip3-market-catalog.v1' as const,
    network: 'hyperliquid:mainnet' as const,
    status: 'REVIEW_REQUIRED' as const,
    dex: { name: dexName, dexIndex },
    observedAt: new Date(nowMs).toISOString(),
    pagination: {
      offset: input.offset,
      limit: input.limit,
      total: markets.length,
      hasMore: input.offset + input.limit < markets.length,
    },
    markets: markets.slice(input.offset, input.offset + input.limit),
    caveats: [
      'Contexts are an exchange-reported snapshot without per-market order books; no market is approved for execution.',
      'HIP-3 deployers define and operate each market oracle. Verify the deployer, feed, update cadence and halt/settlement rules before using the market.',
    ],
  };
}

export const HYPERLIQUID_HIP3_CATALOG_LIMITS = {
  maxOffset: MAX_MARKETS,
  maxPageSize: MAX_PAGE_SIZE,
} as const;
