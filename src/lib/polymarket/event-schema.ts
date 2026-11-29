import { z } from 'zod';

const OutcomeSchema = z.object({
  name: z.string(),
  assetId: z.string().nullable(),
  probability: z.number().min(0).max(1).nullable(),
});

export const PolymarketEventSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  category: z.string().nullable(),
  active: z.boolean().nullable(),
  closed: z.boolean().nullable(),
  negativeRisk: z.boolean().nullable(),
  markets: z.array(
    z.object({
      id: z.string(),
      slug: z.string(),
      question: z.string(),
      groupItemTitle: z.string().nullable(),
      endDate: z.string().nullable(),
      active: z.boolean().nullable(),
      closed: z.boolean().nullable(),
      negativeRisk: z.boolean().nullable(),
      outcomes: z.array(OutcomeSchema),
      liquidity: z.number().min(0).nullable(),
      volume: z.number().min(0).nullable(),
      volume24hr: z.number().min(0).nullable(),
    })
  ),
});

export const PolymarketEventsPageSchema = z.object({
  events: z.array(PolymarketEventSchema),
  fetchedAt: z.string().datetime(),
  hasMore: z.boolean(),
});

export const PolymarketAssessmentPageSchema = z.object({
  schema: z.literal('insight.polymarket-market-assessment.v1'),
  verdict: z.enum(['ALLOW', 'CAUTION', 'BLOCK']),
  evaluatedAt: z.string().datetime(),
  market: z
    .object({
      id: z.string(),
      question: z.string().optional(),
      rulesDigest: z.string().optional(),
      endDate: z.string().nullable().optional(),
      resolutionSource: z.string().nullable().optional(),
    })
    .passthrough(),
  outcome: z.object({ name: z.string(), probability: z.number().min(0).max(1).nullable() }),
  quotes: z
    .object({
      bestBid: z.number().nullable(),
      bestBidSize: z.number().nullable(),
      bestAsk: z.number().nullable(),
      bestAskSize: z.number().nullable(),
      spread: z.number().nullable(),
      timestamp: z.string().datetime().nullable(),
    })
    .nullable(),
  checks: z.array(
    z.object({
      id: z.string(),
      status: z.enum(['pass', 'caution', 'block']),
      detail: z.string(),
    })
  ),
  reasons: z.array(z.string()),
  disclosure: z.string(),
});

export type PolymarketEvent = z.infer<typeof PolymarketEventSchema>;
export type PolymarketEventsPage = z.infer<typeof PolymarketEventsPageSchema>;
export type PolymarketAssessmentPage = z.infer<typeof PolymarketAssessmentPageSchema>;
