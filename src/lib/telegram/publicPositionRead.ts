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
function classifyReaderError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const httpStatus = /^RPC call failed: (\d{3})$/.exec(message);
  if (httpStatus) return `rpc_http_${httpStatus[1]}`;
  if (/^No RPC config for chain \d+$/.test(message)) return 'no_rpc_config';
  if (/^No RPC endpoints/.test(message)) return 'no_rpc_endpoints';
  if (/^Contract revert/.test(message)) return 'contract_revert';
  if (/^Contract call returned empty data/.test(message)) return 'empty_data';
  if (/^PROTOCOL_NOT_FOUND$/.test(message)) return 'protocol_not_found';
  if (/^On-chain import is not supported/.test(message)) return 'unsupported_import';
  if (/^Unsupported blockchain/.test(message)) return 'unsupported_chain';
  if (/^Request aborted/.test(message)) return 'aborted';
  if (/^RPC error: /.test(message)) {
    if (/execution reverted|revert/i.test(message)) return 'rpc_revert';
    if (/rate limit|too many requests|429/i.test(message)) return 'rpc_rate_limited';
    if (/timeout|timed out/i.test(message)) return 'rpc_timeout';
    return 'rpc_error';
  }
  if (/timeout|timed out/i.test(message)) return 'timeout';
  if (/Failed to fetch|fetch failed|network/i.test(message)) return 'fetch_failed';
  return 'unclassified';
}

function summarizeReaderError(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const text = error.message
    .replace(/https?:\/\/[^\s"'<>]+/gi, '<url>')
    .replace(/0x[0-9a-f]+/gi, '<hex>')
    .replace(/\b\d{6,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, 120) : null;
}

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
    const summary = summarizeReaderError(error);
    return {
      status: 'unavailable',
      readAt: new Date().toISOString(),
      addressHash,
      reason: 'protocol_reader_unavailable',
      errorName: error instanceof Error ? error.name : 'UnknownError',
      errorKind: classifyReaderError(error),
      ...(summary ? { errorSummary: summary } : {}),
      ...(code ? { errorCode: code } : {}),
    };
  }
}
