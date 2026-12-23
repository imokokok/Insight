import { type NextRequest } from 'next/server';

import { z } from 'zod';

import {
  createApiHandler,
  createOptionsHandler,
  ApiResponseBuilder,
  V1_STANDARD_MIDDLEWARES,
} from '@/lib/api/handler';
import { createCachedJsonResponse } from '@/lib/api/utils';
import { SafeProviderSchema, SafeSymbolSchema } from '@/lib/security/validation';
import { FeedRegistryUnavailableError, getRegistryFeedFreshness } from '@/lib/oracles/services/feedListingService';

const FreshnessQuerySchema = z.object({
  provider: SafeProviderSchema.optional(),
  symbol: SafeSymbolSchema.optional(),
  category: z.enum(['crypto', 'stablecoin', 'forex', 'commodity', 'wrapped', 'lst']).optional(),
});

export const OPTIONS = createOptionsHandler();

export const GET = createApiHandler(
  async (_request: NextRequest, context) => {
    const { provider, symbol, category } = context.validated!.query!;

    let freshnessEntries;
    try {
      freshnessEntries = await getRegistryFeedFreshness({ provider, symbol, category });
    } catch (error) {
      if (error instanceof FeedRegistryUnavailableError) {
        return ApiResponseBuilder.serverError(
          'Feed registry unavailable',
          context.requestId
        );
      }
      throw error;
    }

    const now = Date.now();

    // Summary stats
    const byStatus = {
      fresh: freshnessEntries.filter((e) => e.status === 'fresh').length,
      stale: freshnessEntries.filter((e) => e.status === 'stale').length,
      outdated: freshnessEntries.filter((e) => e.status === 'outdated').length,
      never: freshnessEntries.filter((e) => e.status === 'never').length,
    };

    const payload = {
      timestamp: now,
      summary: {
        totalFeeds: freshnessEntries.length,
        byStatus,
      },
      feeds: freshnessEntries,
    };

    return createCachedJsonResponse(
      ApiResponseBuilder.success(payload, { requestId: context.requestId }),
      { preset: 'realtime' }
    );
  },
  {
    // C2 deep-analysis endpoint (credit-metered)
    middlewares: V1_STANDARD_MIDDLEWARES,
    validation: { query: FreshnessQuerySchema },
  }
);
