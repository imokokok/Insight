/**
 * @fileoverview Hard caps for the Position Lifecycle product.
 *
 * Position Lifecycle includes a bounded monitor, so its monitor polls and open
 * inventory are capped alongside open lifecycles.
 *
 * The numbers live here as code constants rather than environment config: the
 * REST routes, MCP tools and both services import this one module, so a change
 * applies to every surface at once. An env var could leave one surface on the
 * old limit and turn the flat product price into an open-ended commitment.
 * `externalCopyClaims`/`productLimits` tests pin the values; changing them
 * requires editing the test deliberately.
 *
 * Enforcement happens at the service boundary and is repeated by the DB
 * trigger (migration 0130) to bound concurrent purchases atomically.
 */

import { rateLimitStore } from '@/lib/api/middleware/rateLimitStore';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { createLogger } from '@/lib/utils/logger';

const logger = createLogger('product-limits');

export const PRODUCT_24H_LIMITS = {
  maxOpenLifecyclesPerKey: 3,
  maxMonitorPollsPerMinute: 10,
  monitorPollRateWindowMs: 60_000,
} as const;

export type ProductLimitScope = 'open_lifecycles' | 'poll_rate';

/** A structured refusal; the route layer maps it onto HTTP 429 (+ Retry-After for rate limits only). */
export class ProductLimitError extends Error {
  constructor(
    readonly scope: ProductLimitScope,
    readonly limit: number,
    readonly current: number,
    readonly retryAfterSeconds: number | null,
    readonly retryAfterBasis: 'recheck' | 'rate_window'
  ) {
    super(`Product limit reached: ${scope}`);
    this.name = 'ProductLimitError';
  }
}

type CountableTable = 'position_lifecycles';

async function countActiveSlots(table: CountableTable, apiKeyId: string): Promise<number> {
  const client = createServiceRoleClient();
  const { count, error } = await client
    .from(table)
    .select('id', { count: 'exact', head: true })
    .eq('api_key_id', apiKeyId)
    .eq('status', 'active')
    .gt('expires_at', new Date().toISOString());

  if (error) {
    logger.error('Product slot count failed; refusing new inventory', new Error(error.message), {
      table,
      apiKeyId,
    });
    throw new Error(`Product slot count failed for ${table}`, { cause: error });
  }
  return count ?? 0;
}

/** Refuse a new lifecycle when this key already holds the maximum. */
export async function assertOpenLifecycleSlot(apiKeyId: string | null | undefined): Promise<void> {
  if (!apiKeyId) return;
  const current = await countActiveSlots('position_lifecycles', apiKeyId);
  if (current >= PRODUCT_24H_LIMITS.maxOpenLifecyclesPerKey) {
    throw new ProductLimitError(
      'open_lifecycles',
      PRODUCT_24H_LIMITS.maxOpenLifecyclesPerKey,
      current,
      null,
      'recheck'
    );
  }
}

/** Count monitor polls against one shared rolling-minute budget. */
export async function consumePollRate(subject: string): Promise<void> {
  const { count, resetTime } = await rateLimitStore.increment(
    `product:position-monitor:poll:${subject}`,
    PRODUCT_24H_LIMITS.monitorPollRateWindowMs
  );
  if (count > PRODUCT_24H_LIMITS.maxMonitorPollsPerMinute) {
    throw new ProductLimitError(
      'poll_rate',
      PRODUCT_24H_LIMITS.maxMonitorPollsPerMinute,
      count,
      Math.max(1, Math.ceil((resetTime - Date.now()) / 1000)),
      'rate_window'
    );
  }
}

/** True when a Supabase error came from the migration-0130 concurrency trigger. */
export function isConcurrencyTriggerError(message: string | undefined): boolean {
  return (message ?? '').includes('product_concurrency_limit');
}

/**
 * MCP surfaces return tool errors rather than HTTP responses, so the 429
 * semantics (scope, limit, current, and the action needed) are carried in the
 * message text. Concurrency refusals deliberately omit a retry delay: no slot
 * frees on a clock, so telling an agent to wait invites a retry storm.
 */
export function productLimitMessage(error: ProductLimitError): string {
  if (error.scope === 'poll_rate') {
    return (
      `product_limit (${error.scope}): limit ${error.limit}, current ${error.current}. ` +
      `Retry after ${error.retryAfterSeconds}s — the rolling minute must reset.`
    );
  }
  return (
    `product_limit (${error.scope}): limit ${error.limit}, current ${error.current}. ` +
    'No Retry-After: a lifecycle slot frees only when a lifecycle is closed ' +
    'or after its 24h expiry. Release a slot before retrying.'
  );
}
