import {
  getRegistryFeedFreshness,
  listOracleFeeds,
} from '@/lib/oracles/services/feedListingService';
import { resolveHourlySnapshotsD1Database, readHourlySnapshotsFromD1 } from '@/lib/d1/hourlySnapshotsRepository';
import { get7dAgoUtc, getTodayUtc, addDay } from '@/lib/utils/date';
import { roundTo } from '@/lib/utils/format';

import {
  FeedFreshnessInputSchema,
  FeedsInputSchema,
  LatencyInputSchema,
} from './schemas';

import type { McpToolDefinition } from './types';

export const getFeedFreshnessTool: McpToolDefinition<typeof FeedFreshnessInputSchema> = {
  name: 'get_feed_freshness',
  description:
    'Scan current freshness/staleness across all registered D1 feed-registry feeds, filterable by provider, symbol, or category. Use this to find feeds needing attention right now. Freshness is computed from the D1 registry plus D1 hourly snapshots; the legacy oracle_feeds health store is retired.',
  parameters: FeedFreshnessInputSchema,
  handler: async (args) => {
    const entries = await getRegistryFeedFreshness({
      provider: args.provider,
      symbol: args.symbol,
      category: args.category,
    });

    const byStatus = {
      fresh: entries.filter((e) => e.status === 'fresh').length,
      stale: entries.filter((e) => e.status === 'stale').length,
      outdated: entries.filter((e) => e.status === 'outdated').length,
      never: entries.filter((e) => e.status === 'never').length,
    };

    const staleOrWorse = entries.filter(
      (e) => e.status === 'stale' || e.status === 'outdated' || e.status === 'never'
    );

    const lines = [
      `**Feed freshness report**`,
      `- Total registered feeds: ${entries.length}`,
      `- Fresh: ${byStatus.fresh}, Stale: ${byStatus.stale}, Outdated: ${byStatus.outdated}, Never: ${byStatus.never}`,
      '',
    ];

    if (staleOrWorse.length > 0) {
      lines.push('**Feeds needing attention:**');
      for (const e of staleOrWorse.slice(0, 20)) {
        lines.push(
          `- ${e.provider.toUpperCase()} ${e.symbol} (chain ${e.chainId}): ${e.status}`
        );
      }
      if (staleOrWorse.length > 20) {
        lines.push('', `... and ${staleOrWorse.length - 20} more.`);
      }
    } else {
      lines.push('All feeds are fresh.');
    }

    return lines.join('\n');
  },
};

export const getFeedsTool: McpToolDefinition<typeof FeedsInputSchema> = {
  name: 'get_feeds',
  description:
    'List oracle feeds from the registry with optional filters (provider, symbol, category, chain, active status). Useful for discovering available feeds and their metadata.',
  parameters: FeedsInputSchema,
  handler: async (args) => {
    const { feeds, total } = await listOracleFeeds(args);

    if (total === 0) {
      return 'No feeds match the requested filters.';
    }

    const lines = [`**Oracle feeds (${total} total, showing ${feeds.length})**`, ''];

    for (const f of feeds) {
      lines.push(
        `- ${f.provider.toUpperCase()} ${f.symbol} (chain ${f.chain_id}, ${f.category}): ${f.name} [${f.id}]${f.is_active ? '' : ' [inactive]'}`
      );
    }

    return lines.join('\n');
  },
};

export const getFeedUptimeTool: McpToolDefinition<typeof LatencyInputSchema> = {
  name: 'get_feed_uptime',
  description:
    'Analyze feed data-delivery reliability over a date range: success rate, hours with data, coverage %, and average snapshots per day per provider+symbol. Data comes from the D1 hourly snapshot store; the legacy Supabase snapshot store is retired.',
  parameters: LatencyInputSchema,
  handler: async (args) => {
    const fromOrDefault = args.from ?? get7dAgoUtc();
    const toOrDefault = args.to ?? getTodayUtc();
    const beforeExclusive = addDay(toOrDefault);

    const db = await resolveHourlySnapshotsD1Database();
    const rows = await readHourlySnapshotsFromD1(db, fromOrDefault, beforeExclusive);

    const filtered = rows.filter((row) => {
      if (args.provider && row.provider !== args.provider) return false;
      if (args.symbol && row.symbol !== args.symbol) return false;
      return true;
    });

    const groups = new Map<string, { snapshots: number; successes: number; hours: Set<string> }>();
    for (const row of filtered) {
      const key = `${row.provider}|${row.symbol}`;
      const bucket = groups.get(key) ?? { snapshots: 0, successes: 0, hours: new Set<string>() };
      bucket.snapshots += 1;
      if (row.is_success) bucket.successes += 1;
      bucket.hours.add(row.snapshot_hour);
      groups.set(key, bucket);
    }

    const fromTime = new Date(fromOrDefault).getTime();
    const toTime = new Date(beforeExclusive).getTime();
    const totalHours = Math.max(1, Math.round((toTime - fromTime) / (60 * 60 * 1000)));

    const entries = Array.from(groups.entries()).map(([key, group]) => {
      const [provider, symbol] = key.split('|');
      const coveragePct = (group.hours.size / totalHours) * 100;
      const successRate = group.snapshots > 0 ? (group.successes / group.snapshots) * 100 : 0;
      const avgPerDay = group.snapshots / Math.max(1, totalHours / 24);

      return {
        provider,
        symbol,
        totalSnapshots: group.snapshots,
        successfulSnapshots: group.successes,
        successRate: roundTo(successRate, 1),
        hoursWithData: group.hours.size,
        totalHours,
        coveragePct: roundTo(Math.min(coveragePct, 100), 1),
        avgSnapshotsPerDay: roundTo(avgPerDay, 1),
      };
    });

    if (entries.length === 0) {
      return `No uptime data available for the requested filters between ${fromOrDefault} and ${toOrDefault}.`;
    }

    // Lowest coverage first — these are the feeds most needing attention.
    entries.sort((a, b) => a.coveragePct - b.coveragePct);

    const lines = [
      `**Feed uptime report (${fromOrDefault} to ${toOrDefault})**`,
      `- Expected hours: ${totalHours}`,
      `- Entries: ${entries.length}`,
      '',
      '**Provider-symbol reliability (lowest coverage first):**',
    ];

    for (const e of entries) {
      lines.push(
        `- ${e.provider.toUpperCase()} ${e.symbol}: coverage ${e.coveragePct}%, success ${e.successRate}%, ${e.hoursWithData}/${e.totalHours} hours, ${e.avgSnapshotsPerDay}/day (${e.totalSnapshots} snapshots)`
      );
    }

    return lines.join('\n');
  },
};
