import { keccak256, toBytes } from 'viem';
import { z } from 'zod';

import type { TelegramAssessmentEvidenceContractV3 } from './evidence-contract.ts';

type Observation = TelegramAssessmentEvidenceContractV3['observations'][number];

const REQUEST_TIMEOUT_MS = 8_000;
const TICKER_MAX_BYTES = 8_192;

const coinbaseTickerSchema = z.object({
  price: z.string().regex(/^\d+(?:\.\d+)?$/),
  time: z.string().datetime({ offset: true }),
});

export async function readBoundedJson(
  url: string,
  fetchImpl: typeof fetch,
  maxBytes: number,
  init?: RequestInit
): Promise<{ data: unknown; rawPayload: string }> {
  const response = await fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: 'no-store',
  });
  if (!response.ok || !response.body) throw new Error('REPLAY_HTTP_UNAVAILABLE');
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

/** Replay a Coinbase Exchange ticker against the exact product, price and timestamp. */
export async function verifyCoinbaseExchangeTickerReplay(
  row: Observation,
  options: { fetchImpl?: typeof fetch } = {}
): Promise<boolean> {
  const match = /^coinbase-exchange-ticker:([A-Z0-9]+-USD)$/.exec(row.provider);
  if (!match) return false;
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
    return false;
  let endpoint: URL;
  try {
    endpoint = new URL(row.source.endpoint ?? '');
  } catch {
    return false;
  }
  if (
    endpoint.origin !== 'https://api.exchange.coinbase.com' ||
    endpoint.pathname !== `/products/${product}/ticker`
  )
    return false;
  let captured: unknown;
  try {
    captured = JSON.parse(row.rawEvidence.payload);
  } catch {
    return false;
  }
  const parsedCaptured = coinbaseTickerSchema.safeParse(captured);
  if (!parsedCaptured.success) return false;
  try {
    const { data } = await readBoundedJson(
      endpoint.toString(),
      options.fetchImpl ?? fetch,
      TICKER_MAX_BYTES
    );
    const replayed = coinbaseTickerSchema.safeParse(data);
    return (
      replayed.success &&
      replayed.data.price === parsedCaptured.data.price &&
      replayed.data.time === parsedCaptured.data.time &&
      new Date(Date.parse(replayed.data.time)).toISOString() === row.observedAt
    );
  } catch {
    return false;
  }
}
