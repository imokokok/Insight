import { AaveV3Base, AaveV3Ethereum } from '@aave-dao/aave-address-book';

import { assertMarketConfigIdentity, MARKET_CONFIGS, resolveMarketConfig } from '../market-config';

const BASE_INPUT = {
  chainId: 8453,
  protocolId: 'aave-v3-base',
  action: 'borrow',
  collateralSymbol: 'WETH',
  loanSymbol: 'USDC',
  collateralValueUsd: 5_000,
  debtValueUsd: 1_200,
};

function evidenceWithPoolAddress(contractAddress: string) {
  return {
    evidenceContract: {
      observations: [
        {
          kind: 'protocol_parameters',
          source: { contractAddress },
        },
      ],
    },
  };
}

describe('market configuration', () => {
  it('registers the Base Aave V3 WETH/USDC market with its own deployment identity', () => {
    const config = resolveMarketConfig('base_lending', BASE_INPUT);
    expect(config?.configId).toBe('aave-v3-base-weth-usdc');
    expect(config?.chainId).toBe(8453);
    expect(config?.poolOrReserveIdentity.id).toBe(AaveV3Base.POOL.toLowerCase());
    expect(config?.version).toBeTruthy();
    expect(config?.applicability).toBeTruthy();
    const relations = new Map(config?.assetRelations.map((row) => [row.symbol, row]));
    expect(relations.get('WETH')?.relation).toBe('wrapped');
    expect(relations.get('WETH')?.decimals).toBe(18);
    expect(relations.get('USDC')?.relation).toBe('native');
    expect(relations.get('USDC')?.decimals).toBe(6);
    expect(relations.get('WETH')?.assetId).toBe(
      `eip155:8453/erc20:${AaveV3Base.ASSETS.WETH.UNDERLYING.toLowerCase()}`
    );
    expect(config?.deviationRules.perAssetMaxDeviationPct).toMatchObject({
      WETH: 0.5,
      USDC: 0.25,
    });
  });

  it('keeps the Ethereum Aave market in a separate configuration', () => {
    const config = resolveMarketConfig('base_lending', {
      chainId: 1,
      protocolId: 'aave-v3-ethereum',
    });
    expect(config?.configId).toBe('aave-v3-ethereum-weth-usdc');
    expect(config?.chainId).toBe(1);
    expect(config?.poolOrReserveIdentity.id).toBe(AaveV3Ethereum.POOL.toLowerCase());
    expect(config?.poolOrReserveIdentity.id).not.toBe(AaveV3Base.POOL.toLowerCase());
  });

  it('rejects Ethereum parameters used for a Base market', () => {
    const check = assertMarketConfigIdentity({
      scenario: 'base_lending',
      input: { ...BASE_INPUT, chainId: 1 },
    });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reasonCode).toBe('WRONG_CHAIN_PARAMETERS');
  });

  it('rejects a parameter observation that points at the Ethereum Aave Pool', () => {
    const check = assertMarketConfigIdentity({
      scenario: 'base_lending',
      input: BASE_INPUT,
      assessment: evidenceWithPoolAddress(AaveV3Ethereum.POOL.toLowerCase()),
    });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reasonCode).toBe('WRONG_CHAIN_PARAMETERS');
  });

  it('rejects an asset that is not part of the reviewed Base deployment', () => {
    const check = assertMarketConfigIdentity({
      scenario: 'base_lending',
      input: { ...BASE_INPUT, collateralSymbol: 'SOL' },
    });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reasonCode).toBe('ASSET_OR_MARKET_UNMAPPED');
  });

  it('fails closed for a market without a registered configuration', () => {
    const check = assertMarketConfigIdentity({
      scenario: 'base_lending',
      input: { ...BASE_INPUT, protocolId: 'morpho-blue-base' },
    });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reasonCode).toBe('ASSET_OR_MARKET_UNMAPPED');
    expect(resolveMarketConfig('base_lending', { protocolId: 'morpho-blue-base' })).toBeNull();
  });

  it('registers the other reviewed Aave V3 EVM deployments with chain-scoped identities', () => {
    const polygon = resolveMarketConfig('base_lending', { protocolId: 'aave-v3-polygon' });
    const arbitrum = resolveMarketConfig('base_lending', { protocolId: 'aave-v3-arbitrum' });
    const bnb = resolveMarketConfig('base_lending', { protocolId: 'aave-v3-bnb' });
    expect(polygon?.chainId).toBe(137);
    expect(arbitrum?.chainId).toBe(42161);
    expect(bnb?.chainId).toBe(56);
    // Polygon and Arbitrum share one Aave V3 Pool address, so the chain scope
    // is the only thing that separates the two markets.
    expect(polygon?.poolOrReserveIdentity.id).toBe(arbitrum?.poolOrReserveIdentity.id);
    expect(polygon?.configId).not.toBe(arbitrum?.configId);
  });

  it('rejects parameters of another chain for a registered market', () => {
    const check = assertMarketConfigIdentity({
      scenario: 'base_lending',
      input: { chainId: 137, protocolId: 'aave-v3-polygon' },
      assessment: {
        evidenceContract: {
          observations: [
            {
              kind: 'protocol_parameters',
              provider: 'aave-live',
              source: { contractAddress: AaveV3Base.POOL.toLowerCase() },
            },
          ],
        },
      },
    });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reasonCode).toBe('WRONG_CHAIN_PARAMETERS');
  });

  it('registers the reviewed Aerodrome pools as quote-only scope', () => {
    const config = resolveMarketConfig('dex_swap', {
      profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
    });
    expect(config?.configId).toBe('base-aerodrome-slipstream-quote-only');
    expect(config?.productScope).toBe('quote_only');
    expect(config?.scopeLimitations.join(' ')).toMatch(/quote-only/i);
    expect(resolveMarketConfig('dex_swap', { profileId: 'arbitrum-weth-usdc-v3-3000' })).toBeNull();
  });

  it('gives every configuration a version and an applicability statement', () => {
    for (const config of MARKET_CONFIGS) {
      expect(config.version).toBeTruthy();
      expect(config.applicability).toBeTruthy();
      expect(config.scopeLimitations.length).toBeGreaterThan(0);
    }
  });
});
