/** @jest-environment node */
import { encodeFunctionResult } from 'viem';

import {
  REVIEWED_SUPRA_PUSH_FEEDS,
  SUPRA_PUSH_METHOD,
  findReviewedSupraPushFeed,
  isSupraPushMetadata,
  supraPushNaturalKey,
  type ReviewedSupraPushFeed,
} from '@/lib/oracles/constants/reviewedSupraPushFeedCatalog';

import {
  SUPRA_PUSH_SVALUE_ABI,
  parseSupraPushSvalue,
  readSupraPushSvalue,
} from '../supraPushOnChain';

const NOW = 1_800_000_000_000;

function ethFeed(): ReviewedSupraPushFeed {
  const feed = findReviewedSupraPushFeed('ETH/USD', 56);
  if (!feed) throw new Error('ETH push feed missing from catalog');
  return feed;
}

function encodeSvalue(input: {
  round?: bigint;
  decimals?: bigint;
  time?: bigint;
  price?: bigint;
}): string {
  return encodeFunctionResult({
    abi: SUPRA_PUSH_SVALUE_ABI,
    functionName: 'getSvalue',
    result: {
      round: input.round ?? 7n,
      decimals: input.decimals ?? 8n,
      time: input.time ?? BigInt(NOW - 120_000),
      price: input.price ?? 3_000_00000000n,
    },
  });
}

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

describe('reviewed Supra push feed catalog', () => {
  it('pins BNB-only feeds and derives stable natural keys', () => {
    expect(REVIEWED_SUPRA_PUSH_FEEDS).toHaveLength(9);
    expect(REVIEWED_SUPRA_PUSH_FEEDS.every((feed) => feed.chainId === 56)).toBe(true);
    const eth = ethFeed();
    expect(eth.pairIndex).toBe(19);
    expect(supraPushNaturalKey(eth)).toBe('0xd02cc7a670047b6b012556a88e275c685d25e0c9:19');
    expect(findReviewedSupraPushFeed('ETH', 56)?.pairIndex).toBe(19);
    expect(findReviewedSupraPushFeed('ETH/USD', 56)?.pairIndex).toBe(19);
    expect(findReviewedSupraPushFeed('ETH', 1)).toBeNull();
    expect(findReviewedSupraPushFeed('UNKNOWN', 56)).toBeNull();
  });

  it('recognises only rows authorised for the on-chain S-Value path', () => {
    const pushMetadata = {
      method: SUPRA_PUSH_METHOD,
      contractAddress: '0xd02cc7a670047b6b012556a88e275c685d25e0c9',
      pairIndex: 19,
    };
    expect(isSupraPushMetadata(pushMetadata)).toBe(true);
    expect(isSupraPushMetadata({ ...pushMetadata, method: 'dora' })).toBe(false);
    expect(isSupraPushMetadata({ ...pushMetadata, contractAddress: undefined })).toBe(false);
    expect(isSupraPushMetadata({ ...pushMetadata, pairIndex: '19' })).toBe(false);
    expect(isSupraPushMetadata({ pairIndex: 19 })).toBe(false);
    expect(isSupraPushMetadata(null)).toBe(false);
  });
});

describe('parseSupraPushSvalue', () => {
  it('decodes a fresh reading and preserves millisecond source time', () => {
    const reading = parseSupraPushSvalue(ethFeed(), encodeSvalue({}), NOW);
    expect(reading).toMatchObject({
      price: 3000,
      priceE8: '300000000000',
      timestampMs: NOW - 120_000,
      sourceTimestampSeconds: Math.floor((NOW - 120_000) / 1000),
      roundId: '7',
      pairIndex: 19,
      decimals: 8,
    });
  });

  it('scales 18-decimal feeds to priceE8 without rounding up', () => {
    const feed = findReviewedSupraPushFeed('LINK', 56)!;
    const reading = parseSupraPushSvalue(
      feed,
      encodeSvalue({
        decimals: 18n,
        price: 22_123456789012345678n,
        time: BigInt(NOW - 1_000),
      }),
      NOW
    );
    expect(reading?.priceE8).toBe('2212345678');
    expect(reading?.price).toBeCloseTo(22.12345678, 8);
  });

  it('fails closed on zero fields, wrong decimals, wrong units and stale/future time', () => {
    const feed = ethFeed();
    expect(parseSupraPushSvalue(feed, encodeSvalue({ round: 0n }), NOW)).toBeNull();
    expect(parseSupraPushSvalue(feed, encodeSvalue({ time: 0n }), NOW)).toBeNull();
    expect(parseSupraPushSvalue(feed, encodeSvalue({ price: 0n }), NOW)).toBeNull();
    expect(parseSupraPushSvalue(feed, encodeSvalue({ decimals: 18n }), NOW)).toBeNull();
    // Seconds supplied where milliseconds are required.
    expect(
      parseSupraPushSvalue(feed, encodeSvalue({ time: BigInt(Math.floor(NOW / 1000)) }), NOW)
    ).toBeNull();
    expect(
      parseSupraPushSvalue(
        feed,
        encodeSvalue({ time: BigInt(NOW - (feed.maxAgeSeconds + 1) * 1000) }),
        NOW
      )
    ).toBeNull();
    expect(
      parseSupraPushSvalue(feed, encodeSvalue({ time: BigInt(NOW + 301_000) }), NOW)
    ).toBeNull();
    expect(parseSupraPushSvalue(feed, '0x', NOW)).toBeNull();
    expect(parseSupraPushSvalue(feed, 'not-hex', NOW)).toBeNull();
  });
});

describe('readSupraPushSvalue', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('rejects a chain-id mismatch and falls back to the next reviewed endpoint', async () => {
    const calls: string[] = [];
    const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
      calls.push(String(url));
      const body = JSON.parse(String(init?.body)) as Array<{ id: string; method: string }>;
      if (calls.length === 1) {
        return jsonResponse(
          body.map((call) =>
            call.id === 'chainId'
              ? { jsonrpc: '2.0', id: 'chainId', result: '0x1' }
              : { jsonrpc: '2.0', id: call.id, result: encodeSvalue({}) }
          )
        );
      }
      return jsonResponse(
        body.map((call) =>
          call.id === 'chainId'
            ? { jsonrpc: '2.0', id: 'chainId', result: '0x38' }
            : { jsonrpc: '2.0', id: call.id, result: encodeSvalue({}) }
        )
      );
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });

    const reading = await readSupraPushSvalue(ethFeed(), { nowMs: NOW });
    expect(reading?.price).toBe(3000);
    expect(reading?.timestampMs).toBe(NOW - 120_000);
    expect(calls).toHaveLength(2);
  });

  it('returns null when no endpoint proves the chain and reading', async () => {
    Object.defineProperty(globalThis, 'fetch', {
      value: jest.fn(async () => jsonResponse({})),
      configurable: true,
    });
    await expect(readSupraPushSvalue(ethFeed(), { nowMs: NOW })).resolves.toBeNull();
  });
});
