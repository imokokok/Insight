import { keccak256, toBytes } from 'viem';

import { verifyHyperliquidInfoReplay } from '../evidence-replay-adapters.ts';
import { verifyKrakenOhlc1mReplay } from '../http-replay-primitives.ts';
import {
  KRAKEN_OHLC_MAX_AGE_SECONDS,
  KRAKEN_OHLC_METHOD,
  KRAKEN_OHLC_SCHEMA_VERSION,
} from '../kraken-benchmark.ts';

function streamResponse(payload: unknown, status = 200): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return {
    ok: status >= 200 && status < 300,
    status,
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
          releaseLock() {},
          cancel: async () => undefined,
        };
      },
    },
  } as unknown as Response;
}

function baseRow(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: 'venue_market',
    provider: 'hyperliquid-info-api',
    status: 'VERIFIED',
    observedAt: new Date(1_767_225_600_000).toISOString(),
    retrievedAt: new Date(1_767_225_600_500).toISOString(),
    freshnessSeconds: 0,
    chain: null,
    attestation: null,
    rawEvidence: { locator: null, payload: null, digestAlgorithm: 'keccak256', digest: null },
    maxAgeSeconds: 30,
    verification: {
      method: 'api_payload_replay',
      status: 'passed',
      reference: null,
      independent: true,
    },
    requiredForAllow: true,
    consumers: [],
    ...overrides,
  };
}

describe('evidence replay production payload formats', () => {
  it('accepts 0x-prefixed keccak inputDigests from readJsonLegacy', async () => {
    const nowMs = 1_767_225_600_000 + 10_000;
    const summary = {
      source: 'hyperliquid info metaAndAssetCtxs + l2Book',
      marketId: 'hyperliquid:perp:SOL:5',
      coin: 'SOL',
      assetIndex: 5,
      markPx: 100.5,
      oraclePx: 100.4,
      openInterest: 12.5,
      bestBid: 100.49,
      bestAsk: 100.51,
      inputDigests: { contexts: `0x${'1'.repeat(64)}`, book: `0x${'2'.repeat(64)}` },
    };
    const payload = JSON.stringify(summary);
    const row = baseRow({
      source: {
        sourceType: 'http_api',
        sourceId: 'hyperliquid-info-api',
        endpoint: 'https://api.hyperliquid.xyz/info',
        method: 'POST info metaAndAssetCtxs + l2Book',
        schemaVersion: 'hyperliquid-hyperliquid-perp-v1',
        marketId: 'hyperliquid:perp:SOL:5',
        assetIds: ['hyperliquid:market:SOL', 'hyperliquid:assetIndex:5', 'hyperliquid:asset:SOL'],
      },
      rawEvidence: {
        locator: null,
        payload,
        digestAlgorithm: 'keccak256',
        digest: keccak256(toBytes(payload)),
      },
      observedAt: new Date(nowMs - 10_000).toISOString(),
    });
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { type: string };
      if (body.type === 'metaAndAssetCtxs')
        return streamResponse([
          { universe: Array.from({ length: 6 }, (_, i) => ({ name: i === 5 ? 'SOL' : `X${i}` })) },
          Array.from({ length: 6 }, () => ({
            markPx: '100.55',
            oraclePx: '100.45',
            openInterest: '12.6',
          })),
        ]);
      return streamResponse({
        coin: 'SOL',
        time: nowMs - 5_000,
        levels: [[{ px: '100.50', sz: '1' }], [{ px: '100.52', sz: '1' }]],
      });
    };
    const reasons: string[] = [];
    const ok = await verifyHyperliquidInfoReplay(row as never, {
      fetchImpl,
      nowMs,
      replayFailureReasons: reasons,
    });
    expect(reasons).toEqual([]);
    expect(ok).toBe(true);
  });

  it('retries once when Kraken returns HTTP 200 with an API rate-limit error', async () => {
    const candleTime = Math.floor(1_767_225_600_000 / 1_000) - 120;
    const candle = [candleTime, '100.0', '101.0', '99.0', '100.5', '100.3', '12.5', 25];
    const good = {
      error: [],
      result: {
        XETHZUSD: [candle, [candleTime + 60, '100.5', '100.6', '100.4', '100.55', '100.5', '2', 3]],
        last: candleTime + 60,
      },
    };
    const payload = JSON.stringify(good);
    const observedMs = (candleTime + 60) * 1_000;
    const nowMs = observedMs + 10_000;
    const since = candleTime - 240;
    const row = baseRow({
      kind: 'oracle_assessment',
      provider: 'kraken-ohlc-1m:ETH-USD',
      maxAgeSeconds: KRAKEN_OHLC_MAX_AGE_SECONDS,
      observedAt: new Date(observedMs).toISOString(),
      source: {
        sourceType: 'http_api',
        sourceId: 'kraken-ohlc-1m:ETH-USD',
        endpoint: `https://api.kraken.com/0/public/OHLC?pair=ETHUSD&interval=1&since=${since}`,
        method: KRAKEN_OHLC_METHOD,
        schemaVersion: KRAKEN_OHLC_SCHEMA_VERSION,
        marketId: 'kraken:spot:ETH-USD',
        assetIds: [],
      },
      rawEvidence: {
        locator: null,
        payload,
        digestAlgorithm: 'keccak256',
        digest: keccak256(toBytes(payload)),
      },
    });
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) return streamResponse({ error: ['EAPI:Rate limit exceeded'], result: {} });
      return streamResponse(good);
    };
    const reasons: string[] = [];
    const ok = await verifyKrakenOhlc1mReplay(row as never, {
      fetchImpl,
      nowMs,
      replayFailureReasons: reasons,
    });
    expect(ok).toBe(true);
    expect(calls).toBe(2);
    expect(reasons).toEqual([]);
  });
});
