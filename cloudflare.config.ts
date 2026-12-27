import {
  bindings,
  defineConfig,
  defineWorker,
  exports as workerExports,
  triggers,
} from 'cf/config';
import { createWorkersCacheConfig } from '@vinext/cloudflare/cache/config';

const cache = await createWorkersCacheConfig();

const INSIGHT_TIMESERIES_DATABASE_ID = '393f8622-5292-4709-98f8-300e19502fb2';
const insightTimeseriesDatabaseId = process.env.CLOUDFLARE_D1_INSIGHT_TIMESERIES_ID;
if (insightTimeseriesDatabaseId && insightTimeseriesDatabaseId !== INSIGHT_TIMESERIES_DATABASE_ID) {
  throw new Error(
    'CLOUDFLARE_D1_INSIGHT_TIMESERIES_ID must match the pinned Insight production database'
  );
}

// Never let Wrangler auto-provision a database from a name-only binding.
// The binding appears only when an operator supplies a verified database ID.
const insightTimeseriesBinding = insightTimeseriesDatabaseId
  ? {
      INSIGHT_TIMESERIES: bindings.d1({
        id: INSIGHT_TIMESERIES_DATABASE_ID,
        name: 'insight-timeseries',
      }),
    }
  : {};

export default defineConfig({
  worker: defineWorker({
    ...cache,
    name: 'insight-web',
    triggers: [
      triggers.fetch({ pattern: 'oracleinsight.xyz/*', zone: 'oracleinsight.xyz' }),
      triggers.fetch({ pattern: 'www.oracleinsight.xyz/*', zone: 'oracleinsight.xyz' }),
    ],
    workersDev: false,
    entrypoint: 'src/worker.ts',
    compatibilityDate: '2026-11-20',
    // Guarded Telegram lending/perp scenarios run two parallel pre-trade
    // safety checks, each fanning out across oracle providers and RPC
    // fallbacks. The default 50-subrequest Worker budget is exhausted before
    // consensus can complete (2026-12-28 incident), so raise the per-request
    // ceiling while leaving provider fanout and cache policy unchanged.
    limits: {
      subrequests: 1000,
    },
    observability: {
      enabled: true,
      headSamplingRate: 0.1,
      redactQueryString: true,
      logs: { enabled: true, headSamplingRate: 0.1, persist: true },
      traces: { enabled: true, headSamplingRate: 0.1, persist: true },
    },
    exports: {
      RateLimitDurableObject: workerExports.durableObject({ storage: 'sqlite' }),
    },
    assets: {
      htmlHandling: 'none',
      notFoundHandling: 'none',
      runWorkerFirst: ['/*', '!/_next/static/*', '!/*/_next/static/*'],
    },
    env: {
      ...cache.env,
      RATE_LIMITER: bindings.durableObject({
        worker: 'insight-web',
        exportName: 'RateLimitDurableObject',
      }),
      INSIGHT_RUNTIME: bindings.text('cloudflare'),
      FEED_READ_METRICS_LOGGING: bindings.text(
        process.env.FEED_READ_METRICS_LOGGING === 'false' ? 'false' : 'true'
      ),
      PROTOCOL_RISK_WRITE_MODE: bindings.text('d1'),
      PROTOCOL_RISK_STORAGE: bindings.text('d1'),
      NEON_SETTLEMENT_READ_ENABLED: bindings.text(
        process.env.NEON_SETTLEMENT_READ_ENABLED === 'true' ? 'true' : 'false'
      ),
      SUPABASE_ARCHIVE_URL: bindings.text(
        process.env.SUPABASE_ARCHIVE_URL ?? 'https://oikujlppvmbpaucxgelv.supabase.co'
      ),
      INSIGHT_RELEASE_SHA: bindings.text(process.env.GITHUB_SHA ?? 'local'),
      ...insightTimeseriesBinding,
      ASSETS: bindings.assets(),
    },
  }),
});
