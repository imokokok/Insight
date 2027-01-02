import { createHash } from 'node:crypto';

import { keccak256, toBytes } from 'viem';

import {
  dispatchTelegramEvidenceReplay,
  isRegisteredReplayAdapter,
  verifyHyperliquidInfoReplay,
} from '../evidence-replay-adapters.ts';
import { verifyCoinbaseExchangeTickerReplay } from '../http-replay-primitives.ts';
import {
  aaveBenchmarkIdentityMatches,
  AAVE_BASE_WETH_ASSET_ID,
  dexProfileSourceIdentityMatches,
  hasReviewedReplayRow,
} from '../reviewed-evidence-profiles.ts';

import { FIXTURE_OBSERVED_AT, FIXTURE_RETRIEVED_AT, makeV3Contract } from './evidence-fixtures.ts';

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

type RowOverrides = {
  kind?:
    | 'protocol_parameters'
    | 'oracle_assessment'
    | 'venue_market'
    | 'onchain_quote'
    | 'account_state';
  provider: string;
  status?: 'VERIFIED' | 'SOURCE_REPORTED' | 'UNAVAILABLE' | 'STALE' | 'UNMAPPED' | 'CONFLICT';
  observedAt?: string | null;
  source?: Partial<{
    sourceType: 'http_api' | 'evm_rpc' | 'solana_rpc' | 'signed_attestation' | 'unknown';
    sourceId: string;
    endpoint: string | null;
    contractAddress: string | null;
    method: string | null;
    schemaVersion: string | null;
    marketId: string | null;
    assetIds: string[];
  }>;
  payload?: string | null;
  verification?: Partial<{
    method:
      | 'none'
      | 'chain_state_replay'
      | 'api_payload_replay'
      | 'independent_benchmark'
      | 'provider_attestation';
    status: 'not_attempted' | 'passed' | 'failed';
    reference: string | null;
    independent: boolean;
  }>;
  chainId?: number | null;
};

function makeRow(overrides: RowOverrides): Record<string, unknown> {
  const payload = overrides.payload ?? '{"fixture":true}';
  return {
    kind: overrides.kind ?? 'oracle_assessment',
    provider: overrides.provider,
    status: overrides.status ?? 'SOURCE_REPORTED',
    retrievedAt: FIXTURE_RETRIEVED_AT,
    observedAt: overrides.observedAt === undefined ? FIXTURE_OBSERVED_AT : overrides.observedAt,
    freshnessSeconds: 1,
    chain:
      overrides.chainId === undefined || overrides.chainId === null
        ? null
        : {
            chainId: overrides.chainId,
            blockNumber: null,
            blockHash: null,
            readWindow: null,
          },
    attestation: null,
    source: {
      sourceType: 'evm_rpc',
      sourceId: overrides.provider,
      endpoint: null,
      contractAddress: null,
      method: null,
      schemaVersion: 'fixture-v1',
      marketId: null,
      assetIds: [],
      ...overrides.source,
    },
    rawEvidence: {
      locator: null,
      payload,
      digestAlgorithm: 'keccak256',
      digest: keccak256(toBytes(payload)),
    },
    maxAgeSeconds: 900,
    verification: {
      method: 'none',
      status: 'not_attempted',
      reference: null,
      independent: false,
      ...overrides.verification,
    },
    requiredForAllow: true,
  };
}

const OBSERVED_MS = Date.parse(FIXTURE_OBSERVED_AT);

// Shape mirrors the real Hyperliquid info API, which returns decimal strings.
const HL_CONTEXTS = [
  { universe: [{ name: 'BTC' }, { name: 'ETH' }] },
  [
    { markPx: '100.5', oraclePx: '100.4', openInterest: '12.5' },
    { markPx: '2000', oraclePx: '2001', openInterest: '3' },
  ],
];
const HL_BOOK = {
  coin: 'BTC',
  time: OBSERVED_MS,
  levels: [[{ px: '100.49', sz: '1.2' }], [{ px: '100.51', sz: '0.8' }]],
};
const HL_SUMMARY = {
  marketId: 'hyperliquid:btc-perp',
  coin: 'BTC',
  assetIndex: 0,
  markPx: 100.5,
  oraclePx: 100.4,
  openInterest: 12.5,
  bestBid: 100.49,
  bestAsk: 100.51,
  inputDigests: {
    contexts: sha256Hex(JSON.stringify(HL_CONTEXTS)),
    book: sha256Hex(JSON.stringify(HL_BOOK)),
  },
};
const CB_TICKER = { price: '100.50', time: '2026-12-29T00:00:00Z' };
// Live sources move between capture and replay; these stay inside the
// latest-value replay window and deviation band.
const CB_TICKER_MOVED = { price: '100.75', time: '2026-12-29T00:00:30Z' };
const CB_TICKER_REGRESSED = { price: '100.50', time: '2026-12-28T23:59:30Z' };
const USDC_TICKER = { price: '1.0000', time: '2026-12-29T00:00:00Z' };
const USDC_TICKER_MOVED = { price: '1.0020', time: '2026-12-29T00:00:30Z' };
const USDC_TICKER_BEYOND = { price: '1.0080', time: '2026-12-29T00:00:30Z' };
const CB_TICKER_JUMPED = { price: '105.00', time: '2026-12-29T00:00:30Z' };
const HL_CONTEXTS_MOVED = [
  { universe: [{ name: 'BTC' }, { name: 'ETH' }] },
  [
    { markPx: '100.6', oraclePx: '100.5', openInterest: '12.8' },
    { markPx: '2000', oraclePx: '2001', openInterest: '3' },
  ],
];
const HL_BOOK_MOVED = { ...HL_BOOK, time: OBSERVED_MS + 20_000 };
const HL_BOOK_JUMPED = {
  ...HL_BOOK,
  time: OBSERVED_MS + 20_000,
  levels: [[{ px: '95.00', sz: '1.2' }], [{ px: '95.02', sz: '0.8' }]],
};
const HL_BOOK_REGRESSED = { ...HL_BOOK, time: OBSERVED_MS - 20_000 };

function hyperliquidVenueRow(status: 'VERIFIED' | 'SOURCE_REPORTED'): Record<string, unknown> {
  const payload = JSON.stringify(HL_SUMMARY);
  return makeRow({
    kind: 'venue_market',
    provider: 'hyperliquid-info-api',
    status,
    source: {
      sourceType: 'http_api',
      sourceId: 'hyperliquid-info-api',
      endpoint: 'https://api.hyperliquid.xyz/info',
      method: 'POST metaAndAssetCtxs; POST l2Book',
      schemaVersion: 'hyperliquid-hyperliquid-perp-v1',
      marketId: 'hyperliquid:btc-perp',
      assetIds: ['hyperliquid:asset:BTC'],
    },
    payload,
    verification: {
      method: 'api_payload_replay',
      status: status === 'VERIFIED' ? 'passed' : 'not_attempted',
    },
  });
}

function coinbaseTickerRow(status: 'VERIFIED' | 'SOURCE_REPORTED'): Record<string, unknown> {
  return coinbaseTickerRowFor('BTC-USD', JSON.stringify(CB_TICKER), status);
}

function coinbaseTickerRowFor(
  product: string,
  payload: string,
  status: 'VERIFIED' | 'SOURCE_REPORTED'
): Record<string, unknown> {
  return makeRow({
    kind: 'oracle_assessment',
    provider: `coinbase-exchange-ticker:${product}`,
    status,
    source: {
      sourceType: 'http_api',
      sourceId: `coinbase-exchange-ticker:${product}`,
      endpoint: `https://api.exchange.coinbase.com/products/${product}/ticker`,
      method: 'GET /products/{product}/ticker; public last trade',
      schemaVersion: 'coinbase-exchange-ticker-v1',
      marketId: `coinbase:spot:${product}`,
      assetIds: [`coinbase:product:${product}`],
    },
    payload,
    verification: {
      method: 'api_payload_replay',
      status: status === 'VERIFIED' ? 'passed' : 'not_attempted',
      independent: true,
    },
  });
}

// jsdom's Response has no usable body stream, so replay tests hand the
// bounded reader a minimal fake body with the same contract as undici's.
function fakeJsonResponse(data: unknown): Response {
  const text = JSON.stringify(data);
  const encoder = new TextEncoder();
  let sent = false;
  return {
    ok: true,
    body: {
      getReader: () => ({
        read: async () =>
          sent
            ? { done: true, value: undefined }
            : ((sent = true), { done: false, value: encoder.encode(text) }),
        cancel: async () => undefined,
      }),
    },
  } as unknown as Response;
}

type ReplayRoute = 'clean' | 'moved' | 'regressed' | 'jumped' | 'tamperedBook' | 'tamperedTicker';

function replayFetch(route: ReplayRoute): typeof fetch {
  return (async (url: unknown, init?: { body?: unknown }) => {
    const urlText = String(url);
    if (urlText.startsWith('https://api.hyperliquid.xyz/info')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; coin?: string };
      if (body.type === 'metaAndAssetCtxs') {
        return fakeJsonResponse(
          route === 'moved' || route === 'jumped' ? HL_CONTEXTS_MOVED : HL_CONTEXTS
        );
      }
      if (body.type === 'l2Book' && body.coin === 'BTC') {
        const book =
          route === 'moved'
            ? HL_BOOK_MOVED
            : route === 'jumped'
              ? HL_BOOK_JUMPED
              : route === 'regressed'
                ? HL_BOOK_REGRESSED
                : route === 'tamperedBook'
                  ? { ...HL_BOOK, levels: [[{ px: '100.48', sz: '1.2' }], HL_BOOK.levels[1]] }
                  : HL_BOOK;
        return fakeJsonResponse(book);
      }
      return fakeJsonResponse({ error: 'not found' });
    }
    if (urlText.startsWith('https://api.exchange.coinbase.com/products/BTC-USD/ticker')) {
      const ticker =
        route === 'moved'
          ? CB_TICKER_MOVED
          : route === 'regressed'
            ? CB_TICKER_REGRESSED
            : route === 'jumped' || route === 'tamperedTicker'
              ? CB_TICKER_JUMPED
              : CB_TICKER;
      return fakeJsonResponse(ticker);
    }
    if (urlText.startsWith('https://api.exchange.coinbase.com/products/USDC-USD/ticker')) {
      const usdc =
        route === 'moved'
          ? USDC_TICKER_MOVED
          : route === 'jumped'
            ? USDC_TICKER_BEYOND
            : USDC_TICKER;
      return fakeJsonResponse(usdc);
    }
    return fakeJsonResponse({ error: 'not found' });
  }) as typeof fetch;
}

function rejectingFetch(): typeof fetch {
  return (async () => {
    throw new Error('fetch must not be called');
  }) as typeof fetch;
}

describe('reviewed replay registration', () => {
  it('is fail-closed for an HTTP row that only mimics a registered provider prefix', () => {
    const lighterVenue = makeRow({
      kind: 'venue_market',
      provider: 'lighter-orderbook-api',
      status: 'VERIFIED',
      source: {
        sourceType: 'http_api',
        sourceId: 'lighter-orderbook-api',
        endpoint: 'https://api.lighter.xyz/public/reference',
        method: 'GET public reference',
        schemaVersion: 'perp-evidence-v1',
        marketId: 'lighter:btc-perp',
        assetIds: ['lighter:asset:0'],
      },
      verification: { method: 'api_payload_replay', status: 'passed' },
    });
    expect(isRegisteredReplayAdapter(lighterVenue as never)).toBe(false);
    expect(hasReviewedReplayRow(lighterVenue as never)).toBe(false);
  });

  it('registers a Coinbase ticker row only with the exact endpoint shape', () => {
    const good = coinbaseTickerRow('VERIFIED');
    expect(isRegisteredReplayAdapter(good as never)).toBe(true);
    const wrongMethod = {
      ...good,
      source: { ...(good as { source: Record<string, unknown> }).source, method: 'GET ticker' },
    };
    expect(isRegisteredReplayAdapter(wrongMethod as never)).toBe(false);
  });

  it('registers evm_rpc rows only with chain_state_replay', () => {
    const row = makeRow({
      kind: 'oracle_assessment',
      provider: 'insight-oracle:collateral',
      status: 'VERIFIED',
      verification: { method: 'chain_state_replay', status: 'passed' },
    });
    expect(isRegisteredReplayAdapter(row as never)).toBe(true);
    const apiVerified = {
      ...row,
      verification: { ...row.verification, method: 'api_payload_replay' },
    };
    expect(isRegisteredReplayAdapter(apiVerified as never)).toBe(false);
  });
});

describe('verifyCoinbaseExchangeTickerReplay', () => {
  it('passes when the replayed ticker matches price, time and observedAt', async () => {
    const row = coinbaseTickerRow('VERIFIED');
    await expect(
      verifyCoinbaseExchangeTickerReplay(row as never, {
        fetchImpl: replayFetch('clean'),
        nowMs: OBSERVED_MS + 5_000,
      })
    ).resolves.toBe(true);
  });

  it('passes when the last trade advanced inside the window and deviation band', async () => {
    const row = coinbaseTickerRow('VERIFIED');
    await expect(
      verifyCoinbaseExchangeTickerReplay(row as never, {
        fetchImpl: replayFetch('moved'),
        nowMs: OBSERVED_MS + 45_000,
      })
    ).resolves.toBe(true);
  });

  it('fails when the replayed last trade moves beyond the deviation band', async () => {
    const row = coinbaseTickerRow('VERIFIED');
    await expect(
      verifyCoinbaseExchangeTickerReplay(row as never, {
        fetchImpl: replayFetch('jumped'),
        nowMs: OBSERVED_MS + 45_000,
      })
    ).resolves.toBe(false);
  });

  it('fails when the replayed last trade regresses before the captured trade', async () => {
    const row = coinbaseTickerRow('VERIFIED');
    await expect(
      verifyCoinbaseExchangeTickerReplay(row as never, {
        fetchImpl: replayFetch('regressed'),
        nowMs: OBSERVED_MS + 45_000,
      })
    ).resolves.toBe(false);
  });

  it('fails without calling fetch when the capture is older than the replay window', async () => {
    const row = coinbaseTickerRow('VERIFIED');
    await expect(
      verifyCoinbaseExchangeTickerReplay(row as never, {
        fetchImpl: rejectingFetch(),
        nowMs: OBSERVED_MS + 200_000,
      })
    ).resolves.toBe(false);
  });

  it('binds USDC-USD to the tighter stablecoin deviation band', async () => {
    const within = coinbaseTickerRowFor('USDC-USD', JSON.stringify(USDC_TICKER), 'VERIFIED');
    await expect(
      verifyCoinbaseExchangeTickerReplay(within as never, {
        fetchImpl: replayFetch('moved'),
        nowMs: OBSERVED_MS + 45_000,
      })
    ).resolves.toBe(true);
    const beyond = coinbaseTickerRowFor('USDC-USD', JSON.stringify(USDC_TICKER), 'VERIFIED');
    await expect(
      verifyCoinbaseExchangeTickerReplay(beyond as never, {
        fetchImpl: replayFetch('jumped'),
        nowMs: OBSERVED_MS + 45_000,
      })
    ).resolves.toBe(false);
  });

  it('fails without calling fetch when the endpoint is not the reviewed Coinbase host', async () => {
    const row = coinbaseTickerRow('VERIFIED');
    const wrong = {
      ...row,
      source: {
        ...(row as { source: Record<string, unknown> }).source,
        endpoint: 'https://evil.example.com/products/BTC-USD/ticker',
      },
    };
    await expect(
      verifyCoinbaseExchangeTickerReplay(wrong as never, { fetchImpl: rejectingFetch() })
    ).resolves.toBe(false);
  });
});

describe('verifyHyperliquidInfoReplay', () => {
  it('passes when identity, book time and prices match the captured summary', async () => {
    const row = hyperliquidVenueRow('VERIFIED');
    await expect(
      verifyHyperliquidInfoReplay(row as never, {
        fetchImpl: replayFetch('clean'),
        nowMs: OBSERVED_MS + 5_000,
      })
    ).resolves.toBe(true);
  });

  it('passes when the live venue moved inside the window and deviation band', async () => {
    const row = hyperliquidVenueRow('VERIFIED');
    await expect(
      verifyHyperliquidInfoReplay(row as never, {
        fetchImpl: replayFetch('moved'),
        nowMs: OBSERVED_MS + 45_000,
      })
    ).resolves.toBe(true);
  });

  it('fails when the live venue moves beyond the deviation band', async () => {
    const row = hyperliquidVenueRow('VERIFIED');
    await expect(
      verifyHyperliquidInfoReplay(row as never, {
        fetchImpl: replayFetch('jumped'),
        nowMs: OBSERVED_MS + 45_000,
      })
    ).resolves.toBe(false);
  });

  it('fails when the replayed book time regresses before the capture', async () => {
    const row = hyperliquidVenueRow('VERIFIED');
    await expect(
      verifyHyperliquidInfoReplay(row as never, {
        fetchImpl: replayFetch('regressed'),
        nowMs: OBSERVED_MS + 45_000,
      })
    ).resolves.toBe(false);
  });

  it('fails without calling fetch when the capture is older than the replay window', async () => {
    const row = hyperliquidVenueRow('VERIFIED');
    await expect(
      verifyHyperliquidInfoReplay(row as never, {
        fetchImpl: rejectingFetch(),
        nowMs: OBSERVED_MS + 200_000,
      })
    ).resolves.toBe(false);
  });

  it('fails without calling fetch when the captured digest does not match its own payload', async () => {
    const row = hyperliquidVenueRow('VERIFIED');
    const tampered = {
      ...row,
      rawEvidence: {
        ...(row as { rawEvidence: Record<string, unknown> }).rawEvidence,
        digest: keccak256(toBytes('{"tampered":true}')),
      },
    };
    await expect(
      verifyHyperliquidInfoReplay(tampered as never, { fetchImpl: rejectingFetch() })
    ).resolves.toBe(false);
  });
});

describe('dispatchTelegramEvidenceReplay', () => {
  const hyperliquidRequest = {
    scenario: 'hyperliquid_perps',
    input: {
      protocolId: 'hyperliquid-perps-mainnet',
      assetSymbol: 'BTC',
      marginAssetSymbol: 'USDC',
    },
  };

  it('replays a fully verified adapter-backed contract through the registered adapters', async () => {
    const contract = makeV3Contract(
      [hyperliquidVenueRow('VERIFIED'), coinbaseTickerRow('VERIFIED')],
      hyperliquidRequest
    );
    await expect(
      dispatchTelegramEvidenceReplay(contract, {
        fetchImpl: replayFetch('clean'),
        nowMs: OBSERVED_MS + 5_000,
      })
    ).resolves.toBe(true);
  });

  it('replays a perp contract whose live sources moved inside the replay window', async () => {
    const contract = makeV3Contract(
      [hyperliquidVenueRow('VERIFIED'), coinbaseTickerRow('VERIFIED')],
      hyperliquidRequest
    );
    await expect(
      dispatchTelegramEvidenceReplay(contract, {
        fetchImpl: replayFetch('moved'),
        nowMs: OBSERVED_MS + 45_000,
      })
    ).resolves.toBe(true);
  });

  it('is fail-closed when any VERIFIED row has no registered replay adapter', async () => {
    const lighterVenue = makeRow({
      kind: 'venue_market',
      provider: 'lighter-orderbook-api',
      status: 'VERIFIED',
      source: {
        sourceType: 'http_api',
        sourceId: 'lighter-orderbook-api',
        endpoint: 'https://api.lighter.xyz/public/reference',
        method: 'GET public reference',
        schemaVersion: 'perp-evidence-v1',
        marketId: 'lighter:btc-perp',
        assetIds: ['lighter:asset:0'],
      },
      verification: { method: 'api_payload_replay', status: 'passed' },
    });
    const contract = makeV3Contract(
      [lighterVenue, coinbaseTickerRow('VERIFIED')],
      hyperliquidRequest
    );
    await expect(
      dispatchTelegramEvidenceReplay(contract, { fetchImpl: rejectingFetch() })
    ).resolves.toBe(false);
  });

  it('is fail-closed when a registered adapter fails its replay', async () => {
    const contract = makeV3Contract(
      [hyperliquidVenueRow('VERIFIED'), coinbaseTickerRow('VERIFIED')],
      hyperliquidRequest
    );
    await expect(
      dispatchTelegramEvidenceReplay(contract, {
        fetchImpl: replayFetch('jumped'),
        nowMs: OBSERVED_MS + 45_000,
      })
    ).resolves.toBe(false);
    await expect(
      dispatchTelegramEvidenceReplay(contract, {
        fetchImpl: replayFetch('tamperedTicker'),
        nowMs: OBSERVED_MS + 45_000,
      })
    ).resolves.toBe(false);
  });

  it('returns true without replay when no row is VERIFIED (SOURCE_REPORTED is gated elsewhere)', async () => {
    const contract = makeV3Contract(
      [hyperliquidVenueRow('SOURCE_REPORTED'), coinbaseTickerRow('SOURCE_REPORTED')],
      hyperliquidRequest
    );
    await expect(
      dispatchTelegramEvidenceReplay(contract, { fetchImpl: rejectingFetch() })
    ).resolves.toBe(true);
  });

  it('rejects contracts without required critical coverage', async () => {
    // A contract whose only observation is not verdict-relevant has zero
    // critical rows, so neither the reviewed profile nor the legacy coverage
    // path can accept it.
    const contract = makeV3Contract(
      [
        makeRow({
          kind: 'account_state',
          provider: 'aave-v3-base-pool',
          status: 'SOURCE_REPORTED',
        }),
      ],
      hyperliquidRequest
    );
    await expect(
      dispatchTelegramEvidenceReplay(contract, { fetchImpl: rejectingFetch() })
    ).resolves.toBe(false);
  });
});

describe('dexProfileSourceIdentityMatches', () => {
  const dexInput = { profileId: 'base-aerodrome-slipstream-weth-usdc-cl100' };
  const POOL = '0xb2cc224c1c9feE385f8ad6a55b4d94E92359DC59';

  function dexRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
    return makeRow({
      kind: 'onchain_quote',
      provider: 'aerodrome-slipstream',
      status: 'SOURCE_REPORTED',
      chainId: 8453,
      source: {
        sourceType: 'evm_rpc',
        sourceId: 'aerodrome-slipstream',
        contractAddress: POOL,
        method: 'QuoterV2.quoteExactInputSingle',
        schemaVersion: 'v1',
        marketId: `eip155:8453/v3-pool:${POOL.toLowerCase()}`,
        assetIds: [
          'eip155:8453/erc20:0x4200000000000000000000000000000000000006',
          'eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        ],
        ...overrides,
      },
      verification: { method: 'chain_state_replay', status: 'not_attempted' },
    });
  }

  it('binds a mapped quote to the reviewed Aerodrome pool identity', () => {
    expect(dexProfileSourceIdentityMatches(dexRow() as never, dexInput)).toBe(true);
  });

  it('binds checksummed marketId and assetIds (production collectors emit EIP-55 case)', () => {
    // Regression for the 2027-01-01 production UNMAPPED: the Aerodrome quote
    // carried a checksummed pool address inside marketId and assetIds, the
    // matcher compared raw lowercase strings and the row fell to UNMAPPED.
    const checksummed = dexRow({
      marketId: `eip155:8453/v3-pool:${POOL}`,
      assetIds: [
        'eip155:8453/erc20:0x4200000000000000000000000000000000000006',
        'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      ],
    });
    expect(dexProfileSourceIdentityMatches(checksummed as never, dexInput)).toBe(true);
  });

  it('keeps an unmapped pool identity rejected so the row cannot masquerade as the reviewed pool', () => {
    const wrongPool = dexRow({
      contractAddress: '0x1111111111111111111111111111111111111111',
    });
    expect(dexProfileSourceIdentityMatches(wrongPool as never, dexInput)).toBe(false);
  });

  it('rejects a different venue for the same profile', () => {
    const wrongVenue = dexRow({ sourceId: 'uniswap-v3' });
    expect(dexProfileSourceIdentityMatches(wrongVenue as never, dexInput)).toBe(false);
  });

  it('rejects quotes without the two reviewed asset ids', () => {
    const missingAssets = dexRow({ assetIds: [] });
    expect(dexProfileSourceIdentityMatches(missingAssets as never, dexInput)).toBe(false);
  });
});

describe('aaveBenchmarkIdentityMatches', () => {
  const baseInput = { protocolId: 'aave-v3-base', chainId: 8453 };

  it('binds the ETH-USD fallback to the Base WETH asset id', () => {
    const row = coinbaseTickerRow('VERIFIED');
    const baseBound = {
      ...row,
      provider: 'coinbase-exchange-ticker:ETH-USD',
      source: {
        ...(row as { source: Record<string, unknown> }).source,
        sourceId: 'coinbase-exchange-ticker:ETH-USD',
        endpoint: 'https://api.exchange.coinbase.com/products/ETH-USD/ticker',
        marketId: 'coinbase:spot:ETH-USD',
        assetIds: [AAVE_BASE_WETH_ASSET_ID],
      },
    };
    expect(aaveBenchmarkIdentityMatches(baseBound as never, baseInput)).toBe(true);
  });

  it('rejects the fallback when the asset id points at another chain', () => {
    const row = coinbaseTickerRow('VERIFIED');
    const ethereumBound = {
      ...row,
      provider: 'coinbase-exchange-ticker:ETH-USD',
      source: {
        ...(row as { source: Record<string, unknown> }).source,
        sourceId: 'coinbase-exchange-ticker:ETH-USD',
        endpoint: 'https://api.exchange.coinbase.com/products/ETH-USD/ticker',
        marketId: 'coinbase:spot:ETH-USD',
        assetIds: ['eip155:1/erc20:0x0000000000000000000000000000000000000000'],
      },
    };
    expect(aaveBenchmarkIdentityMatches(ethereumBound as never, baseInput)).toBe(false);
  });

  it('rejects the fallback for non-Aave protocols', () => {
    const row = coinbaseTickerRow('VERIFIED');
    const generic = {
      ...row,
      provider: 'coinbase-exchange-ticker:ETH-USD',
      source: {
        ...(row as { source: Record<string, unknown> }).source,
        sourceId: 'coinbase-exchange-ticker:ETH-USD',
        endpoint: 'https://api.exchange.coinbase.com/products/ETH-USD/ticker',
        marketId: 'coinbase:spot:ETH-USD',
        assetIds: [AAVE_BASE_WETH_ASSET_ID],
      },
    };
    expect(
      aaveBenchmarkIdentityMatches(generic as never, { protocolId: 'spark-lend-ethereum' })
    ).toBe(false);
  });
});
