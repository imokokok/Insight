import { AaveV3Base } from '@aave-dao/aave-address-book';
import { keccak256, toBytes } from 'viem';
import { z } from 'zod';

import { readBoundedJson, ReplayHttpUnavailableError } from './http-replay-primitives.ts';

import type { AavePilotConfig } from './aave-pilot-config.ts';

const AAVE_BASE_WETH_ASSET_ID = `eip155:8453/erc20:${AaveV3Base.ASSETS.WETH.UNDERLYING.toLowerCase()}`;
const AAVE_BASE_USDC_ASSET_ID = `eip155:8453/erc20:${AaveV3Base.ASSETS.USDC.UNDERLYING.toLowerCase()}`;

export const KRAKEN_OHLC_PROVIDER_PREFIX = 'kraken-ohlc-1m';
export const KRAKEN_OHLC_SCHEMA_VERSION = 'kraken-ohlc-1m-v1';
export const KRAKEN_OHLC_METHOD =
  'GET /public/OHLC?pair={pair}&interval=1; last completed 1m candle close';
export const KRAKEN_OHLC_MAX_AGE_SECONDS = 90;
export const KRAKEN_OHLC_LOOKBACK_SECONDS = 240;
const KRAKEN_OHLC_INTERVAL_SECONDS = 60;

/**
 * Reviewed, identity-bound independent benchmark for Aave WETH/USDC.
 * Kraken's completed 1-minute OHLC candles are immutable once the minute
 * closes (unlike a last-trade ticker), so an exact payload replay stays
 * deterministic while still carrying a real trade close and timestamp.
 */
export const AAVE_KRAKEN_BENCHMARK_FEEDS = {
  collateral: {
    pair: 'ETHUSD',
    canonicalPair: 'XETHZUSD',
    product: 'ETH-USD',
    maxDeviationPct: 0.5,
  },
  loan: {
    pair: 'USDCUSD',
    canonicalPair: 'USDCUSD',
    product: 'USDC-USD',
    maxDeviationPct: 0.25,
  },
} as const;

export type AaveBenchmarkAsset = keyof typeof AAVE_KRAKEN_BENCHMARK_FEEDS;

export const krakenOhlcResponseSchema = z.object({
  error: z.array(z.unknown()),
  result: z.record(z.string(), z.unknown()),
});

export const krakenOhlcCandleSchema = z.tuple([
  z.number().int().positive(),
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.number().int().nonnegative(),
]);

export type KrakenOhlcCandle = z.infer<typeof krakenOhlcCandleSchema>;

export function krakenBenchmarkProvider(asset: AaveBenchmarkAsset): string {
  return `${KRAKEN_OHLC_PROVIDER_PREFIX}:${AAVE_KRAKEN_BENCHMARK_FEEDS[asset].product}`;
}

/** Bounded `since` window keeps the payload small (~400B) and replayable. */
export function krakenBenchmarkEndpoint(asset: AaveBenchmarkAsset, nowMs: number): string {
  const since = Math.floor(nowMs / 1_000) - KRAKEN_OHLC_LOOKBACK_SECONDS;
  return `https://api.kraken.com/0/public/OHLC?pair=${AAVE_KRAKEN_BENCHMARK_FEEDS[asset].pair}&interval=1&since=${since}`;
}

export function isKrakenBenchmarkProvider(
  provider: string
): provider is 'kraken-ohlc-1m:ETH-USD' | 'kraken-ohlc-1m:USDC-USD' {
  return provider === 'kraken-ohlc-1m:ETH-USD' || provider === 'kraken-ohlc-1m:USDC-USD';
}

export function krakenBenchmarkAssetFromProvider(provider: string): AaveBenchmarkAsset | null {
  if (provider === 'kraken-ohlc-1m:ETH-USD') return 'collateral';
  if (provider === 'kraken-ohlc-1m:USDC-USD') return 'loan';
  return null;
}

export function krakenOhlcCandleByTime(
  payload: unknown,
  product: 'ETH-USD' | 'USDC-USD',
  candleTime: number
): KrakenOhlcCandle | null {
  const feed =
    product === 'ETH-USD'
      ? AAVE_KRAKEN_BENCHMARK_FEEDS.collateral
      : AAVE_KRAKEN_BENCHMARK_FEEDS.loan;
  const parsed = krakenOhlcResponseSchema.safeParse(payload);
  if (!parsed.success || parsed.data.error.length !== 0) return null;
  const rows = parsed.data.result[feed.canonicalPair];
  if (!Array.isArray(rows)) return null;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const candle = krakenOhlcCandleSchema.safeParse(rows[index]);
    if (candle.success && candle.data[0] === candleTime && candle.data[7] > 0) return candle.data;
  }
  return null;
}

export type KrakenBenchmarkUnavailableCode =
  | `KRAKEN_FETCH_HTTP_${number}`
  | 'KRAKEN_FETCH_TIMEOUT'
  | 'KRAKEN_CANDLE_STALE'
  | 'KRAKEN_PARSE_ERROR';

type KrakenCandleSelection =
  | {
      selected: {
        candle: KrakenOhlcCandle;
        priceUsd: number;
        observedMs: number;
        observedAt: string;
      };
      failureCode: null;
    }
  | {
      selected: null;
      failureCode: 'KRAKEN_CANDLE_STALE' | 'KRAKEN_PARSE_ERROR';
    };

function selectKrakenCandle(
  payload: unknown,
  product: 'ETH-USD' | 'USDC-USD',
  nowMs: number
): KrakenCandleSelection {
  const feed =
    product === 'ETH-USD'
      ? AAVE_KRAKEN_BENCHMARK_FEEDS.collateral
      : AAVE_KRAKEN_BENCHMARK_FEEDS.loan;
  const parsed = krakenOhlcResponseSchema.safeParse(payload);
  if (!parsed.success || parsed.data.error.length !== 0)
    return { selected: null, failureCode: 'KRAKEN_PARSE_ERROR' };
  const rows = parsed.data.result[feed.canonicalPair];
  if (!Array.isArray(rows)) return { selected: null, failureCode: 'KRAKEN_PARSE_ERROR' };
  const nowSec = Math.floor(nowMs / 1_000);
  let sawCandle = false;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const candle = krakenOhlcCandleSchema.safeParse(rows[index]);
    if (!candle.success) continue;
    sawCandle = true;
    if (candle.data[7] === 0) continue;
    const closeSec = candle.data[0] + KRAKEN_OHLC_INTERVAL_SECONDS;
    if (closeSec > nowSec) continue;
    const ageSeconds = nowSec - closeSec;
    if (ageSeconds > KRAKEN_OHLC_MAX_AGE_SECONDS)
      return { selected: null, failureCode: 'KRAKEN_CANDLE_STALE' };
    const priceUsd = Number(candle.data[4]);
    if (!Number.isFinite(priceUsd) || priceUsd <= 0)
      return { selected: null, failureCode: 'KRAKEN_PARSE_ERROR' };
    const observedMs = closeSec * 1_000;
    return {
      selected: {
        candle: candle.data,
        priceUsd,
        observedMs,
        observedAt: new Date(observedMs).toISOString(),
      },
      failureCode: null,
    };
  }
  return {
    selected: null,
    failureCode: sawCandle || rows.length === 0 ? 'KRAKEN_CANDLE_STALE' : 'KRAKEN_PARSE_ERROR',
  };
}

/** Last completed 1m candle; its close time and OHLC tuple are immutable. */
export function selectLastCompletedKrakenCandle(
  payload: unknown,
  product: 'ETH-USD' | 'USDC-USD',
  nowMs: number
): { candle: KrakenOhlcCandle; priceUsd: number; observedMs: number; observedAt: string } | null {
  return selectKrakenCandle(payload, product, nowMs).selected;
}

function krakenUnavailableCodeFromError(error: unknown): KrakenBenchmarkUnavailableCode {
  if (error instanceof ReplayHttpUnavailableError) {
    return error.status >= 100 && error.status <= 599
      ? `KRAKEN_FETCH_HTTP_${error.status}`
      : 'KRAKEN_FETCH_TIMEOUT';
  }
  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? String((error as { name?: unknown }).name)
      : '';
  if (name === 'TimeoutError' || name === 'AbortError') return 'KRAKEN_FETCH_TIMEOUT';
  if (error instanceof SyntaxError) return 'KRAKEN_PARSE_ERROR';
  if (error instanceof Error) {
    if (error.message === 'REPLAY_HTTP_TOO_LARGE') return 'KRAKEN_PARSE_ERROR';
    if (error instanceof TypeError || error.message === 'REPLAY_HTTP_UNAVAILABLE')
      return 'KRAKEN_FETCH_TIMEOUT';
  }
  return 'KRAKEN_PARSE_ERROR';
}

function logKrakenUnavailable(code: KrakenBenchmarkUnavailableCode): void {
  console.warn(`telegram.kraken_benchmark_unavailable code=${code}`);
}

/** Collect the reviewed Kraken benchmark for both Aave WETH/USDC legs. */
export async function collectKrakenAaveBenchmark(args: {
  config: AavePilotConfig;
  aaveOraclePricesUsd: { collateral: number; loan: number };
  fetchImpl?: typeof fetch;
  nowMs?: number;
}) {
  const nowMs = args.nowMs ?? Date.now();
  const fetchImpl = args.fetchImpl ?? fetch;
  return Promise.all(
    (['collateral', 'loan'] as const).map(async (asset) => {
      const feed = AAVE_KRAKEN_BENCHMARK_FEEDS[asset];
      const provider = krakenBenchmarkProvider(asset);
      const endpoint = krakenBenchmarkEndpoint(asset, nowMs);
      const expectedAssetId =
        args.config.chainId === 8453
          ? asset === 'collateral'
            ? AAVE_BASE_WETH_ASSET_ID
            : AAVE_BASE_USDC_ASSET_ID
          : `eip155:1/erc20:${asset === 'collateral' ? args.config.collateral.assetAddress : args.config.loan.assetAddress}`;
      const aavePrice = args.aaveOraclePricesUsd[asset];
      try {
        const { data, rawPayload } = await readBoundedJson(endpoint, fetchImpl, 8_192);
        const selection = selectKrakenCandle(data, feed.product, nowMs);
        if (!selection.selected) {
          logKrakenUnavailable(selection.failureCode);
          return unavailableRow(provider, endpoint, feed.product, expectedAssetId, nowMs);
        }
        if (selection.selected.observedMs > nowMs) {
          logKrakenUnavailable('KRAKEN_CANDLE_STALE');
          return unavailableRow(provider, endpoint, feed.product, expectedAssetId, nowMs);
        }
        const selected = selection.selected;
        const deviationPct =
          Number.isFinite(aavePrice) && aavePrice > 0
            ? (Math.abs(aavePrice - selected.priceUsd) / selected.priceUsd) * 100
            : null;
        const conflict = deviationPct !== null && deviationPct > feed.maxDeviationPct;
        const digest = keccak256(toBytes(rawPayload));
        return {
          status: conflict ? ('CONFLICT' as const) : ('VERIFIED' as const),
          provider,
          priceUsd: selected.priceUsd,
          deviationPct,
          observation: {
            kind: 'oracle_assessment' as const,
            provider,
            retrievedAt: new Date(nowMs).toISOString(),
            observedAt: selected.observedAt,
            source: {
              sourceType: 'http_api' as const,
              sourceId: provider,
              endpoint,
              contractAddress: null,
              method: KRAKEN_OHLC_METHOD,
              schemaVersion: KRAKEN_OHLC_SCHEMA_VERSION,
              marketId: `kraken:spot:${feed.product}`,
              assetIds: [expectedAssetId],
            },
            rawPayload,
            payloadLocator: null,
            payloadDigest: digest,
            maxAgeSeconds: KRAKEN_OHLC_MAX_AGE_SECONDS,
            verification: {
              method: 'api_payload_replay' as const,
              status: conflict ? ('failed' as const) : ('passed' as const),
              reference: conflict
                ? `Kraken public OHLC 1m last completed close;max-deviation=${feed.maxDeviationPct}%;price-deviation=${deviationPct!.toFixed(4)}% exceeds=${feed.maxDeviationPct}%`
                : `Kraken public OHLC 1m last completed close;max-deviation=${feed.maxDeviationPct}%`,
              independent: true as const,
            },
          },
        };
      } catch (error) {
        logKrakenUnavailable(krakenUnavailableCodeFromError(error));
        return unavailableRow(provider, endpoint, feed.product, expectedAssetId, nowMs);
      }
    })
  );
}

function unavailableRow(
  provider: string,
  endpoint: string,
  product: 'ETH-USD' | 'USDC-USD',
  assetId: string,
  nowMs: number
) {
  return {
    status: 'UNAVAILABLE' as const,
    provider,
    priceUsd: null,
    deviationPct: null,
    observation: {
      kind: 'oracle_assessment' as const,
      provider,
      retrievedAt: new Date(nowMs).toISOString(),
      observedAt: null,
      source: {
        sourceType: 'http_api' as const,
        sourceId: provider,
        endpoint,
        contractAddress: null,
        method: KRAKEN_OHLC_METHOD,
        schemaVersion: KRAKEN_OHLC_SCHEMA_VERSION,
        marketId: `kraken:spot:${product}`,
        assetIds: [assetId],
      },
      rawPayload: null,
      payloadLocator: null,
      payloadDigest: null,
      maxAgeSeconds: KRAKEN_OHLC_MAX_AGE_SECONDS,
      verification: {
        method: 'api_payload_replay' as const,
        status: 'not_attempted' as const,
        reference: 'unavailable:kraken_ohlc_unavailable',
        independent: true as const,
      },
    },
  };
}
