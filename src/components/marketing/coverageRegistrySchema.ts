import { z } from 'zod';

const CountSchema = z.number().int().nonnegative();

const CoverageDiagnosticSchema = z
  .object({
    schema: z.literal('insight.coverage-diagnostic.v2'),
    asset: z.string(),
    evidenceChainId: z.number().int().positive(),
    evidenceChain: z.string(),
    settlementChainEvaluated: z.literal(false),
    sampledAt: z.string().datetime(),
    mode: z.literal('registry'),
    signed: z.literal(false),
    status: z.literal('NOT_PROBED'),
    freshnessStatus: z.literal('NOT_EVALUATED'),
    registeredCount: CountSchema,
    providers: z.array(
      z
        .object({
          provider: z.string(),
          registered: z.boolean(),
          registrationScope: z.enum(['exact_chain', 'adapter_or_chain_agnostic']),
          responding: z.null(),
          fresh: z.null(),
          included: z.null(),
          dataAgeSeconds: z.null(),
          sourceTimestamp: z.null(),
          status: z.string(),
          reason: z.string().nullable(),
        })
        .passthrough()
    ),
  })
  .passthrough();

export const CoverageRegistryEnvelopeSchema = z
  .object({
    success: z.literal(true),
    data: z
      .object({
        registryStatus: z.literal('available'),
        summary: z.object({
          totalFeeds: CountSchema,
          totalProviders: CountSchema,
          totalSymbols: CountSchema,
          totalChains: CountSchema,
          singleProviderRiskCount: CountSchema,
        }),
        byChain: z.array(
          z
            .object({
              chainId: z.number().int(),
              feedCount: CountSchema,
              providers: z.array(z.string()),
              symbols: z.array(z.string()),
              categories: z.array(z.string()),
              providerCount: CountSchema,
              symbolCount: CountSchema,
            })
            .passthrough()
        ),
        bySymbol: z.array(
          z
            .object({
              symbol: z.string(),
              feedCount: CountSchema,
              providers: z.array(z.string()),
              chains: z.array(z.number().int()),
              categories: z.array(z.string()),
              providerCount: CountSchema,
              chainCount: CountSchema,
            })
            .passthrough()
        ),
        diagnostic: CoverageDiagnosticSchema.optional(),
      })
      .passthrough(),
  })
  .passthrough();

export const CoverageDiagnosticEnvelopeSchema = z
  .object({
    success: z.literal(true),
    data: z
      .object({
        registryStatus: z.literal('available'),
        diagnostic: CoverageDiagnosticSchema,
      })
      .passthrough(),
  })
  .passthrough();

export type CoverageRegistryEnvelope = z.infer<typeof CoverageRegistryEnvelopeSchema>;
export type CoverageDiagnostic = z.infer<typeof CoverageDiagnosticSchema>;
