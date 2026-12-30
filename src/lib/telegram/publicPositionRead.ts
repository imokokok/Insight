import { keccak256, toBytes } from 'viem';

import { importPosition } from '@/lib/protocols/importer';
import { getProtocolById } from '@/lib/protocols/protocolRegistry';

const POSITION_IMPORT_PROTOCOL_ID: Record<string, string> = { 'venus-core-bnb': 'venus-bnb-chain' };

/**
 * One-time, unauthenticated public-position read for a Telegram lending
 * scenario. The zero address can never hold a position and Aave V3's
 * UiPoolDataProvider reverts (panic 0x32) on it, so it is reported as an
 * observed empty read instead of a reader outage.
 */
export async function readPublicLendingPosition(
  protocolId: string,
  address: string
): Promise<Record<string, unknown>> {
  const addressHash = keccak256(toBytes(address.toLowerCase()));
  if (/^0x0{40}$/.test(address)) {
    return {
      status: 'observed',
      readAt: new Date().toISOString(),
      addressHash,
      protocolId,
      collaterals: [],
      borrows: [],
      skippedAssets: 0,
      zeroAddress: true,
    };
  }
  try {
    const protocol = getProtocolById(POSITION_IMPORT_PROTOCOL_ID[protocolId] ?? protocolId);
    if (!protocol) throw new Error('PROTOCOL_NOT_FOUND');
    const imported = await importPosition(protocol, address as `0x${string}`);
    const rows = (entries: typeof imported.collaterals) =>
      entries.slice(0, 40).map((entry) => ({
        symbol: entry.symbol,
        amount: Number.isFinite(entry.amount) ? entry.amount : null,
        valueUsd:
          typeof entry.valueUsd === 'number' && Number.isFinite(entry.valueUsd)
            ? entry.valueUsd
            : null,
      }));
    return {
      status: 'observed',
      readAt: new Date(imported.importedAt).toISOString(),
      addressHash,
      protocolId: imported.protocolId,
      collaterals: rows(imported.collaterals),
      borrows: rows(imported.borrows),
      skippedAssets: imported.skippedAssets.length,
    };
  } catch (error) {
    // Bounded diagnostics only: the error class name and any numeric-style
    // code. Never the message, which can embed RPC URLs or address data.
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code: unknown }).code)
        : null;
    return {
      status: 'unavailable',
      readAt: new Date().toISOString(),
      addressHash,
      reason: 'protocol_reader_unavailable',
      errorName: error instanceof Error ? error.name : 'UnknownError',
      ...(code ? { errorCode: code } : {}),
    };
  }
}
