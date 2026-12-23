import type { ConsensusMethod } from '@/lib/analytics/consensusPrice';
import { apiErrorMessage, parseApiEnvelope } from '@/lib/api/client/responseValidation';
import { handleGetPrice } from '@/lib/api/oracleHandlers';
import { getConsensusPrice } from '@/lib/api/services/consensusPriceService';
import {
  aggregateDeviationProviders,
  loadDeviationHistory,
} from '@/lib/api/services/deviationService';
import { validatePriceData } from '@/lib/api/validation/oracleDataValidation';
import { getDaysAgoUtc, getTodayUtc } from '@/lib/utils/date';
import { type Blockchain, type OracleProvider } from '@/types/oracle';

import { formatAsText, formatPercent, formatPrice, formatTimestamp } from './formatters';
import {
  ConsensusPriceInputSchema,
  DateQueryInputSchema,
  DeviationInputSchema,
  OraclePriceInputSchema,
} from './schemas';

import type { McpToolDefinition } from './types';

export const getOraclePriceTool: McpToolDefinition<typeof OraclePriceInputSchema> = {
  name: 'get_oracle_price',
  description: 'Fetch the latest price from a specific oracle provider for an asset.',
  parameters: OraclePriceInputSchema,
  handler: async (args) => {
    const response = await handleGetPrice(
      {
        provider: args.provider as OracleProvider,
        symbol: args.symbol,
        chain: args.chain as Blockchain | undefined,
        forceRefresh: args.forceRefresh,
      },
      `mcp_${Date.now()}`
    );

    const data = parseApiEnvelope(await response.json(), 'Oracle price response');

    if (!data.success) {
      throw new Error(apiErrorMessage(data, 'Failed to fetch oracle price'));
    }

    const price = validatePriceData(data.data);
    return [
      `**${price.provider.toUpperCase()} price for ${price.symbol}**`,
      `- Price: $${formatPrice(price.price)}`,
      price.chain ? `- Chain: ${price.chain}` : '',
      `- Timestamp: ${formatTimestamp(price.timestamp)}`,
      price.confidence !== undefined && price.confidence !== null
        ? `- Confidence: ${(price.confidence * 100).toFixed(2)}%`
        : '',
      price.dataAge !== undefined && price.dataAge !== null ? `- Data age: ${price.dataAge}s` : '',
      price.source ? `- Source: ${price.source}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  },
};

export const getConsensusPriceTool: McpToolDefinition<typeof ConsensusPriceInputSchema> = {
  name: 'get_consensus_price',
  description:
    'Get the aggregated consensus price for an asset across multiple oracle providers. Useful when you need a robust, manipulation-resistant reference price.',
  parameters: ConsensusPriceInputSchema,
  handler: async (args) => {
    const result = await getConsensusPrice(
      args.symbol,
      args.chain,
      args.method as ConsensusMethod | undefined
    );

    const lines = [
      `**Consensus price for ${result.symbol}**`,
      `- Consensus price: $${formatPrice(result.consensusPrice)}`,
      result.chain ? `- Chain: ${result.chain}` : '',
      `- Method: ${result.method}`,
      `- Confidence: ${(result.confidence * 100).toFixed(2)}% (${result.confidenceLevel})`,
      `- Agreement: ${(result.agreement * 100).toFixed(2)}%`,
      `- Participants: ${result.participantCount} (${result.excludedCount} excluded)`,
      `- Price range: $${formatPrice(result.priceRange.min)} - $${formatPrice(result.priceRange.max)}`,
      result.recommendedProvider
        ? `- Recommended provider: ${result.recommendedProvider.toUpperCase()}`
        : '',
      '',
      '**Provider prices:**',
    ];

    for (const provider of result.providers) {
      const status =
        provider.status === 'success'
          ? `$${formatPrice(provider.price)} ${provider.isOutlier ? '(OUTLIER)' : ''}`
          : `(${provider.status}${provider.errorMessage ? `: ${provider.errorMessage}` : ''})`;
      lines.push(
        `- ${provider.provider.toUpperCase()}: ${status}${provider.deviationPct !== null ? ` deviation ${formatPercent(provider.deviationPct)}` : ''}`
      );
    }

    return lines.filter(Boolean).join('\n');
  },
};

export const compareOracleDeviationTool: McpToolDefinition<typeof DeviationInputSchema> = {
  name: 'compare_oracle_deviation',
  description:
    'Compare historical price deviations across oracle providers for an asset. Helps identify which providers consistently diverge from consensus.',
  parameters: DeviationInputSchema,
  handler: async (args) => {
    const resolvedFrom = args.from ?? getDaysAgoUtc(7);
    const resolvedTo = args.to ?? getTodayUtc();

    const rows = await loadDeviationHistory(args.symbol, resolvedFrom, resolvedTo);

    if (rows.length === 0) {
      return `No deviation data available for ${args.symbol} between ${resolvedFrom} and ${resolvedTo}.`;
    }

    const providers = aggregateDeviationProviders(rows);

    providers.sort((a, b) => a.avgDeviationPct - b.avgDeviationPct);

    const lines = [
      `**Oracle deviation comparison for ${args.symbol}**`,
      `- Period: ${resolvedFrom} to ${resolvedTo}`,
      `- Interval: ${args.interval}`,
      `- Total snapshots: ${rows.length}`,
      '',
      '**Provider ranking (by average deviation):**',
    ];

    for (const p of providers) {
      lines.push(
        `- ${p.provider.toUpperCase()}: avg dev ${formatPercent(p.avgDeviationPct)}, max dev ${formatPercent(p.maxDeviationPct)}, success ${p.successRate.toFixed(1)}%, latency ${p.avgLatencyMs}ms (${p.snapshots} snapshots)`
      );
    }

    return lines.join('\n');
  },
};

export const getOracleHealthTool: McpToolDefinition<typeof DateQueryInputSchema> = {
  name: 'get_oracle_health',
  description:
    'Get the ecosystem-wide oracle health report for a specific date (uptime, staleness, and success rates across all providers). Use this for a dated snapshot of overall health. Use scope=feed with metric=uptime for per-feed delivery reliability, or scan current freshness across registered feeds with the freshness surface.',
  parameters: DateQueryInputSchema,
  handler: async (args) => {
    const { getOracleHealthReport } = await import('@/lib/oracles/services/oracleHealthService');
    const date = args.date ?? getTodayUtc();
    const report = await getOracleHealthReport(date);

    if (!report) {
      return `No oracle health data available for ${date}.`;
    }

    return formatAsText(report);
  },
};
