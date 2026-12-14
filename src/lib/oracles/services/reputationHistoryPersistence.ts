import type { createServiceRoleClient } from '@/lib/supabase/server';

export interface ReputationHistoryPersistenceRow {
  provider: string;
  symbol: string;
  snapshot_time: string;
}

type ServiceRoleClient = ReturnType<typeof createServiceRoleClient>;

/**
 * Select the rows not yet stored for one scheduled snapshot slot. The
 * reputation workflow's non-cancelling concurrency group serializes retries;
 * this indexed equality read lets a partial prior insert resume without
 * appending duplicate provider/symbol samples.
 */
export async function selectUnstoredReputationHistoryRows<
  T extends ReputationHistoryPersistenceRow,
>(supabase: ServiceRoleClient, rows: readonly T[]): Promise<T[]> {
  if (rows.length === 0) return [];
  if (rows.length > 500) {
    throw new Error('Reputation history slot exceeds the 500-row idempotency limit');
  }

  const snapshotTime = rows[0].snapshot_time;
  if (!snapshotTime || rows.some((row) => row.snapshot_time !== snapshotTime)) {
    throw new Error('Reputation history idempotency check requires one snapshot slot');
  }

  const { data, error } = await supabase
    .from('reputation_history')
    .select('provider,symbol')
    .eq('snapshot_time', snapshotTime)
    .limit(501);
  if (error) throw new Error(`Failed to check reputation history slot: ${error.message}`);
  if (!Array.isArray(data) || data.length > 500) {
    throw new Error('Reputation history slot exceeds the 500-row idempotency limit');
  }

  const stored = new Set<string>();
  for (const row of data) {
    if (
      !row ||
      typeof row.provider !== 'string' ||
      typeof row.symbol !== 'string' ||
      row.provider.length === 0 ||
      row.symbol.length === 0
    ) {
      throw new Error('Reputation history idempotency query returned an invalid key');
    }
    stored.add(JSON.stringify([row.provider, row.symbol]));
  }

  const pending: T[] = [];
  for (const row of rows) {
    const key = JSON.stringify([row.provider, row.symbol]);
    if (stored.has(key)) continue;
    stored.add(key);
    pending.push(row);
  }
  return pending;
}
