import { createLogger, normalizeError } from '@/lib/utils/logger';

const logger = createLogger('rate-limit-store');

export interface RateLimitResult {
  count: number;
  resetTime: number;
}

export interface ApiKeyUsageInput {
  apiKeyId: string;
  endpoint: string;
  statusCode: number;
  responseTimeMs: number;
}

export interface ApiKeyUsageRecordResult {
  recorded: boolean;
  capacityWarning?: {
    shardId: string;
    hourStart: string;
    droppedCount: number;
  };
}

interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<RateLimitResult>;
  recordApiUsage(record: ApiKeyUsageInput): Promise<ApiKeyUsageRecordResult>;
  clear?(): void;
}

export interface RateLimitDurableObjectStub {
  increment(keyHash: string, windowMs: number): Promise<RateLimitResult>;
  recordUsage?(
    apiKeyHash: string,
    endpoint: string,
    statusCode: number,
    responseTimeMs: number
  ): Promise<ApiKeyUsageRecordResult>;
}

export interface RateLimitDurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): RateLimitDurableObjectStub;
}

interface MemoryRateLimitEntry {
  count: number;
  resetTime: number;
  lastAccessTime: number;
}

class MemoryRateLimitStore implements RateLimitStore {
  private store = new Map<string, MemoryRateLimitEntry>();
  private readonly MAX_STORE_SIZE = 10_000;
  private readonly CLEANUP_INTERVAL = 60_000;
  private lastCleanupAt = 0;

  private lazyCleanup(): void {
    const now = Date.now();
    if (now - this.lastCleanupAt < this.CLEANUP_INTERVAL) return;
    this.lastCleanupAt = now;

    for (const [key, entry] of this.store.entries()) {
      if (entry.resetTime < now) this.store.delete(key);
    }
  }

  private cleanupOldestEntries(count: number): void {
    const entries = Array.from(this.store.entries());
    entries.sort((a, b) => a[1].lastAccessTime - b[1].lastAccessTime);
    for (let index = 0; index < Math.min(count, entries.length); index++) {
      this.store.delete(entries[index][0]);
    }
  }

  async increment(key: string, windowMs: number): Promise<RateLimitResult> {
    const now = Date.now();
    const resetTime = now + windowMs;
    this.lazyCleanup();

    if (this.store.size >= this.MAX_STORE_SIZE) {
      this.cleanupOldestEntries(Math.floor(this.MAX_STORE_SIZE * 0.1));
      logger.warn('Development rate-limit memory store reached max size');
    }

    const entry = this.store.get(key);
    if (!entry || entry.resetTime < now) {
      this.store.set(key, { count: 1, resetTime, lastAccessTime: now });
      return { count: 1, resetTime };
    }

    entry.count++;
    entry.lastAccessTime = now;
    return { count: entry.count, resetTime: entry.resetTime };
  }

  async recordApiUsage(_record: ApiKeyUsageInput): Promise<ApiKeyUsageRecordResult> {
    // Local development without a Worker binding deliberately treats usage
    // aggregates as best-effort telemetry; production never uses this store.
    return { recorded: false };
  }

  clear(): void {
    this.store.clear();
  }
}

function unavailableError(cause: unknown): Error {
  logger.error(
    'Durable Object rate-limit store unavailable; rejecting request',
    normalizeError(cause),
    {
      binding: 'RATE_LIMITER',
    }
  );
  const error = new Error('RATE_LIMIT_STORE_UNAVAILABLE', { cause });
  (error as Error & { code?: string }).code = 'RATE_LIMIT_STORE_UNAVAILABLE';
  return error;
}

async function readDurableObjectNamespace(): Promise<RateLimitDurableObjectNamespace | null> {
  try {
    const workerModule = (await import('cloudflare:workers')) as { env?: unknown };
    const env = workerModule.env;
    if (!env || typeof env !== 'object') return null;
    const binding = (env as Record<string, unknown>).RATE_LIMITER;
    if (!binding || typeof binding !== 'object') return null;

    const namespace = binding as Partial<RateLimitDurableObjectNamespace>;
    if (typeof namespace.idFromName !== 'function' || typeof namespace.get !== 'function') {
      throw new Error('Invalid Worker Durable Object binding RATE_LIMITER');
    }
    return namespace as RateLimitDurableObjectNamespace;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith('Invalid Worker Durable Object binding')
    ) {
      throw error;
    }
    return null;
  }
}

async function hashRateLimitKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function hashApiKeyUsageId(apiKeyId: string): Promise<string> {
  if (typeof apiKeyId !== 'string' || apiKeyId.length < 1 || apiKeyId.length > 200) {
    return Promise.reject(new Error('Invalid API key id for usage aggregation'));
  }
  return hashRateLimitKey(`api-usage:${apiKeyId}`);
}

export function createRateLimitStore(
  resolveNamespace: () => Promise<RateLimitDurableObjectNamespace | null> = readDurableObjectNamespace
): RateLimitStore {
  const developmentStore = new MemoryRateLimitStore();

  return {
    async increment(key, windowMs) {
      try {
        const namespace = await resolveNamespace();
        if (!namespace) {
          const allowE2eMemoryStore =
            process.env.CI === 'true' &&
            process.env.INSIGHT_E2E_RATE_LIMIT_STORE === 'memory' &&
            process.env.INSIGHT_RUNTIME !== 'cloudflare';
          if (process.env.NODE_ENV !== 'production' || allowE2eMemoryStore) {
            return developmentStore.increment(key, windowMs);
          }
          throw new Error('Worker Durable Object binding RATE_LIMITER is missing');
        }

        const keyHash = await hashRateLimitKey(key);
        const shard = keyHash.slice(0, 2);
        const durableObject = namespace.get(namespace.idFromName(`rate-limit-${shard}`));
        return await durableObject.increment(keyHash, windowMs);
      } catch (error) {
        throw unavailableError(error);
      }
    },
    async recordApiUsage(record): Promise<ApiKeyUsageRecordResult> {
      let shardId = 'unknown';
      try {
        const namespace = await resolveNamespace();
        if (!namespace) {
          if (process.env.NODE_ENV !== 'production') return { recorded: false };
          throw new Error('Worker Durable Object binding RATE_LIMITER is missing');
        }
        const apiKeyHash = await hashApiKeyUsageId(record.apiKeyId);
        shardId = apiKeyHash.slice(0, 2);
        const durableObject = namespace.get(namespace.idFromName(`rate-limit-${shardId}`));
        if (typeof durableObject.recordUsage !== 'function') {
          throw new Error('Worker Durable Object RATE_LIMITER does not support API usage');
        }
        // One additional RPC per API-key request; no application retry is
        // attempted because an acknowledgement can be lost after persistence.
        return await durableObject.recordUsage(
          apiKeyHash,
          record.endpoint,
          record.statusCode,
          record.responseTimeMs
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const usageError = new Error(`API_USAGE_STORE_UNAVAILABLE: ${message}`, { cause: error });
        Object.assign(usageError, { shardId });
        throw usageError;
      }
    },
    clear() {
      developmentStore.clear();
    },
  };
}

export const rateLimitStore = createRateLimitStore();
