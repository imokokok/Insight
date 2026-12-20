import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import { readRobinhoodUsdgBenchmarkLegForProbe } from '@/lib/dex/telegramDexAssessment';
import {
  getUniswapV3MarketSnapshot,
  reviewedUniswapV3PublicProfile,
  UniswapV3MarketRpcClient,
  type UniswapV3Hex,
  type UniswapV3MarketBlock,
} from '@/lib/dex/uniswapV3Market';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const PROFILE_ID = 'robinhood-uniswap-v3-weth-usdg-100' as const;

const POOL_SELECTOR_CODES: Record<string, string> = {
  '0x0dfe1681': 'ROBINHOOD_RPC_POOL_TOKEN0_FAILED',
  '0xd21220a7': 'ROBINHOOD_RPC_POOL_TOKEN1_FAILED',
  '0xddca3f43': 'ROBINHOOD_RPC_POOL_FEE_FAILED',
  '0x1a686502': 'ROBINHOOD_RPC_POOL_LIQUIDITY_FAILED',
  '0x3850c7bd': 'ROBINHOOD_RPC_POOL_SLOT0_FAILED',
  '0x883bdbfd': 'ROBINHOOD_RPC_POOL_OBSERVE_FAILED',
};

function poolCallFailureCode(data: UniswapV3Hex): string {
  return POOL_SELECTOR_CODES[data.slice(0, 10).toLowerCase()] ?? 'ROBINHOOD_RPC_POOL_CALL_FAILED';
}

function safeReason(error: unknown, fallback = 'ROBINHOOD_PROBE_FAILED'): string {
  if (error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)) return error.message;
  return fallback;
}

/**
 * Distinguish which deployed runtime RPC step failed without exposing provider
 * error text. The snapshot itself still runs through the reviewed reader.
 */
class StagedRpcClient extends UniswapV3MarketRpcClient {
  constructor(
    chainId: number,
    endpoints: readonly string[],
    private readonly targets: { factory: string; pool: string; quoter: string; tokens: string[] }
  ) {
    super(chainId, endpoints);
  }

  private stage(code: string, run: () => Promise<unknown>): Promise<unknown> {
    return run().catch(() => {
      throw new Error(code);
    });
  }

  override async getChainId(signal?: AbortSignal): Promise<number> {
    return (await this.stage('ROBINHOOD_RPC_CHAIN_ID_FAILED', () =>
      super.getChainId(signal)
    )) as number;
  }

  override async getBlockNumber(signal?: AbortSignal): Promise<bigint> {
    return (await this.stage('ROBINHOOD_RPC_BLOCK_NUMBER_FAILED', () =>
      super.getBlockNumber(signal)
    )) as bigint;
  }

  override async getBlock(
    blockNumber: bigint,
    signal?: AbortSignal
  ): Promise<UniswapV3MarketBlock> {
    return (await this.stage('ROBINHOOD_RPC_BLOCK_FAILED', () =>
      super.getBlock(blockNumber, signal)
    )) as UniswapV3MarketBlock;
  }

  override async call(
    to: UniswapV3Hex,
    data: UniswapV3Hex,
    blockNumber: bigint,
    signal?: AbortSignal
  ): Promise<UniswapV3Hex> {
    const target = to.toLowerCase();
    const code =
      target === this.targets.factory.toLowerCase()
        ? 'ROBINHOOD_RPC_GET_POOL_FAILED'
        : target === this.targets.pool.toLowerCase()
          ? poolCallFailureCode(data)
          : target === this.targets.quoter.toLowerCase()
            ? 'ROBINHOOD_RPC_QUOTE_FAILED'
            : this.targets.tokens.some((token) => token.toLowerCase() === target)
              ? 'ROBINHOOD_RPC_BALANCE_FAILED'
              : 'ROBINHOOD_RPC_CALL_FAILED';
    return (await this.stage(code, () =>
      super.call(to, data, blockNumber, signal)
    )) as UniswapV3Hex;
  }

  override async getCode(
    address: UniswapV3Hex,
    blockNumber: bigint,
    signal?: AbortSignal
  ): Promise<UniswapV3Hex> {
    return (await this.stage('ROBINHOOD_RPC_CODE_FAILED', () =>
      super.getCode(address, blockNumber, signal)
    )) as UniswapV3Hex;
  }
}

function mapSnapshotReason(error: unknown): string {
  if (error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)) return error.message;
  const message = error instanceof Error ? error.message : '';
  if (/runtime code/i.test(message)) return 'ROBINHOOD_CODE_IDENTITY_MISMATCH';
  if (/freshness/i.test(message)) return 'ROBINHOOD_BLOCK_STALE';
  if (/provenance|liquidity/i.test(message)) return 'ROBINHOOD_POOL_PROVENANCE_FAILED';
  if (/TWAP/i.test(message)) return 'ROBINHOOD_TWAP_INVALID';
  if (/Quoter|quote/i.test(message)) return 'ROBINHOOD_QUOTE_INVALID';
  if (/RPC .* unavailable/i.test(message)) return 'ROBINHOOD_RPC_UNAVAILABLE';
  return 'ROBINHOOD_SNAPSHOT_FAILED';
}

async function readSnapshot() {
  try {
    const profile = reviewedUniswapV3PublicProfile(PROFILE_ID);
    const rpc = new StagedRpcClient(profile.chainId, profile.rpcEndpoints, {
      factory: profile.factory,
      pool: profile.pool,
      quoter: profile.quoterV2,
      tokens: [profile.token0.address, profile.token1.address],
    });
    return await getUniswapV3MarketSnapshot(profile, {
      rpc,
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new Error(mapSnapshotReason(error));
  }
}

async function readBenchmarkLeg() {
  try {
    return await readRobinhoodUsdgBenchmarkLegForProbe({ signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new Error(safeReason(error, 'ROBINHOOD_BENCHMARK_LEG_FAILED'));
  }
}

/**
 * Authenticated production probe for the reviewed Robinhood Chain WETH/USDG
 * quote route. Exercises the exact snapshot path (pool provenance, runtime
 * code identity, TWAP, quotes, block freshness) and the reviewed USDG/USD
 * benchmark leg. Returns only identity and timing data.
 */
export async function GET(request: Request) {
  const authResponse = verifyCronSecret(request);
  if (authResponse) return authResponse;

  try {
    const snapshot = await readSnapshot();
    const leg = await readBenchmarkLeg();
    const feedAgeSeconds = (Date.now() - Date.parse(leg.observedAt)) / 1_000;
    if (!Number.isFinite(feedAgeSeconds) || feedAgeSeconds < -60 || feedAgeSeconds > 86_400) {
      throw new Error('ROBINHOOD_BENCHMARK_LEG_STALE');
    }

    return NextResponse.json(
      {
        status: 'ok',
        checkedAt: new Date().toISOString(),
        profile: PROFILE_ID,
        chainId: snapshot.chainId,
        venue: snapshot.venue,
        pool: snapshot.contracts.pool,
        feeTier: snapshot.contracts.feeTier,
        codeIdentityVerified: Boolean(snapshot.contracts.codeIdentity),
        block: snapshot.block,
        sourceFreshnessSeconds: snapshot.sourceFreshnessSeconds,
        quoteCount: snapshot.quotes.length,
        benchmarkLeg: {
          provider: 'chainlink-data-feeds:4663:usdg-usd',
          observedAt: leg.observedAt,
          ageSeconds: Math.max(0, Math.round(feedAgeSeconds)),
        },
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    return NextResponse.json(
      { status: 'unavailable', code: safeReason(error) },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
