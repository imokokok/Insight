#!/usr/bin/env node
/**
 * Assert that the active production deployment of a Cloudflare Worker actually
 * carries required D1 and Durable Object bindings.
 *
 * Background: a Worker version can deploy and serve traffic while missing a D1
 * binding (for example when uploaded with partial config), which surfaces later
 * as REPUTATION_D1_BINDING_UNAVAILABLE. Domain commit checks and HTTP /health do
 * not inspect bindings; this script checks the active versions via the
 * Cloudflare API and exits non-zero on any mismatch.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \
 *   node scripts/assert-worker-bindings.mjs \
 *     --script insight-web \
 *     --require-d1 INSIGHT_TIMESERIES=<database-uuid> \
 *     --require-do RATE_LIMITER
 */
import { pathToFileURL } from 'node:url';

const DEFAULT_API_BASE_URL = 'https://api.cloudflare.com/client/v4';
const DEFAULT_TIMEOUT_MS = 15_000;

function bounded(value, max = 120) {
  return String(value)
    .replace(/[\r\n]/g, ' ')
    .slice(0, max);
}

/**
 * Pure binding check against a Cloudflare version's `resources.bindings` array.
 * D1 bindings carry the database UUID in `id` (`database_id` also accepted).
 */
export function evaluateRequiredBindings(bindings, requirements = {}) {
  const missing = [];
  if (!Array.isArray(bindings)) {
    return { ok: false, missing: ['version resources.bindings array is absent'] };
  }
  for (const req of requirements.d1 ?? []) {
    const entry = bindings.find((b) => b && b.name === req.name && b.type === 'd1');
    if (!entry) {
      missing.push(`missing D1 binding ${req.name}`);
      continue;
    }
    const databaseId = entry.id ?? entry.database_id;
    if (databaseId !== req.databaseId) {
      missing.push(`D1 binding ${req.name} has unexpected database id`);
    }
  }
  for (const name of requirements.durableObjects ?? []) {
    const entry = bindings.find(
      (b) => b && b.name === name && b.type === 'durable_object_namespace'
    );
    if (!entry) missing.push(`missing Durable Object binding ${name}`);
  }
  return { ok: missing.length === 0, missing };
}

function parseApiErrors(payload) {
  const errors = Array.isArray(payload?.errors) ? payload.errors : [];
  const codes = errors
    .slice(0, 5)
    .map((e) => bounded(e?.code ?? 'unknown', 20))
    .join(',');
  return codes ? ` (api codes: ${codes})` : '';
}

async function fetchApiJson(path, { fetchImpl, apiToken, timeoutMs }) {
  let response;
  try {
    response = await fetchImpl(path, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    });
  } catch {
    throw new Error('Cloudflare API request failed or timed out');
  }
  if (!response || !response.ok) {
    const status = response && typeof response.status === 'number' ? response.status : 0;
    throw new Error(`Cloudflare API HTTP ${status}`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error('Cloudflare API returned non-JSON body');
  }
  if (!payload || payload.success !== true) {
    throw new Error(`Cloudflare API reported failure${parseApiErrors(payload)}`);
  }
  return payload;
}

/**
 * Inspect active (traffic-receiving) versions of the newest deployment and
 * evaluate every active version against required bindings.
 * Never returns or logs the API token.
 */
export async function assertWorkerBindings(options) {
  const {
    script,
    requirements,
    fetchImpl = fetch,
    apiToken,
    accountId,
    apiBaseUrl = DEFAULT_API_BASE_URL,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;
  if (!apiToken || !accountId) {
    throw new Error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required');
  }
  if (!script || !(requirements?.d1?.length || requirements?.durableObjects?.length)) {
    throw new Error('script and at least one required binding are required');
  }

  const scriptBase = `${apiBaseUrl}/accounts/${accountId}/workers/scripts/${script}`;
  const deploymentsPayload = await fetchApiJson(`${scriptBase}/deployments`, {
    fetchImpl,
    apiToken,
    timeoutMs,
  });
  const deployments = deploymentsPayload.result?.deployments;
  if (!Array.isArray(deployments) || deployments.length === 0) {
    return {
      ok: false,
      script,
      deploymentId: null,
      checkedVersions: [],
      failures: ['no deployments returned'],
    };
  }
  const latest = [...deployments].sort(
    (a, b) => Date.parse(b?.created_on ?? '') - Date.parse(a?.created_on ?? '')
  )[0];
  const activeVersions = [
    ...new Set(
      (Array.isArray(latest.versions) ? latest.versions : [])
        .filter(
          (v) =>
            v &&
            typeof v.version_id === 'string' &&
            typeof v.percentage === 'number' &&
            v.percentage > 0
        )
        .map((v) => v.version_id)
    ),
  ].slice(0, 10);

  if (activeVersions.length === 0) {
    return {
      ok: false,
      script,
      deploymentId: bounded(latest.id ?? 'unknown', 64),
      checkedVersions: [],
      failures: ['latest deployment has no traffic-receiving version'],
    };
  }

  const failures = [];
  for (const versionId of activeVersions) {
    const versionPayload = await fetchApiJson(`${scriptBase}/versions/${versionId}`, {
      fetchImpl,
      apiToken,
      timeoutMs,
    });
    const result = versionPayload.result ?? {};
    const bindings = result.resources?.bindings ?? result.bindings;
    const verdict = evaluateRequiredBindings(bindings, requirements);
    if (!verdict.ok) {
      failures.push(
        `version ${bounded(versionId, 64)}: ${verdict.missing.map((m) => bounded(m)).join('; ')}`
      );
    }
  }

  return {
    ok: failures.length === 0,
    script,
    deploymentId: bounded(latest.id ?? 'unknown', 64),
    checkedVersions: activeVersions,
    failures,
  };
}

function parseCliArgs(argv) {
  const parsed = {
    script: 'insight-web',
    requirements: { d1: [], durableObjects: [] },
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--script' && value) {
      parsed.script = value;
      i += 1;
    } else if (flag === '--require-d1' && value) {
      const eq = value.indexOf('=');
      const name = eq > 0 ? value.slice(0, eq).trim() : '';
      const databaseId = eq > 0 ? value.slice(eq + 1).trim() : '';
      if (!name || !databaseId) throw new Error('--require-d1 expects NAME=DATABASE_UUID');
      parsed.requirements.d1.push({ name, databaseId });
      i += 1;
    } else if (flag === '--require-do' && value) {
      parsed.requirements.durableObjects.push(value.trim());
      i += 1;
    } else if (flag === '--timeout-ms' && value && Number.isFinite(Number(value))) {
      parsed.timeoutMs = Number(value);
      i += 1;
    } else {
      throw new Error(`unsupported or malformed argument: ${bounded(flag, 40)}`);
    }
  }
  return parsed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const result = await assertWorkerBindings({
      ...cli,
      apiToken: (process.env.CLOUDFLARE_API_TOKEN ?? '').trim(),
      accountId: (process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim(),
    });
    if (!result.ok) {
      console.error(
        `::error::Worker ${result.script} active deployment ${result.deploymentId} failed binding assertions: ${result.failures.join(' | ')}`
      );
      process.exitCode = 1;
    } else {
      console.log(
        `Verified Worker ${result.script} bindings on deployment ${result.deploymentId} (${result.checkedVersions.length} active version(s)).`
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    console.error(`::error::assert-worker-bindings failed: ${bounded(message, 240)}`);
    process.exitCode = 1;
  }
}
