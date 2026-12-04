#!/usr/bin/env node
// Post-deploy live smoke for the two pay-per-call rails (x402 + MPP).
//
// Runs against production after a gated deploy and asserts only the
// challenge-issuing path — no payment is made and no funds move:
//   1. REST pre-trade: HTTP 402 must carry the x402 quote (PAYMENT-REQUIRED)
//      and, when MPP is enabled, an MPP `Payment` challenge in
//      WWW-Authenticate bound to the request URL.
//   2. MCP pre-trade: an unpaid tools/call must fail with a JSON-RPC 402
//      challenge whose scope binds the tool name and arguments.
//   3. Public discovery surface: the symbol catalog must serve a non-empty
//      registry (or the hardcoded fallback), and the public risk-summary tier
//      must not answer with an authentication lockout.
//
// Configuration:
//   SMOKE_BASE_URL    Base URL to probe (default https://www.oracleinsight.xyz)
//   SMOKE_EXPECT_MPP  'false' skips MPP assertions (set when MPP is
//                     intentionally disabled on the deployment; default 'true')
//
// Exit codes:
//   0  all checks passed
//   1  application failure (the server answered, but not with the contract)
//   2  infrastructure-only failure (the probe never reached a usable server:
//      timeouts, connection errors, or gateway/rate-limit responses). The release
//      workflow retries this class and never rolls back on it.

import {
  classifyStatusFailure,
  exitCodeForFailureKinds,
} from './lib/live-smoke-classification.mjs';

const BASE_URL = (process.env.SMOKE_BASE_URL ?? 'https://www.oracleinsight.xyz').replace(/\/$/, '');
const EXPECT_MPP = process.env.SMOKE_EXPECT_MPP !== 'false';
const ATTEMPTS = Number(process.env.SMOKE_ATTEMPTS ?? 3);

// Keep the unpaid release probe aligned with the Base request used by 402Flow.
const PRE_TRADE_URL = `${BASE_URL}/api/v1/safety/pre-trade?asset=ETH&chainId=8453&action=swap&tradeAmountUsd=1`;
const MCP_URL = `${BASE_URL}/api/mcp/mpp`;
const X402_MANIFEST_URL = `${BASE_URL}/.well-known/x402`;
const ALLOWED_X402_NETWORKS = new Set([
  'eip155:1',
  'eip155:8453',
  'eip155:56',
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  'hyperliquid:mainnet',
]);
const FIXED_SCOPE_PROBES = [
  {
    path: '/api/v1/safety/base-lending-guard',
    expectedNetwork: 'eip155:8453',
    name: 'base-lending',
  },
  {
    // These product assessments run on chains that are no longer settlement
    // rails; they use the merchant's configured supported payment rails.
    path: '/api/v1/safety/monad-lending-guard',
    name: 'monad-lending',
  },
  {
    path: '/api/v1/safety/hyperevm-lending-guard',
    name: 'hyperevm-lending',
  },
];

const failures = [];

class LiveSmokeInfrastructureError extends Error {}

function fail(probe, message, kind = 'application') {
  failures.push({ kind, message: `[${probe}] ${message}` });
}

function failStatus(probe, expected, status) {
  fail(probe, `expected HTTP ${expected}, got ${status}`, classifyStatusFailure(status));
}

function x402Networks(payload, source) {
  if (!payload || !Array.isArray(payload.accepts)) {
    fail(source, 'x402 payload has no accepts array');
    return [];
  }
  return [...new Set(payload.accepts.map((option) => option?.network).filter(Boolean))].sort();
}

function assertAllowedX402Networks(networks, source) {
  const unsupported = networks.filter((network) => !ALLOWED_X402_NETWORKS.has(network));
  if (unsupported.length > 0) {
    fail(source, `unsupported x402 payment networks: ${unsupported.join(', ')}`);
  }
}

function decodeX402Challenge(value) {
  if (!value) return null;
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

async function fetchWithRetry(url, init, probe) {
  let lastError;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
      // Retry rate-limit answers once per attempt loop; anything else returns.
      if (response.status === 429 && attempt < ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
        continue;
      }
      // A persistent 429 never reached an application verdict: it is a shared
      // quota, not a regression, and must not trigger a rollback.
      if (response.status === 429) {
        throw new LiveSmokeInfrastructureError(
          `[${probe}] still rate limited (HTTP 429) after ${ATTEMPTS} attempts`
        );
      }
      return response;
    } catch (error) {
      if (error instanceof LiveSmokeInfrastructureError) throw error;
      lastError = error;
      if (attempt < ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
    }
  }
  throw new LiveSmokeInfrastructureError(
    `[${probe}] request failed after ${ATTEMPTS} attempts: ${lastError?.message ?? lastError}`
  );
}

async function smokeRestRail() {
  const [manifestResponse, response] = await Promise.all([
    fetchWithRetry(X402_MANIFEST_URL, { headers: { accept: 'application/json' } }, 'manifest'),
    fetchWithRetry(
      PRE_TRADE_URL,
      { method: 'GET', headers: { accept: 'application/json' } },
      'rest'
    ),
  ]);
  if (!manifestResponse.ok) {
    failStatus('manifest', 200, manifestResponse.status);
  }
  let manifest;
  try {
    manifest = await manifestResponse.json();
  } catch {
    fail('manifest', 'response is not JSON');
  }
  if (response.status !== 402) {
    failStatus('rest', 402, response.status);
    return;
  }

  const x402Quote = response.headers.get('payment-required');
  if (!x402Quote) fail('rest', 'missing x402 PAYMENT-REQUIRED header on 402');
  const challenge = decodeX402Challenge(x402Quote);
  if (!challenge) {
    fail('rest', 'PAYMENT-REQUIRED is not decodable base64url JSON');
  } else {
    if (challenge.resource?.url !== PRE_TRADE_URL) {
      fail('rest', 'x402 resource URL does not match the exact Base probe request');
    }
    const bazaarQuery = challenge.extensions?.bazaar?.info?.input?.queryParams;
    if (
      bazaarQuery?.asset !== 'ETH' ||
      bazaarQuery?.chainId !== 8453 ||
      bazaarQuery?.action !== 'swap' ||
      bazaarQuery?.tradeAmountUsd !== 1
    ) {
      fail('rest', 'Bazaar query example does not match the canonical Base probe request');
    }
    if (!Array.isArray(manifest?.resources)) {
      fail('manifest', 'response has no resources array');
    } else {
      const advertised = manifest.resources.find(
        (resource) => resource?.url === PRE_TRADE_URL.split('?')[0]
      );
      const manifestNetworks = x402Networks(advertised, 'manifest');
      const challengeNetworks = x402Networks(challenge, 'rest');
      assertAllowedX402Networks(manifestNetworks, 'manifest');
      assertAllowedX402Networks(challengeNetworks, 'rest');
      // The manifest may omit dynamic, route-specific options. It must never
      // advertise a rail the endpoint will not actually accept.
      const unavailableAdvertisedNetworks = manifestNetworks.filter(
        (network) => !challengeNetworks.includes(network)
      );
      if (unavailableAdvertisedNetworks.length > 0) {
        fail(
          'manifest',
          `advertised x402 networks are absent from the live challenge: ${unavailableAdvertisedNetworks.join(', ')}; live networks: ${challengeNetworks.join(', ') || '(none)'}`
        );
      }
    }
  }

  if (!EXPECT_MPP) {
    console.log('[rest] x402 challenge present; MPP assertions skipped (SMOKE_EXPECT_MPP=false)');
    return;
  }

  const wwwAuth = response.headers.get('www-authenticate');
  if (!wwwAuth) {
    fail('rest', 'missing MPP WWW-Authenticate challenge on 402');
    return;
  }
  if (!/^\s*Payment\b/i.test(wwwAuth))
    fail('rest', `WWW-Authenticate is not the MPP Payment scheme: ${wwwAuth.slice(0, 80)}`);
  if (!/method="evm"/.test(wwwAuth)) fail('rest', 'MPP challenge does not declare method="evm"');
  if (!/intent="charge"/.test(wwwAuth))
    fail('rest', 'MPP challenge does not declare intent="charge"');

  let opaque;
  const opaqueMatch = wwwAuth.match(/opaque="([^"]+)"/);
  if (opaqueMatch) {
    try {
      opaque = JSON.parse(Buffer.from(opaqueMatch[1], 'base64').toString('utf8'));
    } catch {
      fail('rest', 'MPP challenge opaque is not decodable base64 JSON');
    }
    if (opaque && typeof opaque._mppx_scope !== 'string') {
      fail('rest', 'MPP challenge opaque lacks the _mppx_scope URL binding');
    } else if (opaque && !opaque._mppx_scope.startsWith(PRE_TRADE_URL)) {
      fail('rest', `MPP challenge scope is not bound to the request URL: ${opaque._mppx_scope}`);
    }
  } else {
    fail('rest', 'MPP challenge has no opaque scope binding');
  }

  console.log(`[rest] 402 dual-challenge OK (x402 + MPP, scope=${opaque?._mppx_scope ?? 'n/a'})`);
}

async function smokeFixedScopeParity() {
  const manifestResponse = await fetchWithRetry(
    X402_MANIFEST_URL,
    { headers: { accept: 'application/json' } },
    'manifest-scopes'
  );
  if (!manifestResponse.ok) {
    failStatus('manifest-scopes', 200, manifestResponse.status);
    return;
  }
  let manifest;
  try {
    manifest = await manifestResponse.json();
  } catch {
    fail('manifest-scopes', 'response is not JSON');
    return;
  }
  if (!Array.isArray(manifest?.resources)) {
    fail('manifest-scopes', 'response has no resources array');
    return;
  }
  for (const resource of manifest.resources) {
    assertAllowedX402Networks(x402Networks(resource, 'manifest-scopes'), 'manifest-scopes');
  }
  for (const resource of manifest.requestBoundResources ?? []) {
    for (const accepts of Object.values(resource?.acceptsByChainId ?? {})) {
      assertAllowedX402Networks(
        (Array.isArray(accepts) ? accepts : []).map((entry) => entry?.network).filter(Boolean),
        'manifest-scopes'
      );
    }
  }
  assertAllowedX402Networks(
    (manifest.dynamicPaymentOptions ?? []).map((entry) => entry?.network).filter(Boolean),
    'manifest-scopes'
  );

  await Promise.all(
    FIXED_SCOPE_PROBES.map(async ({ path, expectedNetwork, name }) => {
      const url = `${BASE_URL}${path}`;
      const advertised = manifest.resources.find((resource) => resource?.url === url);
      const advertisedNetworks = x402Networks(advertised, `manifest-${name}`);
      assertAllowedX402Networks(advertisedNetworks, `manifest-${name}`);
      if (advertisedNetworks.length === 0) {
        fail(`manifest-${name}`, 'no x402 settlement rails are advertised');
      }
      if (expectedNetwork && !advertisedNetworks.includes(expectedNetwork)) {
        fail(
          `manifest-${name}`,
          `missing expected ${expectedNetwork}: ${advertisedNetworks.join(', ')}`
        );
      }

      const response = await fetchWithRetry(
        url,
        { method: 'GET', headers: { accept: 'application/json' } },
        `live-${name}`
      );
      if (response.status !== 402) {
        failStatus(`live-${name}`, 402, response.status);
        return;
      }
      const challenge = decodeX402Challenge(response.headers.get('payment-required'));
      const liveNetworks = x402Networks(challenge, `live-${name}`);
      assertAllowedX402Networks(liveNetworks, `live-${name}`);
      const staleNetworks = advertisedNetworks.filter((network) => !liveNetworks.includes(network));
      if (staleNetworks.length > 0) {
        fail(
          `manifest-${name}`,
          `advertised networks are absent from the live challenge: ${staleNetworks.join(', ')}`
        );
      }
      if (liveNetworks.length === 0) {
        fail(`live-${name}`, '402 challenge has no accepted x402 settlement rail');
      } else if (expectedNetwork && !liveNetworks.includes(expectedNetwork)) {
        fail(`live-${name}`, `missing expected ${expectedNetwork}: ${liveNetworks.join(', ')}`);
      }
    })
  );
}

async function smokeMcpRail() {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };

  const initResponse = await fetchWithRetry(
    MCP_URL,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'insight-live-smoke', version: '0.0.1' },
        },
      }),
    },
    'mcp'
  );
  if (initResponse.status !== 200) {
    failStatus('mcp', 200, initResponse.status);
    return;
  }
  const sessionId = initResponse.headers.get('mcp-session-id');
  if (sessionId) headers['mcp-session-id'] = sessionId;

  const callResponse = await fetchWithRetry(
    MCP_URL,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'pre_trade_safety_check', arguments: { asset: 'ETH' } },
      }),
    },
    'mcp'
  );

  const bodyText = await callResponse.text();
  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    fail('mcp', `tools/call returned non-JSON body: ${bodyText.slice(0, 120)}`);
    return;
  }

  const error = payload?.error;
  if (!error) {
    fail('mcp', `unpaid tools/call unexpectedly succeeded: ${bodyText.slice(0, 120)}`);
    return;
  }
  if (error.code !== -32042 && error.data?.httpStatus !== 402) {
    fail(
      'mcp',
      `expected a 402 payment challenge error, got code=${error.code}: ${String(error.message).slice(0, 120)}`
    );
    return;
  }

  if (!EXPECT_MPP) {
    console.log(
      '[mcp] unpaid call correctly rejected; MPP challenge assertions skipped (SMOKE_EXPECT_MPP=false)'
    );
    return;
  }

  const challenge = error.data?.challenges?.[0];
  if (!challenge) {
    fail('mcp', '402 error carries no challenge');
    return;
  }
  if (challenge.method !== 'evm' || challenge.intent !== 'charge') {
    fail('mcp', `unexpected challenge method/intent: ${challenge.method}/${challenge.intent}`);
  }
  const scope = challenge.meta?._mppx_scope;
  if (typeof scope !== 'string' || !scope.startsWith('mcp:pre_trade_safety_check:')) {
    fail('mcp', `challenge scope is not bound to the tool call: ${scope ?? 'missing'}`);
  }

  console.log(`[mcp] 402 challenge OK (scope=${scope ?? 'n/a'})`);
}

// Public discovery surface. The catalog must never be empty: a healthy registry
// serves the live feed set, and an unavailable database must fall back to the
// hardcoded supported-symbol list (never zero). This is the assertion that was
// missing when the empty-catalog regression shipped: the registry read failed,
// the error was swallowed into "a legitimately empty catalog", and the release
// passed every build-and-payments check. A floor (not an exact count) keeps the
// check stable as the fallback list evolves.
const SYMBOL_CATALOG_FLOOR = 50;

async function smokePublicCatalog() {
  const response = await fetchWithRetry(
    `${BASE_URL}/api/v1/symbols`,
    { headers: { accept: 'application/json' } },
    'catalog'
  );
  if (response.status !== 200) {
    failStatus('catalog', 200, response.status);
    return;
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    fail('catalog', 'response is not JSON');
    return;
  }
  const data = payload?.data;
  if (!data || !Array.isArray(data.symbols)) {
    fail('catalog', 'response has no symbols array');
    return;
  }
  if (data.symbols.length < SYMBOL_CATALOG_FLOOR) {
    fail(
      'catalog',
      `symbol catalog served ${data.symbols.length} symbols (floor ${SYMBOL_CATALOG_FLOOR}); an empty or near-empty catalog means the registry read failed without engaging the fallback`
    );
    return;
  }
  const populatedProviders = Object.values(data.oracleSymbols ?? {}).filter(
    (symbols) => Array.isArray(symbols) && symbols.length > 0
  ).length;
  if (populatedProviders === 0) {
    fail(
      'catalog',
      'oracleSymbols served no populated provider; the catalog body is present but blind'
    );
    return;
  }
  console.log(
    `[catalog] ${data.symbols.length} symbols across ${populatedProviders} populated providers OK`
  );
}

// The public risk read tier must remain queryable without an API key. Send a
// contract-valid two-provider request: HTTP 400 would otherwise pass this
// lockout-only smoke while only proving that validation ran. A 5xx can reflect
// a degraded database and must not roll back an otherwise healthy release.
async function smokePublicRiskTierUnlocked() {
  const response = await fetchWithRetry(
    `${BASE_URL}/api/v1/risk/summary?symbol=BTC&providers=chainlink,pyth`,
    { headers: { accept: 'application/json' } },
    'risk-tier'
  );
  if (response.status === 401 || response.status === 403) {
    fail(
      'risk-tier',
      `public risk summary answered ${response.status}; the free read tier regressed behind authentication`
    );
    return;
  }
  if (response.status === 400) {
    fail('risk-tier', 'the known-valid public query was rejected by request validation (HTTP 400)');
    return;
  }
  if (response.status === 200) {
    const payload = await response.json().catch(() => null);
    if (
      payload?.success !== true ||
      payload.data?.symbol !== 'BTC' ||
      !Array.isArray(payload.data?.providers) ||
      payload.data.providers.length < 2 ||
      typeof payload.data?.riskMetrics !== 'object'
    ) {
      fail('risk-tier', 'HTTP 200 response does not contain the public risk-summary contract');
      return;
    }
  }
  console.log(`[risk-tier] public tier reachable (HTTP ${response.status}) OK`);
}

try {
  await smokeRestRail();
  await smokeFixedScopeParity();
  await smokeMcpRail();
  await smokePublicCatalog();
  await smokePublicRiskTierUnlocked();
} catch (error) {
  failures.push({
    kind: error instanceof LiveSmokeInfrastructureError ? 'infrastructure' : 'application',
    message: error instanceof Error ? error.message : String(error),
  });
}

if (failures.length > 0) {
  console.error(
    `Live payment-rail smoke FAILED:\n${failures.map((failure) => failure.message).join('\n')}`
  );
  process.exit(exitCodeForFailureKinds(failures.map((failure) => failure.kind)));
}
console.log('Live payment-rail smoke passed.');
