import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import {
  readHypercoreReserveAtPinnedBlock,
  HYPERCORE_AMOUNT_SCALE,
} from '@/lib/hypercore/hypercoreEvmEvidence';
import { readHypercoreNamedReserve } from '@/lib/hypercore/hypercoreMarketData';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ASSET = 'HYPE' as const;

function safeReason(error: unknown, fallback = 'HYPERCORE_PROBE_FAILED'): string {
  if (error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)) return error.message;
  return fallback;
}

async function readInfo() {
  try {
    return await readHypercoreNamedReserve(ASSET);
  } catch (error) {
    throw new Error(safeReason(error, 'HYPERCORE_INFO_READ_FAILED'));
  }
}

async function readEvm(tokenIndex: number) {
  try {
    return await readHypercoreReserveAtPinnedBlock(tokenIndex);
  } catch (error) {
    throw new Error(safeReason(error, 'HYPERCORE_EVM_READ_FAILED'));
  }
}

function withinTolerance(observed: number, reported: string, tolerancePct: number): boolean {
  const expected = Number(reported);
  return (
    Number.isFinite(observed) &&
    Number.isFinite(expected) &&
    expected > 0 &&
    Math.abs(observed - expected) / expected <= tolerancePct / 100
  );
}

/** Authenticated production probe for the exact HyperCore Earn evidence path Telegram depends on. */
export async function GET(request: Request) {
  const authResponse = verifyCronSecret(request);
  if (authResponse) return authResponse;

  try {
    const info = await readInfo();
    const evm = await readEvm(info.tokenIndex);
    const ageSeconds = (Date.now() - Date.parse(evm.blockTimestamp)) / 1_000;
    if (!Number.isFinite(ageSeconds) || ageSeconds < -30 || ageSeconds > 120) {
      throw new Error('HYPERCORE_BLOCK_STALE');
    }
    const reportedLtvBps = Math.round(Number(info.ltv) * 10_000);
    if (!Number.isFinite(reportedLtvBps) || evm.ltvBps !== reportedLtvBps.toString()) {
      throw new Error('HYPERCORE_LTV_MISMATCH');
    }
    if (!withinTolerance(Number(evm.oraclePxRaw) / 1_000_000, info.oraclePx, 2)) {
      throw new Error('HYPERCORE_ORACLE_MISMATCH');
    }
    if (
      !withinTolerance(Number(evm.totalSuppliedRaw) / HYPERCORE_AMOUNT_SCALE, info.totalSupplied, 2)
    ) {
      throw new Error('HYPERCORE_SUPPLY_MISMATCH');
    }

    return NextResponse.json(
      {
        status: 'ok',
        checkedAt: new Date().toISOString(),
        asset: ASSET,
        tokenIndex: info.tokenIndex,
        block: {
          number: evm.blockNumber,
          hash: evm.blockHash,
          timestamp: evm.blockTimestamp,
        },
        precompile: evm.precompile,
        retrievedAt: evm.retrievedAt,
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
