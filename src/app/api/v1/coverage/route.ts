import { NextResponse, type NextRequest } from 'next/server';

import { z } from 'zod';

import { createApiHandler, createOptionsHandler, ApiResponseBuilder } from '@/lib/api/handler';
import { getCoverageDiagnostic } from '@/lib/api/services/coverageDiagnostics';
import { getCrossChainPriceEvidenceCandidate } from '@/lib/api/services/crossChainPriceEvidenceCandidate';
import { createCachedJsonResponse } from '@/lib/api/utils';
import { getAllActiveFeedsByProviderWithStatus } from '@/lib/oracles/utils/dynamicFeedResolver';
import { SafeSymbolSchema } from '@/lib/security/validation';

const CoverageQuerySchema = z
  .object({
    asset: SafeSymbolSchema.optional(),
    chainId: z.coerce.number().int().positive().optional(),
    // The shared HTTP query middleware converts "true"/"false" to booleans.
    probe: z.boolean().default(false),
    includeCrossChainCandidate: z.boolean().default(false),
    maxSourceAgeSeconds: z.coerce.number().int().positive().max(604800).optional(),
  })
  .refine((v) => Boolean(v.asset) === Boolean(v.chainId), {
    message: 'asset and chainId must be supplied together',
  })
  .refine((v) => !v.probe || Boolean(v.asset), {
    message: 'A live probe requires asset and chainId',
  })
  .refine((v) => !v.includeCrossChainCandidate || (v.probe && Boolean(v.asset)), {
    message: 'Cross-chain candidate evidence requires an explicit live probe, asset, and chainId',
  });

export const OPTIONS = createOptionsHandler();

/** Presence of a credential header opts the caller into live probes and
 *  cross-chain evidence collection. Registry-only coverage stays public. */
function hasApiCredential(request: NextRequest): boolean {
  return Boolean(request.headers.get('x-api-key') ?? request.headers.get('authorization'));
}

function coverageCachePolicy(freshnessDeadlineMs: number | null | undefined) {
  if (freshnessDeadlineMs === null || freshnessDeadlineMs === undefined) {
    return { preset: 'semiStatic' } as const;
  }
  if (!Number.isSafeInteger(freshnessDeadlineMs) || freshnessDeadlineMs < 0) {
    return { preset: 'noStore' } as const;
  }

  // Keep HTTP caches inside the D1 publication and source-cutoff freshness
  // window. A small margin accounts for response construction and transit.
  const remainingSeconds = Math.floor((freshnessDeadlineMs - Date.now() - 1_000) / 1_000);
  if (remainingSeconds < 1) return { preset: 'noStore' } as const;
  const sharedMaxAge = Math.min(300, remainingSeconds);
  const browserMaxAge = Math.min(120, sharedMaxAge);
  return {
    header: `public, s-maxage=${sharedMaxAge}, max-age=${browserMaxAge}, stale-while-revalidate=0`,
  };
}

export const GET = createApiHandler(
  async (request: NextRequest, context) => {
    const query = context.validated!.query as z.infer<typeof CoverageQuerySchema>;

    if (!hasApiCredential(request) && (query.probe || query.includeCrossChainCandidate)) {
      return NextResponse.json(
        ApiResponseBuilder.error(
          'UNAUTHORIZED',
          'Authentication required for live probes and cross-chain evidence',
          {
            details: {
              upgradeHint:
                'Provide an API key (x-api-key header) for probe=true and includeCrossChainCandidate=true queries. Registry coverage is public.',
            },
          }
        ),
        { status: 401 }
      );
    }

    const registry = await getAllActiveFeedsByProviderWithStatus();
    if (registry.errored) {
      return NextResponse.json(
        ApiResponseBuilder.error(
          'REGISTRY_UNAVAILABLE',
          'Coverage registry is unavailable; support is unknown, not zero.',
          { requestId: context.requestId }
        ),
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const feedsByProvider = registry.feeds;
    const [diagnostic, crossChainCandidate] =
      query.asset && query.chainId
        ? await Promise.all([
            getCoverageDiagnostic(
              { ...query, asset: query.asset, chainId: query.chainId },
              feedsByProvider
            ),
            query.includeCrossChainCandidate
              ? getCrossChainPriceEvidenceCandidate({
                  asset: query.asset,
                  subjectChainId: query.chainId,
                  maxSourceAgeSeconds: query.maxSourceAgeSeconds,
                })
              : undefined,
          ])
        : [undefined, undefined];

    // Build per-chain coverage
    const chainMap = new Map<
      number,
      {
        chainId: number;
        providers: Set<string>;
        symbols: Set<string>;
        categories: Set<string>;
        feedCount: number;
      }
    >();

    // Build per-provider coverage
    const providerMap = new Map<
      string,
      {
        provider: string;
        chains: Set<number>;
        symbols: Set<string>;
        categories: Set<string>;
        feedCount: number;
      }
    >();

    // Build per-symbol coverage
    const symbolMap = new Map<
      string,
      {
        symbol: string;
        providers: Set<string>;
        chains: Set<number>;
        categories: Set<string>;
        feedCount: number;
      }
    >();

    for (const [provider, feeds] of feedsByProvider.entries()) {
      // Provider-level aggregation
      if (!providerMap.has(provider)) {
        providerMap.set(provider, {
          provider,
          chains: new Set(),
          symbols: new Set(),
          categories: new Set(),
          feedCount: 0,
        });
      }
      const pEntry = providerMap.get(provider)!;

      for (const feed of feeds) {
        pEntry.chains.add(feed.chain_id);
        pEntry.symbols.add(feed.symbol);
        pEntry.categories.add(feed.category);
        pEntry.feedCount++;

        // Chain-level aggregation
        if (!chainMap.has(feed.chain_id)) {
          chainMap.set(feed.chain_id, {
            chainId: feed.chain_id,
            providers: new Set(),
            symbols: new Set(),
            categories: new Set(),
            feedCount: 0,
          });
        }
        const cEntry = chainMap.get(feed.chain_id)!;
        cEntry.providers.add(provider);
        cEntry.symbols.add(feed.symbol);
        cEntry.categories.add(feed.category);
        cEntry.feedCount++;

        // Symbol-level aggregation
        if (!symbolMap.has(feed.symbol)) {
          symbolMap.set(feed.symbol, {
            symbol: feed.symbol,
            providers: new Set(),
            chains: new Set(),
            categories: new Set(),
            feedCount: 0,
          });
        }
        const sEntry = symbolMap.get(feed.symbol)!;
        sEntry.providers.add(provider);
        sEntry.chains.add(feed.chain_id);
        sEntry.categories.add(feed.category);
        sEntry.feedCount++;
      }
    }

    // Serialize sets to arrays
    const byChain = Array.from(chainMap.values())
      .sort((a, b) => b.feedCount - a.feedCount)
      .map((entry) => ({
        chainId: entry.chainId,
        feedCount: entry.feedCount,
        providers: Array.from(entry.providers).sort(),
        symbols: Array.from(entry.symbols).sort(),
        categories: Array.from(entry.categories).sort(),
        providerCount: entry.providers.size,
        symbolCount: entry.symbols.size,
      }));

    const byProvider = Array.from(providerMap.values())
      .sort((a, b) => b.feedCount - a.feedCount)
      .map((entry) => ({
        provider: entry.provider,
        feedCount: entry.feedCount,
        chains: Array.from(entry.chains).sort((a, b) => a - b),
        symbols: Array.from(entry.symbols).sort(),
        categories: Array.from(entry.categories).sort(),
        chainCount: entry.chains.size,
        symbolCount: entry.symbols.size,
      }));

    const bySymbol = Array.from(symbolMap.values())
      .sort((a, b) => b.feedCount - a.feedCount)
      .map((entry) => ({
        symbol: entry.symbol,
        feedCount: entry.feedCount,
        providers: Array.from(entry.providers).sort(),
        chains: Array.from(entry.chains).sort((a, b) => a - b),
        categories: Array.from(entry.categories).sort(),
        providerCount: entry.providers.size,
        chainCount: entry.chains.size,
      }));

    // Summary
    const allFeeds = Array.from(feedsByProvider.values()).flat();
    const totalFeeds = allFeeds.length;
    const totalProviders = feedsByProvider.size;
    const totalSymbols = symbolMap.size;
    const totalChains = chainMap.size;

    // Single-point-of-failure analysis: symbols covered by only one provider
    const singleProviderSymbols = bySymbol
      .filter((s) => s.providerCount === 1)
      .map((s) => ({ symbol: s.symbol, provider: s.providers[0] }));

    const payload = {
      registryStatus: 'available',
      ...(diagnostic ? { diagnostic } : {}),
      ...(crossChainCandidate ? { crossChainCandidate } : {}),
      summary: {
        totalFeeds,
        totalProviders,
        totalSymbols,
        totalChains,
        singleProviderRiskCount: singleProviderSymbols.length,
      },
      byChain,
      byProvider,
      bySymbol,
      singleProviderRisk: singleProviderSymbols,
    };

    return createCachedJsonResponse(
      ApiResponseBuilder.success(payload, { requestId: context.requestId }),
      diagnostic ? { preset: 'noStore' } : coverageCachePolicy(registry.freshnessDeadlineMs)
    );
  },
  {
    // Registry aggregation is the public discovery surface: it is a cheap
    // read over the process cache and its HTTP cache is capped by D1 freshness.
    // Live probes and cross-chain evidence collection hit external provider
    // endpoints, so those stay behind the authenticated, credit-metered path.
    middlewares: {
      logging: true,
      auth: { required: false },
      rateLimit: { preset: 'moderate' },
      cors: true,
    },
    validation: { query: CoverageQuerySchema },
  }
);
