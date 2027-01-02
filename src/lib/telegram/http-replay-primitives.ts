import { keccak256, toBytes } from 'viem';
import { z } from 'zod';

import {
  AAVE_KRAKEN_BENCHMARK_FEEDS,
  isKrakenBenchmarkProvider,
  KRAKEN_OHLC_MAX_AGE_SECONDS,
  KRAKEN_OHLC_METHOD,
  KRAKEN_OHLC_SCHEMA_VERSION,
  krakenOhlcCandleByTime,
  krakenOhlcCandleSchema,
  krakenOhlcResponseSchema,
} from './kraken-benchmark.ts';

import type { TelegramAssessmentEvidenceContractV3 } from './evidence-contract.ts';

type Observation = TelegramAssessmentEvidenceContractV3['observations'][number];

const REQUEST_TIMEOUT_MS = 8_000;

/**
 * Bounded backoff before the single allowed retry of a transient upstream
 * failure (429, 5xx, or aborted/timed-out fetch). None of these returned an
 * executed comparison result, so retrying once does not relax identity,
 * freshness, or price-deviation semantics; it only removes infrastructure
 * flake from verdicts.
 */
export const RETRY_429_BACKOFF_MS = 400;
const TICKER_MAX_BYTES = 8_192;

const coinbaseTickerSchema = z.object({
  price: z.string().regex(/^\d+(?:\.\d+)?$/),
  time: z.string().datetime({ offset: true }),
});

/** Non-2xx (or bodyless) HTTP response; carries the status for bounded diagnostics. */
export class ReplayHttpUnavailableError extends Error {
  readonly status: number;
  constructor(status: number) {
    super('REPLAY_HTTP_UNAVAILABLE');
    this.name = 'ReplayHttpUnavailableError';
    this.status = status;
  }
}

export async function readBoundedJson(
  url: string,
  fetchImpl: typeof fetch,
  maxBytes: number,
  init?: RequestInit
): Promise<{ data: unknown; rawPayload: string }> {
  const attempt = () =>
    fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: 'no-store',
    });
  // Transient upstream failures no longer fail a whole replay: retry exactly
  // once after a short bounded backoff. 429, 5xx and aborted fetches never
  // returned an executed comparison result, so comparison semantics are
  // unchanged; other 4xx responses (e.g. 404) still fail immediately.
  let response: Response | null = null;
  for (let retry = 0; retry < 2; retry += 1) {
    try {
      response = await attempt();
      const status = typeof response.status === 'number' ? response.status : 0;
      if (status === 429 || (status >= 500 && status <= 599)) {
        if (retry === 0) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_429_BACKOFF_MS));
          continue;
        }
        throw new ReplayHttpUnavailableError(status);
      }
      break;
    } catch (error) {
      if (error instanceof ReplayHttpUnavailableError) throw error;
      if (retry === 0) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_429_BACKOFF_MS));
        continue;
      }
      throw error;
    }
  }
  if (!response) throw new ReplayHttpUnavailableError(0);
  if (!response.ok || !response.body)
    throw new ReplayHttpUnavailableError(typeof response.status === 'number' ? response.status : 0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('REPLAY_HTTP_TOO_LARGE');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const rawPayload = Buffer.concat(chunks).toString('utf8');
  return { data: JSON.parse(rawPayload) as unknown, rawPayload };
}

/**
 * Latest-value HTTP sources (public last-trade tickers, live order books)
 * cannot be replayed by byte equality: every trade or book update moves the
 * response, so exact-match replay fails in production even when the source is
 * perfectly healthy. Replay instead proves source identity (unchanged checks:
 * provider, endpoint, method, captured-payload digest) plus time and price
 * continuity with the captured payload: the replayed latest value must be at
 * or after the captured one, within the replay window, and inside a small
 * deviation band (stablecoins tighter than volatile crypto).
 */
export const LATEST_VALUE_REPLAY_WINDOW_SECONDS = 120;
const COINBASE_REPLAY_MAX_DEVIATION_BPS = 150;
const COINBASE_STABLECOIN_REPLAY_MAX_DEVIATION_BPS = 25;

export function deviationBps(replayed: number, captured: number): number {
  return (Math.abs(replayed - captured) / captured) * 10_000;
}

/** Replay a Coinbase Exchange ticker against product identity and price/time continuity. */
type PrimitiveReplayOptions = {
  fetchImpl?: typeof fetch;
  nowMs?: number;
  replayFailureReasons?: string[];
};

export async function verifyCoinbaseExchangeTickerReplay(
  row: Observation,
  options: PrimitiveReplayOptions = {}
): Promise<boolean> {
  const fail = (code: string): false => {
    options.replayFailureReasons?.push(`coinbase:${code}`);
    return false;
  };
  const match = /^coinbase-exchange-ticker:([A-Z0-9]+-USD)$/.exec(row.provider);
  if (!match) return fail('provider');
  const product = match[1];
  if (
    row.kind !== 'oracle_assessment' ||
    row.source.sourceType !== 'http_api' ||
    row.source.sourceId !== row.provider ||
    row.source.marketId !== `coinbase:spot:${product}` ||
    row.source.schemaVersion !== 'coinbase-exchange-ticker-v1' ||
    row.source.method !== 'GET /products/{product}/ticker; public last trade' ||
    row.verification.method !== 'api_payload_replay' ||
    row.rawEvidence.payload === null ||
    row.rawEvidence.digest === null ||
    keccak256(toBytes(row.rawEvidence.payload)).toLowerCase() !==
      row.rawEvidence.digest.toLowerCase()
  )
    return fail('identity');
  let endpoint: URL;
  try {
    endpoint = new URL(row.source.endpoint ?? '');
  } catch {
    return fail('endpoint');
  }
  if (
    endpoint.origin !== 'https://api.exchange.coinbase.com' ||
    endpoint.pathname !== `/products/${product}/ticker`
  )
    return fail('endpoint_identity');
  let captured: unknown;
  try {
    captured = JSON.parse(row.rawEvidence.payload);
  } catch {
    return fail('payload_json');
  }
  const parsedCaptured = coinbaseTickerSchema.safeParse(captured);
  if (!parsedCaptured.success) return fail('payload_schema');
  const capturedMs = Date.parse(parsedCaptured.data.time);
  if (!Number.isFinite(capturedMs) || new Date(capturedMs).toISOString() !== row.observedAt)
    return fail('observed_at');
  const nowMs = options.nowMs ?? Date.now();
  if (capturedMs > nowMs || nowMs - capturedMs > LATEST_VALUE_REPLAY_WINDOW_SECONDS * 1_000)
    return fail('capture_window');
  try {
    const { data } = await readBoundedJson(
      endpoint.toString(),
      options.fetchImpl ?? fetch,
      TICKER_MAX_BYTES
    );
    const replayed = coinbaseTickerSchema.safeParse(data);
    if (!replayed.success) return fail('replay_schema');
    const replayedMs = Date.parse(replayed.data.time);
    if (
      !Number.isFinite(replayedMs) ||
      replayedMs < capturedMs ||
      replayedMs - capturedMs > LATEST_VALUE_REPLAY_WINDOW_SECONDS * 1_000
    )
      return fail('replay_time');
    const replayedPrice = Number(replayed.data.price);
    const capturedPrice = Number(parsedCaptured.data.price);
    if (!Number.isFinite(replayedPrice) || replayedPrice <= 0 || capturedPrice <= 0)
      return fail('price_non_positive');
    const maxDeviationBps =
      product === 'USDC-USD'
        ? COINBASE_STABLECOIN_REPLAY_MAX_DEVIATION_BPS
        : COINBASE_REPLAY_MAX_DEVIATION_BPS;
    return deviationBps(replayedPrice, capturedPrice) <= maxDeviationBps ? true : fail('deviation');
  } catch {
    return fail('http');
  }
}

/**
 * Replay a Kraken 1m completed OHLC candle against the exact captured candle
 * tuple. Completed Kraken candles are immutable, so the exact tuple match is
 * deterministic and still fails closed if the source or endpoint changes.
 */
function transportFailureTag(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  if (!(error instanceof Error)) return 'fetch_error';
  if (error.message === 'REPLAY_HTTP_TOO_LARGE') return 'too_large';
  if (error.message.startsWith('REPLAY_HTTP_UNAVAILABLE')) return 'http_unavailable';
  return 'fetch_error';
}

export async function verifyKrakenOhlc1mReplay(
  row: Observation,
  options: PrimitiveReplayOptions = {}
): Promise<boolean> {
  const fail = (code: string): false => {
    options.replayFailureReasons?.push(`kraken:${code}`);
    return false;
  };
  if (!isKrakenBenchmarkProvider(row.provider)) return fail('provider');
  const product = row.provider === 'kraken-ohlc-1m:ETH-USD' ? 'ETH-USD' : 'USDC-USD';
  const feed =
    product === 'ETH-USD'
      ? AAVE_KRAKEN_BENCHMARK_FEEDS.collateral
      : AAVE_KRAKEN_BENCHMARK_FEEDS.loan;
  if (
    row.kind !== 'oracle_assessment' ||
    row.source.sourceType !== 'http_api' ||
    row.source.sourceId !== row.provider ||
    row.source.marketId !== `kraken:spot:${product}` ||
    row.source.schemaVersion !== KRAKEN_OHLC_SCHEMA_VERSION ||
    row.source.method !== KRAKEN_OHLC_METHOD ||
    row.verification.method !== 'api_payload_replay' ||
    row.maxAgeSeconds !== KRAKEN_OHLC_MAX_AGE_SECONDS ||
    row.rawEvidence.payload === null ||
    row.rawEvidence.digest === null ||
    keccak256(toBytes(row.rawEvidence.payload)).toLowerCase() !==
      row.rawEvidence.digest.toLowerCase()
  )
    return false;
  let endpoint: URL;
  try {
    endpoint = new URL(row.source.endpoint ?? '');
  } catch {
    return fail('endpoint');
  }
  if (
    endpoint.origin !== 'https://api.kraken.com' ||
    endpoint.pathname !== '/0/public/OHLC' ||
    endpoint.searchParams.get('pair') !== feed.pair ||
    endpoint.searchParams.get('interval') !== '1'
  )
    return fail('endpoint_identity');
  const observedMs = Date.parse(row.observedAt ?? '');
  const nowMs = options.nowMs ?? Date.now();
  const sinceRaw = endpoint.searchParams.get('since');
  const since = sinceRaw !== null && /^(0|[1-9][0-9]*)$/.test(sinceRaw) ? Number(sinceRaw) : null;
  if (since === null || since > nowMs / 1_000 || nowMs / 1_000 - since > 600)
    return fail('since_window');
  if (
    !Number.isFinite(observedMs) ||
    observedMs > nowMs ||
    nowMs - observedMs > KRAKEN_OHLC_MAX_AGE_SECONDS * 1_000
  )
    return fail('capture_window');
  let captured: unknown;
  try {
    captured = JSON.parse(row.rawEvidence.payload);
  } catch {
    return fail('payload_json');
  }
  const capturedCandle = krakenOhlcCandleByTime(captured, product, observedMs / 1_000 - 60);
  const parsedCaptured = krakenOhlcResponseSchema.safeParse(captured);
  if (!capturedCandle || !parsedCaptured.success || Number(capturedCandle[4]) <= 0)
    return fail('payload_candle');
  // The completed candle tuple is immutable: retrying once can only fetch the
  // same bytes again or fail, never turn a mismatching candle into a matching
  // one. It only removes Kraken API-level rate limits (returned with HTTP 200
  // and a non-empty `error` array) and transient partial responses.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { data } = await readBoundedJson(
        endpoint.toString(),
        options.fetchImpl ?? fetch,
        TICKER_MAX_BYTES
      );
      const replayed = krakenOhlcCandleSchema.safeParse(
        krakenOhlcCandleByTime(data, product, capturedCandle[0])
      );
      if (replayed.success)
        return (
          (JSON.stringify(replayed.data) === JSON.stringify(capturedCandle) &&
            replayed.data[4] === capturedCandle[4]) ||
          fail('tuple_mismatch')
        );
      const parsedApi = krakenOhlcResponseSchema.safeParse(data);
      const apiErrored = !parsedApi.success || parsedApi.data.error.length !== 0;
      if (attempt === 0 && apiErrored) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_429_BACKOFF_MS));
        continue;
      }
      return fail(apiErrored ? 'api_error' : 'candle_missing');
    } catch (error) {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_429_BACKOFF_MS));
        continue;
      }
      return fail(transportFailureTag(error));
    }
  }
  return fail('unreachable');
}
