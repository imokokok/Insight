import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildX402DiscoveryManifest } from '../../src/lib/api/x402/discoveryManifest';
import type { X402Config } from '../../src/lib/api/x402/config';

const MCP_URL = 'https://www.oracleinsight.xyz/api/mcp';
const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

const config: X402Config = {
  amountAtomic: '20000',
  bnbAssets: ['usdc'],
  enabled: true,
  evmEnabled: true,
  evmNetworks: ['eip155:1', 'eip155:8453', 'eip155:56'],
  evmPayTos: {},
  facilitatorBearerToken: null,
  facilitatorBearerTokens: {},
  facilitatorCdpAuth: null,
  facilitatorTimeoutMs: 15_000,
  facilitatorUrl: 'https://facilitator.example',
  facilitatorUrls: {},
  hypercore: {
    facilitatorUrl: 'https://hypercore.example',
    maxTimeoutSeconds: 60,
    merchantId: 'insight',
    merchantSecret: '012345678901234567890123',
    network: 'hyperliquid:mainnet',
    payTo: '0x5FBbbCbF2Ade44F5c604E5E55f11945E1ADdD231',
    timeoutMs: 15_000,
  },
  maxTimeoutSeconds: 60,
  network: 'eip155:8453',
  payTo: '0x5FBbbCbF2Ade44F5c604E5E55f11945E1ADdD231',
  priceUsd: 0.02,
  solana: {
    network: SOLANA_MAINNET,
    payTo: 'seFkxFkXEY9JGEpCyPfCWTuPZG9WK6ucf95zvKCfsRX',
    usdcMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    amountAtomic: '20000',
    priceUsd: 0.02,
    rpcUrl: null,
    feePayerOverride: null,
  },
};

test('x402 marketplace discovery exposes one unified Pre-Trade product', () => {
  const manifest = buildX402DiscoveryManifest(config);
  assert.equal(manifest.x402Version, 2);
  assert.equal(manifest.name, 'Insight Pre-Trade Decision Intelligence');
  assert.ok(manifest.description.includes('one marketplace resource'));
  assert.ok(manifest.description.includes('live HTTP 402 requirement is authoritative'));
  assert.deepEqual(
    manifest.resources.map((entry) => [entry.url, entry.method]),
    [[MCP_URL, 'POST']]
  );
  assert.deepEqual(manifest.requestBoundResources, []);
  assert.deepEqual(manifest.dynamicPaymentOptions, [
    {
      asset: 'USDC',
      method: 'POST',
      network: 'hyperliquid:mainnet',
      payTo: config.hypercore?.payTo,
      quoteRequired: true,
      resourceUrl: MCP_URL,
      scheme: 'exact',
    },
  ]);

  const [product] = manifest.resources;
  assert.ok(product);
  assert.ok(product.description.includes('Paid tools/call quotes are dynamic'));
  assert.ok(product.description.includes('representative flagship check_safety shelf quote'));
  assert.equal(product.accepts[0]?.amount, '40000');
  assert.deepEqual(
    product.accepts.map((entry) => entry.network).sort(),
    ['eip155:1', 'eip155:56', 'eip155:8453', SOLANA_MAINNET].sort()
  );
  assert.ok(
    product.accepts.every(
      ({ amount, assetDecimals }) => BigInt(amount) * 100n === 4n * 10n ** BigInt(assetDecimals)
    ),
    'each configured rail must express the representative $0.04 check_safety quote'
  );
});

test('live facilitator support filters unavailable rails from the single product listing', () => {
  const manifest = buildX402DiscoveryManifest(
    config,
    new Set(['eip155:56', 'eip155:8453', SOLANA_MAINNET])
  );
  assert.deepEqual(
    manifest.resources[0]?.accepts.map((entry) => entry.network).sort(),
    ['eip155:56', 'eip155:8453', SOLANA_MAINNET].sort()
  );
});

test('the static template declares only the unified MCP marketplace resource', () => {
  const template = JSON.parse(
    readFileSync(
      new URL('../../src/lib/api/x402/discoveryManifest.template.json', import.meta.url),
      'utf8'
    )
  ) as { resources: Array<{ url: string; method: string }> };

  assert.equal(template.resources.length, 1);
  assert.equal(template.resources[0]?.url, MCP_URL);
  assert.equal(template.resources[0]?.method, 'POST');
});
