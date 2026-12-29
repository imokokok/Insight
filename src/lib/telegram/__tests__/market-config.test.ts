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
      input: { ...BASE_INPUT, protocolId: 'aave-v3-polygon' },
    });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reasonCode).toBe('ASSET_OR_MARKET_UNMAPPED');
    expect(resolveMarketConfig('base_lending', { protocolId: 'aave-v3-polygon' })).toBeNull();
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
