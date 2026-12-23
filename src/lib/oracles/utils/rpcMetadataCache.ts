import { z } from 'zod';

/**
 * Contract metadata is static across ordinary price rounds. Chainlink verifies
 * the cached phase against every live latestRoundData response and refreshes it
 * on an aggregator change, so a longer TTL avoids repeat ABI reads without
 * making the price itself stale.
 *
 * This is a process-local cache only. The former Supabase
 * `oracle_rpc_metadata_cache` cross-run persistence was retired with the
 * legacy feed stores — a fresh process simply re-reads contract metadata once
 * per feed within the same collection pass.
 */
export const RPC_METADATA_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 4096;
const decimals = z.number().int().min(0).max(255);
const identity = {
  chain_id: z.number().int().positive().safe(),
  address: z.string().regex(/^0x[0-9a-f]{40}$/),
  checked_at: z.string().datetime({ offset: true }),
};
const rowSchema = z.discriminatedUnion('provider', [
  z
    .object({
      ...identity,
      provider: z.literal('chainlink'),
      data: z
        .object({
          decimals,
          phase: z.number().int().min(0).max(65535),
          description: z.string().max(4096),
          version: z.string().regex(/^(0|[1-9][0-9]{0,77})$/),
        })
        .strict(),
    })
    .strict(),
  z
    .object({ ...identity, provider: z.literal('api3'), data: z.object({ decimals }).strict() })
    .strict(),
]);
type Row = z.infer<typeof rowSchema>;
type Provider = Row['provider'];
export type ChainlinkMetadata = Extract<Row, { provider: 'chainlink' }>['data'];
export type Api3Metadata = Extract<Row, { provider: 'api3' }>['data'];
const entries = new Map<string, Row>();

function key(provider: Provider, chainId: number, address: string): string {
  return `${provider}:${chainId}:${address.toLowerCase()}`;
}

function fresh(row: Row, now: number): boolean {
  const age = now - Date.parse(row.checked_at);
  return age >= 0 && age < RPC_METADATA_TTL_MS;
}

export function clearRpcMetadataCache(): void {
  entries.clear();
}

export function getRpcMetadata(
  provider: 'chainlink',
  chainId: number,
  address: string
): ChainlinkMetadata | null;
export function getRpcMetadata(
  provider: 'api3',
  chainId: number,
  address: string
): Api3Metadata | null;
export function getRpcMetadata(
  provider: Provider,
  chainId: number,
  address: string
): Row['data'] | null {
  const cacheKey = key(provider, chainId, address);
  const row = entries.get(cacheKey);
  if (!row) return null;
  if (!fresh(row, Date.now())) {
    entries.delete(cacheKey);
    return null;
  }
  return row.data;
}

/** Only actual successful contract reads enter this cache; catalog defaults never do. */
export function rememberRpcMetadata(
  provider: Provider,
  chainId: number,
  address: string,
  data: unknown,
  checkedAt: number = Date.now()
): void {
  const parsed = rowSchema.safeParse({
    provider,
    chain_id: chainId,
    address: address.toLowerCase(),
    checked_at: new Date(checkedAt).toISOString(),
    data,
  });
  if (!parsed.success || !fresh(parsed.data, Date.now())) return;
  const row = parsed.data;
  const cacheKey = key(provider, chainId, address);
  const existing = entries.get(cacheKey);
  if (existing && Date.parse(existing.checked_at) > checkedAt) return;
  if (!existing && entries.size >= MAX_ENTRIES) {
    // Bounded process memory. Eviction only causes another live read.
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  entries.set(cacheKey, row);
}
