import { rateLimitStore } from '@/lib/api/middleware/rateLimitStore';
import { PLANS, normalizePlan, type Plan } from '@/lib/billing/plans';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { createLogger, normalizeError } from '@/lib/utils/logger';

const logger = createLogger('api-key');

const KEY_PREFIX = 'ins_';
const KEY_BYTES = 32;
let usageFailureWarningHour = -1;
const usageFailureWarnedShards = new Set<string>();

interface ApiKeyRecord {
  id: string;
  user_id: string;
  name: string;
  key_hash: string;
  key_prefix: string;
  plan: string;
  rate_limit: number;
  is_active: boolean;
  last_used_at: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApiKeyValidationResult {
  keyId: string;
  userId: string;
  plan: string;
  rateLimit: number;
}

/** A database failure while authenticating is temporary, not an invalid key. */
export class ApiKeyStoreUnavailableError extends Error {
  readonly code = 'API_KEY_STORE_UNAVAILABLE';

  constructor() {
    super('API key verification is temporarily unavailable');
    this.name = 'ApiKeyStoreUnavailableError';
  }
}

interface GeneratedApiKey {
  name: string;
  plainKey: string;
  prefix: string;
  keyHash: string;
}

async function hashApiKey(plainKey: string): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(plainKey));
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function generateApiKey(name: string): GeneratedApiKey {
  const randomBytes = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  const randomPart = Array.from(randomBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const plainKey = `${KEY_PREFIX}${randomPart}`;
  const prefix = plainKey.slice(0, 8);

  return {
    name,
    plainKey,
    prefix,
    keyHash: '', // filled by caller after awaiting hashApiKey
  };
}

async function prepareApiKeyForStorage(name: string): Promise<GeneratedApiKey> {
  const generated = generateApiKey(name);
  const keyHash = await hashApiKey(generated.plainKey);
  return { ...generated, keyHash };
}

// Short-lived cache for validated API keys. Avoids a DB round-trip on every
// single API request for high-frequency consumers. A revoked/deactivated key
// may remain valid for up to CACHE_TTL_MS after revocation — this is an
// acceptable trade-off (the hourly api-keys-deactivation cron is far slower).
// Cache miss / lookup error falls through to a live DB query.
const API_KEY_CACHE_TTL_MS = 30 * 1000; // 30 seconds
const apiKeyCache = new Map<string, { result: ApiKeyValidationResult | null; expiresAt: number }>();

// Authentication runs before route-specific deadlines, so bound the Supabase
// lookup separately. A stalled PostgREST request must become a retryable 503
// instead of holding the Worker open until its platform timeout.
const API_KEY_LOOKUP_TIMEOUT_MS = 8_000;

function getCachedApiKey(keyHash: string): ApiKeyValidationResult | null | undefined {
  const entry = apiKeyCache.get(keyHash);
  if (!entry) return undefined; // cache miss
  if (Date.now() >= entry.expiresAt) {
    apiKeyCache.delete(keyHash);
    return undefined; // expired
  }
  return entry.result;
}

function setCachedApiKey(
  keyHash: string,
  result: ApiKeyValidationResult | null,
  validUntil?: number
): void {
  const cacheExpiry = Date.now() + API_KEY_CACHE_TTL_MS;
  const expiresAt = validUntil === undefined ? cacheExpiry : Math.min(cacheExpiry, validUntil);
  apiKeyCache.set(keyHash, { result, expiresAt });
  // Lazy eviction: if the cache grows large, prune expired entries to bound
  // memory. This only runs on insert, not on the hot read path.
  if (apiKeyCache.size > 1000) {
    const now = Date.now();
    for (const [k, v] of apiKeyCache) {
      if (now > v.expiresAt) apiKeyCache.delete(k);
    }
  }
}

/** Invalidate a cached key immediately (e.g. after revocation). */
function invalidateApiKeyCache(keyHash?: string): void {
  if (keyHash) {
    apiKeyCache.delete(keyHash);
  } else {
    apiKeyCache.clear();
  }
}

export async function validateApiKey(plainKey: string): Promise<ApiKeyValidationResult | null> {
  // API keys are opaque tokens but have no meaningful surrounding whitespace.
  // Normalize copy/paste whitespace before hashing so a terminal or host that
  // preserves a trailing newline does not turn a valid key into a false 401.
  const normalizedKey = plainKey.trim();
  if (!normalizedKey.startsWith(KEY_PREFIX)) {
    return null;
  }

  const keyHash = await hashApiKey(normalizedKey);

  const cached = getCachedApiKey(keyHash);
  if (cached !== undefined) {
    return cached;
  }

  try {
    const client = createServiceRoleClient();
    const { data, error } = await client
      .from('api_keys')
      .select('id, user_id, plan, rate_limit, is_active, expires_at')
      .eq('key_hash', keyHash)
      .abortSignal(AbortSignal.timeout(API_KEY_LOOKUP_TIMEOUT_MS))
      .maybeSingle();

    if (error) {
      // A transient database error is not evidence that the caller's key is
      // invalid. Do not cache it as a negative result; let the auth boundary
      // return a retryable service error instead of a misleading 401.
      logger.warn('API key lookup unavailable', { error: error.message });
      throw new ApiKeyStoreUnavailableError();
    }

    if (!data) {
      // Key not found in DB — cache the negative result to avoid repeated
      // lookups for invalid keys.
      logger.debug('API key not found');
      setCachedApiKey(keyHash, null);
      return null;
    }

    if (!data.is_active) {
      logger.debug('API key is inactive', { keyId: data.id });
      setCachedApiKey(keyHash, null);
      return null;
    }

    const validUntil = data.expires_at ? Date.parse(data.expires_at) : undefined;
    if (validUntil !== undefined && (!Number.isFinite(validUntil) || validUntil <= Date.now())) {
      logger.debug('API key expired or has an invalid expiry', { keyId: data.id });
      setCachedApiKey(keyHash, null);
      return null;
    }

    const result: ApiKeyValidationResult = {
      keyId: data.id,
      userId: data.user_id,
      plan: data.plan,
      rateLimit: data.rate_limit,
    };

    setCachedApiKey(keyHash, result, validUntil);

    // Update last_used_at asynchronously; do not block the request on this.
    // Throttled by the cache: only fires once per CACHE_TTL_MS per key.
    client
      .from('api_keys')
      .update({ last_used_at: new Date().toISOString() })
      .eq('id', data.id)
      .then(({ error: updateError }) => {
        if (updateError) {
          logger.warn('Failed to update last_used_at', {
            keyId: data.id,
            error: updateError.message,
          });
        }
      });

    return result;
  } catch (error) {
    if (error instanceof ApiKeyStoreUnavailableError) throw error;
    logger.error('API key validation failed', normalizeError(error));
    throw new ApiKeyStoreUnavailableError();
  }
}

export async function listApiKeysForUser(
  userId: string
): Promise<Omit<ApiKeyRecord, 'key_hash'>[]> {
  const client = createServiceRoleClient();
  const { data, error } = await client
    .from('api_keys')
    .select(
      'id, user_id, name, key_prefix, plan, rate_limit, is_active, last_used_at, expires_at, created_at, updated_at'
    )
    .eq('user_id', userId)
    .eq('is_active', true)
    .order('created_at', { ascending: false });

  if (error) {
    logger.error('Failed to list API keys', error);
    throw new Error('Failed to list API keys');
  }

  return data ?? [];
}

export async function createApiKeyForUser(
  userId: string,
  name: string,
  options: {
    plan?: string;
    rateLimit?: number;
    expiresAt?: string | null;
  } = {}
): Promise<{ record: Omit<ApiKeyRecord, 'key_hash'>; plainKey: string }> {
  const prepared = await prepareApiKeyForStorage(name);
  const client = createServiceRoleClient();

  const plan: Plan = normalizePlan(options.plan);
  // Default rate_limit comes from the plan config (Developer=60,
  // Usage Pack 300K=300, Usage Pack 1M=1,200, Enterprise unlimited). Explicit
  // overrides (e.g. admin tooling) still win.
  const rateLimit = options.rateLimit ?? PLANS[plan].rateLimit;

  const { data, error } = await client
    .from('api_keys')
    .insert({
      user_id: userId,
      name: prepared.name,
      key_hash: prepared.keyHash,
      key_prefix: prepared.prefix,
      plan,
      rate_limit: rateLimit,
      expires_at: options.expiresAt ?? null,
    })
    .select(
      'id, user_id, name, key_prefix, plan, rate_limit, is_active, last_used_at, expires_at, created_at, updated_at'
    )
    .single();

  if (error || !data) {
    logger.error('Failed to create API key', error);
    throw new Error('Failed to create API key');
  }

  return { record: data, plainKey: prepared.plainKey };
}

export async function revokeApiKey(keyId: string, userId: string): Promise<void> {
  const client = createServiceRoleClient();
  const { error } = await client
    .from('api_keys')
    .update({ is_active: false, updated_at: new Date().toISOString() })
    .eq('id', keyId)
    .eq('user_id', userId);

  if (error) {
    logger.error('Failed to revoke API key', error);
    throw new Error('Failed to revoke API key');
  }

  // Clear the validation cache so the revoked key stops working immediately.
  // We can't selectively invalidate by key_hash here (only keyId is known),
  // but revocation is a rare user-initiated action so a full flush is fine.
  invalidateApiKeyCache();
}

interface ApiKeyUsageRecord {
  apiKeyId: string;
  endpoint: string;
  method: string;
  statusCode: number;
  responseTimeMs: number;
  ipAddress?: string;
  userAgent?: string;
}

export async function logApiKeyUsage(record: ApiKeyUsageRecord): Promise<void> {
  try {
    // Usage is aggregated in the existing persistent RATE_LIMITER DO. IP and
    // user-agent inputs remain accepted for caller compatibility but are never
    // written to DO storage or Turso.
    const result = await rateLimitStore.recordApiUsage({
      apiKeyId: record.apiKeyId,
      endpoint: record.endpoint,
      statusCode: record.statusCode,
      responseTimeMs: record.responseTimeMs,
    });
    if (result.capacityWarning) {
      logger.warn('API usage telemetry dropped after the Durable Object pending cap', {
        shardId: result.capacityWarning.shardId,
        hourStart: result.capacityWarning.hourStart,
        droppedCount: result.capacityWarning.droppedCount,
      });
    }
  } catch (error) {
    const currentHour = Math.floor(Date.now() / (60 * 60 * 1000));
    if (usageFailureWarningHour !== currentHour) {
      usageFailureWarningHour = currentHour;
      usageFailureWarnedShards.clear();
    }
    const shardId =
      error instanceof Error &&
      'shardId' in error &&
      typeof (error as Error & { shardId?: unknown }).shardId === 'string'
        ? (error as Error & { shardId: string }).shardId
        : 'unknown';
    if (usageFailureWarnedShards.has(shardId)) return;
    usageFailureWarnedShards.add(shardId);
    logger.warn('Failed to record API key usage aggregate', {
      shardId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// ---------------------------------------------------------------------------
// Plan management functions.
// Used by: cron/billing (downgradeExpiredSubscriptions, cleanupIncompleteSubscriptions),
// webhook handler (updateApiKeyPlanForUser).
// ---------------------------------------------------------------------------

/**
 * Downgrade API keys for users whose NOWPayments subscription has expired
 * (current_period_end < now AND status = 'active'). Called daily by the
 * billing cron. Returns the number of API keys downgraded.
 *
 * The RPC `downgrade_expired_subscriptions` (migration 0015) only downgrades
 * users who have NO remaining active, unexpired subscription — so a user
 * who renewed will not be downgraded even if their old subscription just
 * expired.
 *
 * Implemented as a server-side RPC to avoid serializing a potentially large
 * RETURNING result set over the network.
 */
export async function downgradeExpiredSubscriptions(): Promise<{ downgraded: number }> {
  const client = createServiceRoleClient();
  const { data, error } = await client.rpc('downgrade_expired_subscriptions');

  if (error) {
    logger.error('Failed to downgrade expired subscriptions', error);
    throw new Error('Failed to downgrade expired subscriptions');
  }

  // Clear the validation cache so downgraded keys lose paid rate limit immediately.
  invalidateApiKeyCache();

  return { downgraded: typeof data === 'number' ? data : 0 };
}

/**
 * Cancel only abandoned pre-invoice rows. NOWPayments invoices remain payable
 * indefinitely, so an invoice-backed order must never be canceled by age.
 */
export async function cleanupIncompleteSubscriptions(): Promise<{ cleanedUp: number }> {
  const client = createServiceRoleClient();
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await client
    .from('subscriptions')
    .update({ status: 'canceled', updated_at: new Date().toISOString() })
    .eq('status', 'incomplete')
    .is('nowpayments_invoice_id', null)
    .lt('created_at', cutoff)
    .select('id');

  if (error) {
    logger.error('Failed to cleanup incomplete subscriptions', error);
    throw new Error('Failed to cleanup incomplete subscriptions');
  }

  return { cleanedUp: data?.length ?? 0 };
}

/**
 * Update all of a user's API keys to a new plan (and matching rate_limit).
 * Called by the NOWPayments webhook handler when a payment is confirmed.
 * Returns the number of keys updated. Idempotent — repeating with the same
 * plan is a no-op.
 */
export async function updateApiKeyPlanForUser(
  userId: string,
  plan: Plan
): Promise<{ updated: number }> {
  const client = createServiceRoleClient();
  const planConfig = PLANS[plan];
  const rateLimit = planConfig.rateLimit;

  const updatePayload: Record<string, unknown> = {
    plan,
    rate_limit: rateLimit,
  };

  const { data, error } = await client
    .from('api_keys')
    .update(updatePayload)
    .eq('user_id', userId)
    .eq('is_active', true)
    .select('id');

  if (error) {
    logger.error('Failed to update API key plan for user', new Error(error.message), {
      userId,
      plan,
    });
    throw new Error('Failed to update API key plan');
  }

  // Clear the validation cache so the new plan/rate_limit takes effect
  // immediately on the next request.
  invalidateApiKeyCache();

  return { updated: data?.length ?? 0 };
}

/**
 * Set (or clear, when amount is null) the optional per-key monthly credit
 * budget. Enforced inside the credit precheck/consume RPCs against the
 * credit_ledger for the current month. Scoped to the key's owning user.
 */
export async function setApiKeyBudget(
  keyId: string,
  userId: string,
  amount: number | null
): Promise<void> {
  const client = createServiceRoleClient();
  const { error } = await client
    .from('api_keys')
    .update({ budget_monthly: amount })
    .eq('id', keyId)
    .eq('user_id', userId);

  if (error) {
    logger.error('Failed to set API key budget', new Error(error.message), { keyId, userId });
    throw new Error('Failed to set API key budget');
  }
}
