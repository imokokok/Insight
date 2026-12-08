import { rateLimitStore } from '@/lib/api/middleware/rateLimitStore';
import { createLogger } from '@/lib/utils/logger';

const logger = createLogger('api-key');
let usageFailureWarningHour = -1;
const usageFailureWarnedShards = new Set<string>();

export interface ApiKeyUsageRecord {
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
