import { encodeAbiParameters, encodeFunctionResult } from 'viem';

import {
  CHAINLINK_SOLANA_HEADER_BYTES,
  CHAINLINK_SOLANA_TRANSMISSIONS_DISCRIMINATOR,
} from '@/lib/oracles/constants/chainlinkSolana';
import {
  FTSOV2_ABI,
  FTSOV2_ADDRESS,
  FLARE_SYMBOL_TO_FEED_ID,
} from '@/lib/oracles/constants/flareConstants';
import {
  REVIEWED_CHAINLINK_SOLANA_FEEDS,
  REVIEWED_CHAINLINK_SOLANA_OWNER,
} from '@/lib/oracles/constants/reviewedChainlinkSolanaFeedCatalog';

import { collectApi3ForwardOnlyFeedRegistrySnapshot } from '../api3ForwardOnlyFeedRegistrySource';
import { collectBandForwardOnlyFeedRegistrySnapshot } from '../bandForwardOnlyFeedRegistrySource';
import { collectChainlinkSolanaForwardOnlyFeedRegistrySnapshot } from '../chainlinkSolanaForwardOnlyFeedRegistrySource';
import { collectDiaForwardOnlyFeedRegistrySnapshot } from '../diaForwardOnlyFeedRegistrySource';
import { collectFlareForwardOnlyFeedRegistrySnapshot } from '../flareForwardOnlyFeedRegistrySource';
import {
  SUPRA_PROOF_PARAMETER,
  collectSupraForwardOnlyFeedRegistrySnapshot,
} from '../supraForwardOnlyFeedRegistrySource';

function jsonResponse(payload: unknown, status = 200) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let delivered = false;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map<string, string>(),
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
    installFetch((url) => {
      const signalId = decodeURIComponent(url.split('/').pop()!);
      const isBtc = signalId === 'CS:BTC-USD';
      return jsonResponse({
        price: {
          status: 'PRICE_STATUS_AVAILABLE',
          signal_id: signalId,
          price: isBtc ? '47000000000000' : '1000000000',
          timestamp: String(isBtc ? nowSeconds - 5 : nowSeconds - 10_000),
        },
      });
    });

    const result = await collectBandForwardOnlyFeedRegistrySnapshot({ nowMs });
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
                    pair: 0,
                    price: 47_000_000_000_000_000_000_000n,
                    timestamp: BigInt(nowMilliseconds - 5_000),
                    decimals: 18,
                    round: 1n,
                  },
                  {
                    pair: 41,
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
    expect(result.activeRows.some((row) => row.naturalKey === 'pair:0')).toBe(true);
    expect(result.excludedCandidates.some((candidate) => candidate.naturalKey === 'pair:41')).toBe(
      true
    );
    expect(result.activeRows.find((row) => row.naturalKey === 'pair:0')?.projection).toMatchObject({
      provider: 'supra',
      symbol: 'BTC/USD',
      chain_id: 0,
      is_active: true,
    });
    expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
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
    expect(result.excludedCandidates.length).toBeGreaterThan(0);
    expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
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
    installFetch(() =>
      jsonResponse({
        result: {
          value: REVIEWED_CHAINLINK_SOLANA_FEEDS.map((feed, index) =>
            buildAccount(`${feed.base} / USD`, index === 0 ? nowSeconds - 5 : nowSeconds - 10_000)
          ),
        },
      })
    );

    const result = await collectChainlinkSolanaForwardOnlyFeedRegistrySnapshot({ nowMs });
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
