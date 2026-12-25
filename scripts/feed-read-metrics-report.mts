import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  FEED_METRIC_SOURCE_TYPES,
  FEED_READ_OUTCOMES,
  FeedReadMetrics,
  type FeedReadMetricsSnapshot,
} from '../src/lib/oracles/feedReadMetrics.ts';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function number(value: unknown, integer = true): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    (integer && !Number.isSafeInteger(value))
  )
    throw new Error('Invalid metric value');
  return value;
}

/** Merge interval events, not cumulative counters. Duplicate exports must be removed by the caller. */
export class FeedReadReport {
  private totals = new FeedReadMetrics().snapshot();
  private events = 0;
  private first: string | null = null;
  private last: string | null = null;

  add(event: unknown): boolean {
    if (!record(event) || event.event !== 'feed_read_interval') return false;
    if (
      typeof event.at !== 'string' ||
      !Number.isFinite(Date.parse(event.at)) ||
      !record(event.metrics)
    ) {
      throw new Error('Invalid feed interval event');
    }
    const at = new Date(event.at).toISOString();
    const parsed = new FeedReadMetrics().snapshot();
    for (const source of FEED_METRIC_SOURCE_TYPES) {
      const bucket = event.metrics[source];
      if (!record(bucket) || !record(bucket.reads)) throw new Error('Invalid feed metric bucket');
      for (const outcome of FEED_READ_OUTCOMES)
        parsed[source].reads[outcome] = number(bucket.reads[outcome]);
      parsed[source].adapterLoads = number(bucket.adapterLoads);
      parsed[source].adapterErrors = number(bucket.adapterErrors);
      parsed[source].durationSamples = number(bucket.durationSamples);
      parsed[source].totalDurationMs = number(bucket.totalDurationMs, false);
      parsed[source].maxDurationMs = number(bucket.maxDurationMs, false);
      if (
        parsed[source].adapterErrors > parsed[source].adapterLoads ||
        parsed[source].durationSamples > parsed[source].adapterLoads
      )
        throw new Error('Invalid feed metric counts');
    }
    for (const source of FEED_METRIC_SOURCE_TYPES) {
      const dest = this.totals[source],
        value = parsed[source];
      for (const outcome of FEED_READ_OUTCOMES) dest.reads[outcome] += value.reads[outcome];
      dest.adapterLoads += value.adapterLoads;
      dest.adapterErrors += value.adapterErrors;
      dest.durationSamples += value.durationSamples;
      dest.totalDurationMs += value.totalDurationMs;
      dest.maxDurationMs = Math.max(dest.maxDurationMs, value.maxDurationMs);
    }
    this.events++;
    if (this.first === null || at < this.first) this.first = at;
    if (this.last === null || at > this.last) this.last = at;
    return true;
  }

  result() {
    const sources = Object.fromEntries(
      FEED_METRIC_SOURCE_TYPES.map((source) => {
        const bucket = this.totals[source];
        const reads = Object.values(bucket.reads).reduce((a, b) => a + b, 0);
        return [
          source,
          {
            ...bucket,
            readsTotal: reads,
            adapterLoadsPerRead: reads ? bucket.adapterLoads / reads : null,
            averageAdapterDurationMs: bucket.durationSamples
              ? bucket.totalDurationMs / bucket.durationSamples
              : null,
          },
        ];
      })
    ) as Record<keyof FeedReadMetricsSnapshot, unknown>;
    return {
      observedEvents: this.events,
      firstEventUtc: this.first,
      lastEventUtc: this.last,
      sources,
      coverage:
        'Observed interval logs only. Sampling and isolate lifetime can omit reads. Adapter loads are not RPC billing counts.',
    };
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || args[0] === '--help') {
    console.log('Usage: node --import tsx scripts/feed-read-metrics-report.mts [events.jsonl]');
    if (args[0] !== '--help') process.exitCode = 1;
    return;
  }
  const input = args[0] ? createReadStream(args[0]) : process.stdin;
  const lines = createInterface({ input, crlfDelay: Infinity });
  const report = new FeedReadReport();
  let count = 0;
  for await (const line of lines) {
    if (++count > 100_000 || line.length > 1_048_576) throw new Error('Input limit exceeded');
    if (!line.trim()) continue;
    // Accept the structured event itself, or a JSON string containing it.
    let event: unknown = JSON.parse(line);
    if (typeof event === 'string') event = JSON.parse(event);
    report.add(event);
  }
  console.log(JSON.stringify(report.result(), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error('Feed metric report failed. Supply bounded JSONL interval events.');
    process.exitCode = 1;
  });
}
