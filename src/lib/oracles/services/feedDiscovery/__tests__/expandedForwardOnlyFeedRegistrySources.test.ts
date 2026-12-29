/** @jest-environment node */
import { computeCommunalApi3ReaderProxyV1Address } from '@api3/contracts';
import { encodeAbiParameters, encodeFunctionResult } from 'viem';

import {
  CHAINLINK_SOLANA_HEADER_BYTES,
  CHAINLINK_SOLANA_MAINNET_GENESIS_HASH,
  CHAINLINK_SOLANA_TRANSMISSIONS_DISCRIMINATOR,
} from '@/lib/oracles/constants/chainlinkSolana';
import {
  FTSOV2_ABI,
  FTSOV2_ADDRESS,
  FLARE_SYMBOL_TO_FEED_ID,
} from '@/lib/oracles/constants/flareConstants';
import {
  REFLECTOR_CRYPTO_CONTRACT,
  REFLECTOR_FOREX_CONTRACT,
} from '@/lib/oracles/constants/reflectorConstants';
import {
  REVIEWED_SUPRA_PUSH_FEEDS,
  SUPRA_PUSH_METHOD,
  SUPRA_PUSH_SOURCE,
  supraPushNaturalKey,
} from '@/lib/oracles/constants/reviewedSupraPushFeedCatalog';
import {
  REVIEWED_CHAINLINK_SOLANA_FEEDS,
  REVIEWED_CHAINLINK_SOLANA_OWNER,
} from '@/lib/oracles/constants/reviewedChainlinkSolanaFeedCatalog';
import {
  REVIEWED_SUPRA_PRICE_PAIRS,
  REVIEWED_SUPRA_RATE_PAIRS,
} from '@/lib/oracles/constants/supraConstants';
import { SUPRA_PUSH_SVALUE_ABI } from '@/lib/oracles/services/supraPushOnChain';

import { collectApi3ForwardOnlyFeedRegistrySnapshot } from '../api3ForwardOnlyFeedRegistrySource';
import { collectBandForwardOnlyFeedRegistrySnapshot } from '../bandForwardOnlyFeedRegistrySource';
import { collectChainlinkSolanaForwardOnlyFeedRegistrySnapshot } from '../chainlinkSolanaForwardOnlyFeedRegistrySource';
import { collectDiaForwardOnlyFeedRegistrySnapshot } from '../diaForwardOnlyFeedRegistrySource';
import { collectFlareForwardOnlyFeedRegistrySnapshot } from '../flareForwardOnlyFeedRegistrySource';
import { collectReflectorForwardOnlyFeedRegistrySnapshot } from '../reflectorForwardOnlyFeedRegistrySource';
import {
  SUPRA_PROOF_PARAMETER,
  collectSupraForwardOnlyFeedRegistrySnapshot,
} from '../supraForwardOnlyFeedRegistrySource';
import { collectWinklinkForwardOnlyFeedRegistrySnapshot } from '../winklinkForwardOnlyFeedRegistrySource';

function jsonResponse(payload: unknown, status = 200) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const text = new TextDecoder().decode(bytes);
  let delivered = false;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map<string, string>(),
    // Some HTTP clients (stellar-sdk's axios transport) call res.text() /
    // res.json(); provide them so evidence-wrapped fetch mocks stay usable.
    text: async () => text,
    json: async () => JSON.parse(text),
    arrayBuffer: async () => bytes.slice().buffer,
    body: {
      getReader: () => ({
        read: async () => {
          if (delivered) return { done: true, value: undefined };
          delivered = true;
          return { done: false, value: bytes };
        },
        cancel: async () => undefined,
      }),
    },
  };
}

function installFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const mock = jest.fn(async (url: string, init?: RequestInit) => handler(url, init));
  Object.defineProperty(globalThis, 'fetch', { value: mock, configurable: true });
  return mock;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('collectBandForwardOnlyFeedRegistrySnapshot', () => {
  it('pins exact signal IDs and rejects stale responses', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    const nowSeconds = Math.floor(nowMs / 1000);
    const fetchMock = installFetch((url) => {
      const signalIds = new URL(url).searchParams.getAll('signal_ids');
      return jsonResponse({
        prices: signalIds.map((signalId) => {
          const isBtc = signalId === 'CS:BTC-USD';
          return {
            status: 'PRICE_STATUS_AVAILABLE',
            signal_id: signalId,
            price: isBtc ? '47000000000000' : '1000000000',
            timestamp: String(isBtc ? nowSeconds - 5 : nowSeconds - 10_000),
          };
        }),
      });
    });

    const result = await collectBandForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.evidence.candidateCount).toBe(
      result.activeRows.length + result.excludedCandidates.length
    );
    expect(result.activeRows.length).toBeGreaterThan(0);
    expect(result.activeRows.some((row) => row.naturalKey === 'CS:BTC-USD')).toBe(true);
    expect(
      result.excludedCandidates.some((candidate) => candidate.naturalKey === 'CS:ETH-USD')
    ).toBe(true);
    expect(
      result.activeRows.find((row) => row.naturalKey === 'CS:BTC-USD')?.projection
    ).toMatchObject({
      provider: 'band',
      symbol: 'BTC/USD',
      chain_id: 0,
      is_active: true,
    });
    expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
  });
});

describe('collectDiaForwardOnlyFeedRegistrySnapshot', () => {
  it('requires exact pinned address and blockchain, and records evidence bytes', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    installFetch((url) => {
      const isWbtc = url.includes('0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599');
      return jsonResponse({
        Symbol: isWbtc ? 'WBTC' : 'UNEXPECTED',
        Address: url.split('/').pop(),
        Blockchain: 'Ethereum',
        Price: 47000.12345678,
        Time: '2026-12-23T05:59:55.000Z',
        Signature: '0x' + 'a'.repeat(130),
      });
    });

    const result = await collectDiaForwardOnlyFeedRegistrySnapshot({ nowMs });
    const wbtc = result.activeRows.find((row) => row.projection.symbol === 'WBTC/USD');
    expect(wbtc?.projection).toMatchObject({
      provider: 'dia',
      chain_id: 1,
      address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599',
      is_active: true,
    });
    expect(result.excludedCandidates.length).toBeGreaterThan(0);
    expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
  });

  it('maps newly pinned DIA quotations to their own chain ids', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    const cases: Record<string, { symbol: string; blockchain: string; chainId: number }> = {
      '0x940181a94A35A4569E4529A3CDfB74e38FD98631': {
        symbol: 'AERO',
        blockchain: 'Base',
        chainId: 8453,
      },
      '0x000Ae314E2A2172a039B26378814C252734f556A': {
        symbol: 'ASTER',
        blockchain: 'BinanceSmartChain',
        chainId: 56,
      },
      J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: {
        symbol: 'JitoSOL',
        blockchain: 'Solana',
        chainId: 0,
      },
      '0xbf5495Efe5DB9ce00f80364C8B423567e58d2110': {
        symbol: 'ezETH',
        blockchain: 'Ethereum',
        chainId: 1,
      },
    };
    installFetch((url) => {
      const address = url.split('/').pop() ?? '';
      const matched = Object.entries(cases).find(
        ([key]) => key.toLowerCase() === address.toLowerCase()
      )?.[1];
      return jsonResponse({
        Symbol: matched?.symbol ?? 'UNEXPECTED',
        Address: address,
        Blockchain: matched?.blockchain ?? 'Ethereum',
        Price: 100.12345678,
        Time: '2026-12-23T05:59:55.000Z',
        Signature: '0x' + 'a'.repeat(130),
      });
    });

    const result = await collectDiaForwardOnlyFeedRegistrySnapshot({ nowMs });
    const bySymbol = new Map(
      result.activeRows.map((row) => [row.projection.symbol, row.projection])
    );
    expect(bySymbol.get('AERO/USD')).toMatchObject({ chain_id: 8453 });
    expect(bySymbol.get('ASTER/USD')).toMatchObject({ chain_id: 56 });
    expect(bySymbol.get('JITOSOL/USD')).toMatchObject({ chain_id: 0 });
    expect(bySymbol.get('EZETH/USD')).toMatchObject({ chain_id: 1 });
  });
});

describe('collectSupraForwardOnlyFeedRegistrySnapshot', () => {
  it('decodes exact proof bytes and excludes stale pair feeds', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    const nowMilliseconds = nowMs;
    const proofHex = encodeAbiParameters(
      [SUPRA_PROOF_PARAMETER],
      [
        {
          data: [
            {
              committee_id: 1n,
              root: '0x' + '0'.repeat(64),
              sigs: [1n, 2n],
              committee_data: {
                committee_feed: [
                  {
                    pair: 18,
                    price: 47_000_000_000_000_000_000_000n,
                    timestamp: BigInt(nowMilliseconds - 5_000),
                    decimals: 18,
                    round: 1n,
                  },
                  {
                    pair: 469,
                    price: 1_084_780_494_000_000_000n,
                    timestamp: BigInt(nowMilliseconds - 5_000),
                    decimals: 18,
                    round: 1n,
                  },
                  {
                    pair: 436,
                    price: 1_000_000_000_000_000_000n,
                    timestamp: 1_000_000_000_000n,
                    decimals: 18,
                    round: 1n,
                  },
                ],
                proof: [],
                flags: [],
              },
            },
          ],
        },
      ]
    );
    installFetch(() => jsonResponse({ proof_bytes: proofHex.slice(2) }));

    const result = await collectSupraForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(result.activeRows.some((row) => row.naturalKey === 'pair:18')).toBe(true);
    expect(result.excludedCandidates.some((candidate) => candidate.naturalKey === 'pair:436')).toBe(
      true
    );
    expect(result.activeRows.find((row) => row.naturalKey === 'pair:18')?.projection).toMatchObject(
      {
        provider: 'supra',
        symbol: 'BTC/USD',
        chain_id: 0,
        is_active: true,
        category: 'crypto',
        metadata: { pair: 'BTC_USD', pairQuote: 'USD', quoteType: 'price' },
      }
    );
    expect(
      result.activeRows.find((row) => row.naturalKey === 'pair:469')?.projection
    ).toMatchObject({
      provider: 'supra',
      symbol: 'EZETH/WETH',
      chain_id: 0,
      is_active: true,
      category: 'reference-rate',
      source: 'supra-dora-reviewed-rate-pair',
      metadata: { base: 'EZETH', quote: 'WETH', quoteType: 'reference-rate' },
    });
    expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
  });

  it('collects BNB S-Value push rows in small RPC batches and excludes stale slots', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    const proofHex = encodeAbiParameters(
      [SUPRA_PROOF_PARAMETER],
      [
        {
          data: [
            {
              committee_id: 1n,
              root: '0x' + '0'.repeat(64),
              sigs: [1n, 2n],
              committee_data: {
                committee_feed: [
                  {
                    pair: 18,
                    price: 47_000_000_000_000_000_000_000n,
                    timestamp: BigInt(nowMs - 5_000),
                    decimals: 18,
                    round: 1n,
                  },
                ],
                proof: [],
                flags: [],
              },
            },
          ],
        },
      ]
    );
    const rpcBatchSizes: number[] = [];
    installFetch((url, init) => {
      if (url.includes('/get_proof')) {
        return jsonResponse({ proof_bytes: proofHex.slice(2) });
      }
      const calls = JSON.parse(String(init?.body)) as Array<{ id: string }>;
      rpcBatchSizes.push(calls.length);
      return jsonResponse(
        calls.map((call) => {
          if (call.id === 'chainId') {
            return { jsonrpc: '2.0', id: call.id, result: '0x38' };
          }
          const pairIndex = Number(call.id.split(':')[1]);
          const feed = REVIEWED_SUPRA_PUSH_FEEDS.find((entry) => entry.pairIndex === pairIndex);
          if (!feed) throw new Error(`unexpected pair ${pairIndex}`);
          const stale = pairIndex === 19;
          return {
            jsonrpc: '2.0',
            id: call.id,
            result: encodeFunctionResult({
              abi: SUPRA_PUSH_SVALUE_ABI,
              functionName: 'getSvalue',
              result: {
                round: 9n,
                decimals: BigInt(feed.decimals),
                time: BigInt(stale ? nowMs - 2 * 3600 * 1000 : nowMs - 60_000),
                price: 100n * 10n ** BigInt(feed.decimals),
              },
            }),
          };
        })
      );
    });

    const result = await collectSupraForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(rpcBatchSizes.length).toBeGreaterThan(0);
    expect(Math.max(...rpcBatchSizes)).toBeLessThanOrEqual(5);

    const pushRows = result.activeRows.filter((row) => row.networkId === 'evm:56');
    expect(pushRows).toHaveLength(REVIEWED_SUPRA_PUSH_FEEDS.length - 1);
    const ethKey = supraPushNaturalKey(REVIEWED_SUPRA_PUSH_FEEDS.find((f) => f.base === 'ETH')!);
    expect(pushRows.some((row) => row.naturalKey === ethKey)).toBe(false);
    expect(result.excludedCandidates).toContainEqual({
      providerId: 'supra',
      networkId: 'evm:56',
      naturalKey: ethKey,
      reasonCode: 'stale_or_unusable',
    });
    const btcKey = supraPushNaturalKey(REVIEWED_SUPRA_PUSH_FEEDS.find((f) => f.base === 'BTC')!);
    expect(pushRows.find((row) => row.naturalKey === btcKey)?.projection).toMatchObject({
      provider: 'supra',
      symbol: 'BTC/USD',
      chain_id: 56,
      address: '0xd02cc7a670047b6b012556a88e275c685d25e0c9',
      is_active: true,
      source: SUPRA_PUSH_SOURCE,
      metadata: {
        base: 'BTC',
        quote: 'USD',
        quoteType: 'price',
        pairIndex: 18,
        contractAddress: '0xd02cc7a670047b6b012556a88e275c685d25e0c9',
        method: SUPRA_PUSH_METHOD,
        maxAgeSeconds: 3600,
      },
    });
    expect(result.evidence.candidateCount).toBe(
      REVIEWED_SUPRA_PRICE_PAIRS.length +
        REVIEWED_SUPRA_RATE_PAIRS.length +
        REVIEWED_SUPRA_PUSH_FEEDS.length
    );
    expect(result.activeRows.length + result.excludedCandidates.length).toBe(
      result.evidence.candidateCount
    );
  });

  it('retries missing push reads on the next reviewed BSC endpoint', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    const proofHex = encodeAbiParameters(
      [SUPRA_PROOF_PARAMETER],
      [
        {
          data: [
            {
              committee_id: 1n,
              root: '0x' + '0'.repeat(64),
              sigs: [1n, 2n],
              committee_data: {
                committee_feed: [
                  {
                    pair: 18,
                    price: 47_000_000_000_000_000_000_000n,
                    timestamp: BigInt(nowMs - 5_000),
                    decimals: 18,
                    round: 1n,
                  },
                ],
                proof: [],
                flags: [],
              },
            },
          ],
        },
      ]
    );
    const rpcEndpoints: string[] = [];
    installFetch((url, init) => {
      if (url.includes('/get_proof')) {
        return jsonResponse({ proof_bytes: proofHex.slice(2) });
      }
      rpcEndpoints.push(url);
      const calls = JSON.parse(String(init?.body)) as Array<{ id: string }>;
      const firstEndpoint = rpcEndpoints.length <= 3;
      return jsonResponse(
        calls.map((call) => {
          if (call.id === 'chainId') {
            return { jsonrpc: '2.0', id: call.id, result: '0x38' };
          }
          if (firstEndpoint) {
            return {
              jsonrpc: '2.0',
              id: call.id,
              error: { code: -32007, message: 'rate limited' },
            };
          }
          const pairIndex = Number(call.id.split(':')[1]);
          const feed = REVIEWED_SUPRA_PUSH_FEEDS.find((entry) => entry.pairIndex === pairIndex)!;
          return {
            jsonrpc: '2.0',
            id: call.id,
            result: encodeFunctionResult({
              abi: SUPRA_PUSH_SVALUE_ABI,
              functionName: 'getSvalue',
              result: {
                round: 9n,
                decimals: BigInt(feed.decimals),
                time: BigInt(nowMs - 60_000),
                price: 100n * 10n ** BigInt(feed.decimals),
              },
            }),
          };
        })
      );
    });

    const result = await collectSupraForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(result.activeRows.filter((row) => row.networkId === 'evm:56')).toHaveLength(
      REVIEWED_SUPRA_PUSH_FEEDS.length
    );
    expect(result.excludedCandidates.filter((row) => row.networkId === 'evm:56')).toHaveLength(0);
    expect(new Set(rpcEndpoints).size).toBeGreaterThan(1);
  });
});

describe('collectFlareForwardOnlyFeedRegistrySnapshot', () => {
  it('decodes FTSOv2 getFeedById batch and excludes stale feeds', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    const nowSeconds = Math.floor(nowMs / 1000);
    installFetch((_url, init) => {
      const calls = JSON.parse(String(init?.body)) as Array<{ id: string }>;
      return jsonResponse(
        calls.map((call) => {
          const index = Number(call.id.split('-').pop());
          const fresh = index < 2;
          return {
            jsonrpc: '2.0',
            id: call.id,
            result: encodeFunctionResult({
              abi: FTSOV2_ABI,
              functionName: 'getFeedById',
              result: [4_700_000_000n, 5, BigInt(fresh ? nowSeconds - 5 : nowSeconds - 10_000)],
            }),
          };
        })
      );
    });

    const result = await collectFlareForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(result.activeRows.length).toBeGreaterThan(0);
    expect(result.excludedCandidates.length).toBeGreaterThan(0);
    expect(result.activeRows[0]?.projection).toMatchObject({
      provider: 'flare',
      chain_id: 14,
      address: FLARE_SYMBOL_TO_FEED_ID.AAVE,
      is_active: true,
    });
    expect(result.activeRows[0]?.projection.address).not.toBe(FTSOV2_ADDRESS.flare);
    expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
  });
});

describe('collectApi3ForwardOnlyFeedRegistrySnapshot', () => {
  it('decodes exact communal dAPI reads and excludes stale ones', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    const nowSeconds = Math.floor(nowMs / 1000);
    installFetch((_url, init) => {
      const calls = JSON.parse(String(init?.body)) as Array<{ id: string }>;
      return jsonResponse(
        calls.map((call, index) => ({
          jsonrpc: '2.0',
          id: call.id,
          result: encodeAbiParameters(
            [{ type: 'int224' }, { type: 'uint32' }],
            [47_000_000_000_000_000_000_000n, index === 0 ? nowSeconds - 60 : nowSeconds - 300_000]
          ),
        }))
      );
    });

    const result = await collectApi3ForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(result.activeRows.length).toBeGreaterThan(0);
    expect(result.activeRows[0]?.projection).toMatchObject({
      provider: 'api3',
      chain_id: 1,
      is_active: true,
      source: 'api3-reviewed-dapi',
    });
    expect(result.activeRows.some((row) => row.networkId === 'evm:56')).toBe(true);
    expect(result.excludedCandidates.length).toBeGreaterThan(0);
    expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
  });

  it('projects new reviewed USD dAPIs and exchange-rate dAPIs with exact quote symbols', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    const nowSeconds = Math.floor(nowMs / 1000);
    const freshReadings = new Map<string, bigint>([
      [
        computeCommunalApi3ReaderProxyV1Address(1, 'USDe/USD').toLowerCase(),
        1_000_000_000_000_000_000n,
      ],
      [
        computeCommunalApi3ReaderProxyV1Address(8453, 'HYPE/USD').toLowerCase(),
        66_860_000_000_000_000_000n,
      ],
      [
        computeCommunalApi3ReaderProxyV1Address(8453, 'ezETH/ETH Exchange Rate').toLowerCase(),
        1_084_780_494_000_000_000n,
      ],
    ]);
    installFetch((_url, init) => {
      const calls = JSON.parse(String(init?.body)) as Array<{
        id: string;
        params: [{ to: string }];
      }>;
      return jsonResponse(
        calls.map((call) => {
          const freshValue = freshReadings.get(call.params[0].to.toLowerCase());
          return {
            jsonrpc: '2.0',
            id: call.id,
            result: encodeAbiParameters(
              [{ type: 'int224' }, { type: 'uint32' }],
              [freshValue ?? 0n, freshValue === undefined ? 0 : nowSeconds - 60]
            ),
          };
        })
      );
    });

    const result = await collectApi3ForwardOnlyFeedRegistrySnapshot({ nowMs });
    const bySymbol = new Map(
      result.activeRows.map((row) => [row.projection.symbol, row.projection])
    );
    expect(bySymbol.get('USDE/USD')).toMatchObject({
      provider: 'api3',
      chain_id: 1,
      source: 'api3-reviewed-dapi',
    });
    expect(bySymbol.get('HYPE/USD')).toMatchObject({
      provider: 'api3',
      chain_id: 8453,
      source: 'api3-reviewed-dapi',
    });
    const ezethRates = result.activeRows.filter((row) => row.projection.symbol === 'EZETH/ETH');
    expect(ezethRates.map((row) => row.projection.chain_id)).toEqual([8453, 42161]);
    expect(ezethRates[0]?.projection).toMatchObject({
      provider: 'api3',
      category: 'reference-rate',
      source: 'api3-reviewed-rate-dapi',
      metadata: { base: 'EZETH', quote: 'ETH', quoteType: 'reference-rate' },
    });
  });
});

describe('collectChainlinkSolanaForwardOnlyFeedRegistrySnapshot', () => {
  it('verifies owner, discriminator, description and freshness of pinned accounts', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    const nowSeconds = Math.floor(nowMs / 1000);
    const buildAccount = (
      description: string,
      timestamp: number,
      owner = REVIEWED_CHAINLINK_SOLANA_OWNER
    ) => {
      const bytes = Buffer.alloc(8 + CHAINLINK_SOLANA_HEADER_BYTES + 48);
      CHAINLINK_SOLANA_TRANSMISSIONS_DISCRIMINATOR.copy(bytes, 0);
      bytes.write(description, 106, 'ascii');
      bytes[138] = 8;
      bytes.writeUInt32LE(100, 143);
      bytes.writeUInt32LE(1, 148);
      bytes.writeUInt32LE(timestamp, 208);
      bytes.writeBigUInt64LE(4_700_000_000_000n, 216);
      return { owner, data: [bytes.toString('base64'), 'base64'] };
    };
    const fetchMock = installFetch((_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string; id: string };
      if (body.method === 'getGenesisHash') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: CHAINLINK_SOLANA_MAINNET_GENESIS_HASH,
        });
      }
      return jsonResponse({
        result: {
          value: REVIEWED_CHAINLINK_SOLANA_FEEDS.map((feed, index) =>
            buildAccount(`${feed.base} / USD`, index === 0 ? nowSeconds - 5 : nowSeconds - 10_000)
          ),
        },
      });
    });

    const result = await collectChainlinkSolanaForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.activeRows).toHaveLength(1);
    expect(result.activeRows[0]?.projection).toMatchObject({
      provider: 'chainlink',
      symbol: 'BTC/USD',
      chain_id: 0,
      address: REVIEWED_CHAINLINK_SOLANA_FEEDS[0]?.accountAddress,
      is_active: true,
      source: 'chainlink-reviewed-ocr2-transmissions',
    });
    expect(result.excludedCandidates).toHaveLength(REVIEWED_CHAINLINK_SOLANA_FEEDS.length - 1);
    expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
  });
});

describe('collectWinklinkForwardOnlyFeedRegistrySnapshot', () => {
  it('pins official aggregator addresses, decodes latestRoundData, and excludes stale feeds', async () => {
    const nowMs = Date.parse('2026-12-23T08:00:00.000Z');
    const nowSeconds = Math.floor(nowMs / 1000);
    const word = (value: bigint | number, width = 64) => value.toString(16).padStart(width, '0');
    const roundDataHex = (updatedAt: number) => {
      const answer = 47_345_213_670n; // 6-decimal BTC/USD
      return [
        word(100n), // uint80 roundId
        word(answer), // int256 answer
        word(BigInt(updatedAt)), // uint256 startedAt
        word(BigInt(updatedAt)), // uint256 updatedAt
        word(100n), // uint80 answeredInRound
      ].join('');
    };
    installFetch((_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        contract_address: string;
        function_selector: string;
      };
      const hex =
        body.function_selector === 'decimals()'
          ? word(6)
          : body.contract_address === 'TQoijQ1iZKRgJsAAWNPMu6amgtCJ3WMUV7'
            ? roundDataHex(nowSeconds - 60)
            : roundDataHex(nowSeconds - 200_000);
      return jsonResponse({ constant_result: [hex], energy_used: 0 });
    });

    const result = await collectWinklinkForwardOnlyFeedRegistrySnapshot({ nowMs });
    // BTC feed is fresh; every other reviewed aggregator response is stale.
    expect(result.activeRows).toHaveLength(1);
    expect(result.activeRows[0]?.projection).toMatchObject({
      provider: 'winklink',
      symbol: 'BTC/USD',
      chain_id: 0,
      address: 'TQoijQ1iZKRgJsAAWNPMu6amgtCJ3WMUV7',
      source: 'winklink-reviewed-aggregator',
    });
    expect(result.activeRows[0]?.naturalKey).toBe('TQoijQ1iZKRgJsAAWNPMu6amgtCJ3WMUV7');
    expect(result.excludedCandidates).toHaveLength(4);
    expect(result.excludedCandidates.every((c) => c.reasonCode === 'stale_or_unusable')).toBe(true);
    expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
    expect(result.observations[0]).toMatchObject({
      providerId: 'winklink',
      networkId: 'tron:mainnet',
      sourceTimestampIsOracleUpdate: true,
    });
  });
});

describe('collectReflectorForwardOnlyFeedRegistrySnapshot', () => {
  it('reads lastprice with contract assets() ScVals and excludes stale feeds', async () => {
    const nowMs = Date.parse('2026-12-23T08:00:00.000Z');
    const nowSeconds = Math.floor(nowMs / 1000);
    const { nativeToScVal, xdr } = await import('@stellar/stellar-sdk');
    // The collector reads serial metadata per contract (crypto, then forex)
    // followed by one lastprice call per reviewed asset in sorted-symbol order.
    const cryptoAssets = ['BTC', 'EURC', 'ETH', 'LINK', 'SOL', 'USDC', 'USDT', 'XRP'];
    const assetOrder = ['BTC', 'EURC', 'ETH', 'LINK', 'SOL', 'USDC', 'USDT', 'XAU', 'XRP'];
    const assetScVal = (symbol: string) =>
      xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), nativeToScVal(symbol, { type: 'symbol' })]);
    let callIndex = 0;
    installFetch(() => {
      let retval;
      if (callIndex === 0 || callIndex === 2) {
        retval = nativeToScVal(14, { type: 'u32' });
      } else if (callIndex === 1) {
        retval = xdr.ScVal.scvVec(cryptoAssets.map(assetScVal));
      } else if (callIndex === 3) {
        retval = xdr.ScVal.scvVec([assetScVal('XAU')]);
      } else {
        const symbol = assetOrder[callIndex - 4]!;
        const isFresh = symbol === 'BTC' || symbol === 'XAU';
        retval = xdr.ScVal.scvMap([
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('price'),
            val: nativeToScVal(47_000_000_000_000_000_000_000n, { type: 'i128' }),
          }),
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('timestamp'),
            val: nativeToScVal(BigInt(isFresh ? nowSeconds - 60 : nowSeconds - 10_000), {
              type: 'u64',
            }),
          }),
        ]);
      }
      callIndex += 1;
      return jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { results: [{ xdr: retval.toXDR('base64') }] },
      });
    });

    const result = await collectReflectorForwardOnlyFeedRegistrySnapshot({ nowMs });
    // BTC (crypto contract) and XAU (forex contract) are fresh; the rest are stale.
    expect(result.activeRows).toHaveLength(2);
    const btc = result.activeRows.find((row) => row.projection.symbol === 'BTC/USD');
    expect(btc?.projection).toMatchObject({
      provider: 'reflector',
      symbol: 'BTC/USD',
      chain_id: 0,
      address: REFLECTOR_CRYPTO_CONTRACT,
      source: 'reflector-soroban-reviewed-asset',
    });
    expect(btc?.naturalKey).toBe(`${REFLECTOR_CRYPTO_CONTRACT}:BTC`);
    const xau = result.activeRows.find((row) => row.projection.symbol === 'XAU/USD');
    expect(xau?.projection).toMatchObject({
      provider: 'reflector',
      symbol: 'XAU/USD',
      chain_id: 0,
      address: REFLECTOR_FOREX_CONTRACT,
      source: 'reflector-soroban-reviewed-asset',
    });
    expect(xau?.naturalKey).toBe(`${REFLECTOR_FOREX_CONTRACT}:XAU`);
    expect(result.excludedCandidates.length).toBeGreaterThan(0);
    expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
    expect(result.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: 'reflector',
          networkId: 'stellar:pubnet',
          sourceTimestampIsOracleUpdate: true,
        }),
      ])
    );
  });
});
