import assert from 'node:assert/strict';
import test from 'node:test';

import { formatTelegramEvidenceSummary } from '../src/telegram-evidence-summary.ts';

const evidenceContract = {
  schema: 'insight.telegram-assessment-evidence.v3',
  version: 3,
  requestHash: `0x${'1'.repeat(64)}`,
  request: {
    scenario: 'dex_swap',
    input: { profileId: 'arbitrum-weth-usdc-v3-3000' },
  },
  evaluatedAt: '2026-12-17T10:00:02.000Z',
  inputSources: [{ path: '/input/profileId', kind: 'reviewed_configuration' }],
  observations: [
    {
      kind: 'onchain_quote',
      provider: 'uniswap-v3',
      status: 'SOURCE_REPORTED',
      retrievedAt: '2026-12-17T10:00:02.000Z',
      observedAt: '2026-12-17T10:00:01.000Z',
      freshnessSeconds: 1,
      chain: {
        chainId: 42161,
        blockNumber: '100',
        blockHash: `0x${'2'.repeat(64)}`,
        readWindow: null,
      },
      attestation: null,
      source: {
        sourceType: 'http_api',
        sourceId: 'uniswap-v3',
        endpoint: 'https://api.example.test/v1/quotes',
        contractAddress: null,
        method: null,
        schemaVersion: 'v1',
        marketId: 'arbitrum:0xpool:3000',
        assetIds: [
          `eip155:42161/erc20:0x${'a'.repeat(40)}`,
          `eip155:42161/erc20:0x${'b'.repeat(40)}`,
        ],
      },
      rawEvidence: { locator: null, payload: null, digestAlgorithm: 'keccak256', digest: null },
      maxAgeSeconds: 60,
      verification: {
        method: 'none',
        status: 'not_attempted',
        reference: null,
        independent: false,
      },
      requiredForAllow: true,
    },
  ],
  accountState: 'not_read',
  transactionAuthority: 'none',
};

test('shows source-reported market identity and withholds the ALLOW evidence gate', () => {
  const summary = formatTelegramEvidenceSummary(evidenceContract, 'en');

  assert.ok(summary?.includes('SOURCE_REPORTED'));
  assert.ok(summary?.includes('arbitrum:0xpool:3000'));
  assert.ok(summary?.includes('0/1 critical observations VERIFIED'));
  assert.ok(summary?.includes('ALLOW is withheld'));
  assert.ok(summary?.includes('single-source report'));
});

test('renders evidence states in Chinese and does not show raw source payloads', () => {
  const withPayload = {
    ...evidenceContract,
    observations: [
      {
        ...evidenceContract.observations[0],
        rawEvidence: {
          locator: null,
          payload: '{"test":"private raw evidence body"}',
          digestAlgorithm: 'keccak256',
          digest: `0x${'3'.repeat(64)}`,
        },
      },
    ],
  };
  const summary = formatTelegramEvidenceSummary(withPayload, 'zh');

  assert.ok(summary?.includes('单源报告'));
  assert.ok(summary?.includes('未满足时不返回 ALLOW'));
  assert.ok(summary?.includes('仅单源报告'));
  assert.equal(summary?.includes('private raw evidence body'), false);
});

test('shows the independent price conflict and unavailable source reason', () => {
  const rows = [
    {
      ...evidenceContract.observations[0],
      provider: 'redstone-primary-prod:collateral',
      status: 'CONFLICT',
      verification: {
        method: 'provider_attestation',
        status: 'failed',
        reference:
          'redstone-primary-prod;3-of-12-authorized-signers;max-deviation=0.5%;price-deviation=2.6316% exceeds=0.5%',
        independent: true,
      },
    },
    {
      ...evidenceContract.observations[0],
      provider: 'redstone-primary-prod:loan',
      status: 'UNAVAILABLE',
      verification: {
        method: 'provider_attestation',
        status: 'not_attempted',
        reference: 'unavailable:gateway_key_missing',
        independent: true,
      },
    },
  ];
  const summary = formatTelegramEvidenceSummary({ ...evidenceContract, observations: rows }, 'zh');

  assert.ok(summary?.includes('独立价格偏差 2.6316%，超过 0.5% 上限'));
  assert.ok(summary?.includes('缺少 RedStone 网关密钥'));
});

test('prints full bounded market identity, RPC endpoint, contract and method', () => {
  const marketId = `eip155:1/aave-v3:${'0x' + 'a'.repeat(40)}:${'0x' + 'b'.repeat(40)}`;
  const contractAddress = `0x${'c'.repeat(40)}`;
  const method =
    'AaveOracle.getAssetsPrices/getSourceOfAsset + feed.description/latestRoundData + price-cap configuration';
  const value = {
    ...evidenceContract,
    observations: [
      {
        ...evidenceContract.observations[0],
        provider: 'aave-v3-ethereum-oracle:collateral',
        source: {
          ...evidenceContract.observations[0].source,
          endpoint: 'https://eth.drpc.org',
          contractAddress,
          method,
          marketId,
        },
      },
    ],
  };

  const summary = formatTelegramEvidenceSummary(value, 'en');
  assert.ok(summary?.includes(marketId));
  // Assert the exact rendered source token, not a URL substring, so the check
  // cannot be satisfied by an attacker-controlled prefix or suffix host.
  assert.ok(summary?.includes('https://eth.drpc.org/ ·'));
  assert.ok(summary?.includes(contractAddress));
  assert.ok(summary?.includes(method));
});

test('keeps the evidence summary within Telegram length and reports omitted rows', () => {
  const longObservation = {
    ...evidenceContract.observations[0],
    source: {
      ...evidenceContract.observations[0].source,
      endpoint: `https://${'r'.repeat(180)}.example.test/${'path/'.repeat(36)}`,
      contractAddress: `0x${'c'.repeat(40)}`,
      method: 'read'.padEnd(160, 'x'),
      marketId: 'market-'.padEnd(256, 'x'),
    },
  };
  const value = {
    ...evidenceContract,
    schema: 'insight.telegram-assessment-evidence.v2',
    observations: Array.from({ length: 6 }, (_, index) => ({
      ...longObservation,
      provider: `source-${index}`,
    })),
  };

  const summary = formatTelegramEvidenceSummary(value, 'en');
  assert.ok(summary);
  assert.ok(summary.length <= 3_000);
  assert.match(summary, /more evidence rows omitted due to message length/);
});
