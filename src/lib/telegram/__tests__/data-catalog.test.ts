import {
  buildDataCatalog,
  INDEPENDENCE_BASIS,
  onchainUpstreamGroup,
  UNKNOWN_UPSTREAM,
} from '../data-catalog';

import { makeObservation, makeV3Contract } from './evidence-fixtures';

const BASE_POOL = `0x${'a'.repeat(40)}`;
const ETHEREUM_POOL = `0x${'b'.repeat(40)}`;

describe('data catalog', () => {
  it('records protocol state, reference prices, and their upstream lineage', () => {
    const contract = makeV3Contract([
      makeObservation({
        kind: 'protocol_parameters',
        provider: 'on-chain',
        chainId: 8453,
        contractAddress: BASE_POOL,
        method: 'Aave V3 Pool.getConfiguration(address) at pinned block',
        marketId: 'eip155:8453/aave-v3-base:0xpool:WETH:USDC',
        assetIds: ['eip155:8453/erc20:0xweth', 'eip155:8453/erc20:0xusdc'],
        requiredForAllow: true,
      }),
      makeObservation({
        kind: 'oracle_assessment',
        provider: 'insight-oracle:collateral',
        sourceType: 'signed_attestation',
        chainId: 8453,
        marketId: 'eip155:8453/aave-v3-base:0xpool:WETH:USDC',
        assetIds: ['eip155:8453/erc20:0xweth'],
        requiredForAllow: true,
      }),
      makeObservation({
        kind: 'oracle_assessment',
        provider: 'insight-oracle:loan',
        sourceType: 'signed_attestation',
        chainId: 8453,
        marketId: 'eip155:8453/aave-v3-base:0xpool:WETH:USDC',
        assetIds: ['eip155:8453/erc20:0xusdc'],
        requiredForAllow: true,
      }),
    ]);

    const catalog = buildDataCatalog(contract);
    expect(catalog).not.toBeNull();
    expect(catalog?.schema).toBe('insight.telegram-data-catalog.v1');
    expect(catalog?.entries).toHaveLength(3);
    expect(catalog?.availability).toMatchObject({ total: 3, available: 3, missing: 0, stale: 0 });
    expect(catalog?.entries[0]).toMatchObject({
      role: 'protocol_state',
      chainScope: 'eip155:8453',
      quoteUnit: 'protocol_params',
      applicability: 'protocol_authoritative',
    });
    // The chain read is the only independent upstream: the consensus
    // attestations are Insight's own derived layer.
    expect(catalog?.independentSources.groupCount).toBe(1);
    expect(catalog?.independentSources.groups[0]).toBe(`onchain:eip155:8453:${BASE_POOL}`);
    expect(catalog?.independentSources.unknownProviderCount).toBe(0);
    expect(catalog?.independentSources.basis).toBe(INDEPENDENCE_BASIS);
    expect(catalog?.entries.filter((row) => row.countableAsIndependent)).toHaveLength(1);
  });

  it('marks missing and stale data separately', () => {
    const contract = makeV3Contract([
      makeObservation({ kind: 'protocol_parameters', provider: 'on-chain', chainId: 8453 }),
      makeObservation({
        kind: 'oracle_assessment',
        provider: 'insight-oracle:collateral',
        status: 'UNAVAILABLE',
      }),
      makeObservation({
        kind: 'oracle_assessment',
        provider: 'insight-oracle:loan',
        status: 'STALE',
      }),
    ]);

    const catalog = buildDataCatalog(contract);
    expect(catalog?.availability).toMatchObject({ total: 3, available: 1, missing: 1, stale: 1 });
    const unavailable = catalog?.entries.find((row) => row.evidenceStatus === 'UNAVAILABLE');
    expect(unavailable?.availability).toBe('MISSING');
    expect(unavailable?.countableAsIndependent).toBe(false);
    const stale = catalog?.entries.find((row) => row.evidenceStatus === 'STALE');
    expect(stale?.availability).toBe('STALE');
  });

  it('does not report a price channel as available when it carried no price', () => {
    const contract = makeV3Contract([
      makeObservation({
        kind: 'protocol_parameters',
        provider: 'on-chain',
        chainId: 8453,
        contractAddress: BASE_POOL,
      }),
      makeObservation({
        kind: 'oracle_assessment',
        provider: 'insight-oracle:collateral',
        chainId: 8453,
        payload: JSON.stringify({ leg: 'collateral', verdict: 'BLOCK', participantCount: 0 }),
      }),
      makeObservation({
        kind: 'oracle_assessment',
        provider: 'insight-oracle:loan',
        chainId: 8453,
        payload: JSON.stringify({ leg: 'loan', verdict: 'CAUTION', participantCount: 2 }),
      }),
    ]);

    const catalog = buildDataCatalog(contract);
    // The signed BLOCK carries no price, so the catalog must not count it as
    // available reference data even though the row itself is verified.
    expect(catalog?.availability).toMatchObject({ total: 3, available: 2, missing: 1, stale: 0 });
    const noPrice = catalog?.entries.find((row) => row.provider === 'insight-oracle:collateral');
    expect(noPrice?.evidenceStatus).toBe('VERIFIED');
    expect(noPrice?.availability).toBe('MISSING');
    const withPrice = catalog?.entries.find((row) => row.provider === 'insight-oracle:loan');
    expect(withPrice?.availability).toBe('AVAILABLE');
  });

  it('does not count two channels of one upstream as two independent sources', () => {
    const contract = makeV3Contract([
      makeObservation({
        kind: 'onchain_quote',
        provider: 'aerodrome-slipstream',
        sourceType: 'evm_rpc',
        chainId: 8453,
        contractAddress: `0x${'c'.repeat(40)}`,
      }),
      makeObservation({
        kind: 'oracle_assessment',
        provider: 'chainlink-data-feeds:8453:usdc-usd',
        sourceType: 'http_api',
      }),
      makeObservation({
        kind: 'oracle_assessment',
        provider: 'chainlink-aggregator:1:0xfeed',
        sourceType: 'http_api',
      }),
    ]);

    const catalog = buildDataCatalog(contract);
    // Chainlink delivered over two channels is one upstream.
    expect(catalog?.independentSources.groupCount).toBe(2);
    expect(catalog?.independentSources.groups).toContain('provider:chainlink');
    expect(catalog?.independentSources.duplicateChannelCount).toBe(1);
  });

  it('keeps Base and Ethereum chain reads of the same protocol apart', () => {
    const contract = makeV3Contract([
      makeObservation({
        kind: 'protocol_parameters',
        provider: 'on-chain',
        chainId: 8453,
        contractAddress: BASE_POOL,
      }),
      makeObservation({
        kind: 'protocol_parameters',
        provider: 'on-chain',
        chainId: 1,
        contractAddress: ETHEREUM_POOL,
      }),
    ]);

    const catalog = buildDataCatalog(contract);
    expect(catalog?.independentSources.groupCount).toBe(2);
    expect(catalog?.independentSources.duplicateChannelCount).toBe(0);
  });

  it('labels an unrecognized provider as an unknown upstream', () => {
    const contract = makeV3Contract([
      makeObservation({
        kind: 'oracle_assessment',
        provider: 'unmapped-benchmark',
        sourceType: 'http_api',
      }),
    ]);

    const catalog = buildDataCatalog(contract);
    expect(catalog?.independentSources.unknownProviderCount).toBe(1);
    expect(catalog?.independentSources.groupCount).toBe(0);
    expect(catalog?.entries[0].upstreamSource).toBe(UNKNOWN_UPSTREAM);
    expect(catalog?.entries[0].countableAsIndependent).toBe(false);
    expect(catalog?.entries[0].applicability).toBe('unknown');
  });

  it('marks reviewed DEX pools as quote-only scope', () => {
    const contract = makeV3Contract([
      makeObservation({
        kind: 'onchain_quote',
        provider: 'aerodrome-slipstream',
        sourceType: 'evm_rpc',
        chainId: 8453,
        contractAddress: `0x${'d'.repeat(40)}`,
      }),
    ]);

    const catalog = buildDataCatalog(contract);
    expect(catalog?.entries[0].applicability).toBe('quote_only');
  });

  it('normalizes on-chain upstream groups to one canonical spelling', () => {
    expect(onchainUpstreamGroup('eip155:8453', `0x${'A'.repeat(40)}`)).toBe(
      `onchain:eip155:8453:0x${'a'.repeat(40)}`
    );
    expect(onchainUpstreamGroup(null, BASE_POOL)).toBeNull();
    expect(onchainUpstreamGroup('eip155:8453', null)).toBeNull();
  });

  it('returns null for a payload that is not an evidence contract', () => {
    expect(buildDataCatalog({ schema: 'nope' })).toBeNull();
    expect(buildDataCatalog(null)).toBeNull();
  });
});
