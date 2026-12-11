import {
  bindings,
  defineConfig,
  defineWorker,
  exports as workerExports,
  triggers,
} from 'cf/config';
import { createWorkersCacheConfig } from '@vinext/cloudflare/cache/config';

const cache = await createWorkersCacheConfig();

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
      NEON_SETTLEMENT_READ_ENABLED: bindings.text(
        process.env.NEON_SETTLEMENT_READ_ENABLED === 'true' ? 'true' : 'false'
      ),
      SUPABASE_ARCHIVE_URL: bindings.text(
        process.env.SUPABASE_ARCHIVE_URL ?? 'https://oikujlppvmbpaucxgelv.supabase.co'
      ),
      INSIGHT_RELEASE_SHA: bindings.text(process.env.GITHUB_SHA ?? 'local'),
      ASSETS: bindings.assets(),
    },
  }),
});
