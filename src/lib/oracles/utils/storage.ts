import { getTursoPriceClient } from '@/lib/turso/price/client';
import {
  loadTursoLatestPrice,
  loadTursoPriceHistoryPage,
  type TursoLatestPriceRecord,
  type TursoPriceHistoryRecord,
} from '@/lib/turso/price/historyRepository';
import { ensureTursoPriceSchema } from '@/lib/turso/price/schema';
import { createLogger, normalizeError } from '@/lib/utils/logger';
import { type PriceData, type OracleProvider, type Blockchain } from '@/types/oracle';

import { BLOCKCHAIN_TO_CHAIN_ID, getBlockchainByChainId } from '../constants/chainMapping';

const logger = createLogger('oracle-storage');

interface OracleStorageConfig {
  enabled: boolean;
  defaultExpirationHours: number;
}

const storageConfig: OracleStorageConfig = {
  enabled: true,
  defaultExpirationHours: 24,
};

const MAX_ORACLE_HISTORY_ROWS = 10_000;

/** Chainlink and API3 remain live-only on normal request paths. */
export function supportsPricePersistence(provider: OracleProvider): boolean {
  return provider !== 'chainlink' && provider !== 'api3';
}

export function shouldUseDatabase(): boolean {
  return typeof window === 'undefined' && storageConfig.enabled;
}

function snapshotToPriceData(
  row: Pick<
    TursoLatestPriceRecord | TursoPriceHistoryRecord,
    'snapshot_ts' | 'provider' | 'symbol' | 'chain_id' | 'price' | 'confidence' | 'data_age_seconds'
  >,
  source: 'price_latest' | 'price_snapshots',
  requestedChain?: Blockchain
): PriceData | null {
  if (
    typeof row.snapshot_ts !== 'string' ||
    typeof row.provider !== 'string' ||
    typeof row.symbol !== 'string'
  ) {
    return null;
  }
  const price = Number(row.price);
  const snapshotTimestamp = Date.parse(row.snapshot_ts);
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(snapshotTimestamp)) return null;

  const confidence = row.confidence === null ? undefined : Number(row.confidence);
  const dataAgeSeconds = row.data_age_seconds === null ? null : Number(row.data_age_seconds);
  const chainId = Number(row.chain_id);
  const timestamp =
    dataAgeSeconds !== null && Number.isFinite(dataAgeSeconds) && dataAgeSeconds >= 0
      ? snapshotTimestamp - dataAgeSeconds * 1_000
      : snapshotTimestamp;

  return {
    provider: row.provider as OracleProvider,
    symbol: row.symbol,
    chain: requestedChain ?? getBlockchainByChainId(chainId),
    price,
    timestamp,
    ingestionTimestamp: snapshotTimestamp,
    confidence: Number.isFinite(confidence) ? confidence : undefined,
    source,
  };
}

async function readLatestTursoPrice(
  provider: OracleProvider,
  symbol: string,
  chain?: Blockchain
): Promise<TursoLatestPriceRecord | null> {
  const client = getTursoPriceClient();
  await ensureTursoPriceSchema(client);
  return loadTursoLatestPrice(client, {
    provider,
    symbol: symbol.toUpperCase(),
    chainId: chain ? (BLOCKCHAIN_TO_CHAIN_ID[chain] ?? 0) : undefined,
    successOnly: true,
  });
}

/** Read the newest canonical 15-minute observation after a live request fails. */
export async function getLatestPriceSnapshotFromDatabase(
  provider: OracleProvider,
  symbol: string,
  chain?: Blockchain
): Promise<PriceData | null> {
  if (!shouldUseDatabase()) return null;
  try {
    const latest = await readLatestTursoPrice(provider, symbol, chain);
    return latest ? snapshotToPriceData(latest, 'price_snapshots', chain) : null;
  } catch (error) {
    logger.error('Failed to read latest price snapshot from Turso', normalizeError(error));
    return null;
  }
}

/** Rich `price_records` rows are intentionally not retained in the new architecture. */
export async function savePriceToDatabase(_priceData: PriceData): Promise<boolean> {
  return false;
}

/** Snapshot ingest is the only writer for the canonical price history. */
export async function savePricesToDatabase(_prices: PriceData[]): Promise<number> {
  return 0;
}

/** Read the newest canonical price from Turso `price_latest`. */
export async function getPriceFromDatabase(
  provider: OracleProvider,
  symbol: string,
  chain?: Blockchain
): Promise<PriceData | null> {
  if (!shouldUseDatabase()) return null;
  try {
    const latest = await readLatestTursoPrice(provider, symbol, chain);
    return latest ? snapshotToPriceData(latest, 'price_latest', chain) : null;
  } catch (error) {
    logger.error('Failed to read latest price from Turso', normalizeError(error));
    return null;
  }
}

/** Read bounded historical observations from canonical Turso `price_snapshots`. */
export async function getHistoricalPricesFromDatabase(
  provider: OracleProvider,
  symbol: string,
  chain: Blockchain | undefined,
  period: number
): Promise<PriceData[] | null> {
  if (!shouldUseDatabase() || !Number.isSafeInteger(period) || period < 1) return null;

  try {
    const endTime = Date.now();
    const startTime = endTime - period * 60 * 60 * 1_000;
    const limit = Math.min(Math.ceil(period * 4), MAX_ORACLE_HISTORY_ROWS);
    const client = getTursoPriceClient();
    await ensureTursoPriceSchema(client);
    const rows = await loadTursoPriceHistoryPage(client, startTime, endTime, {
      providers: [provider],
      symbol: symbol.toUpperCase(),
      chainId: chain ? (BLOCKCHAIN_TO_CHAIN_ID[chain] ?? 0) : undefined,
      successOnly: true,
      ascending: true,
      limit,
    });

    const prices = rows
      .map((row) => snapshotToPriceData(row, 'price_snapshots', chain))
      .filter((price): price is PriceData => price !== null);
    return prices.length > 0 ? prices : null;
  } catch (error) {
    logger.error('Failed to read historical price snapshots from Turso', normalizeError(error));
    return null;
  }
}
