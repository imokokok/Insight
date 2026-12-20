import { TelegramScenarioInputSchema } from '../scenario-assessment';
import {
  getTelegramLendingProtocol,
  getTelegramPerpVenue,
  LIGHTER_PERP_MARKET_IDS,
  PERP_CLOSED_CANDIDATES,
  supportsTelegramLendingPositionRead,
  supportsTelegramPerpAccountRead,
  telegramSourceReportedCautionAllowed,
  TELEGRAM_LENDING_CHAINS,
  TELEGRAM_LENDING_PROTOCOLS,
  TELEGRAM_PERP_VENUES,
} from '../scenario-capabilities';

const ADDRESS = `0x${'1'.repeat(40)}`;
const BYTES32 = `0x${'2'.repeat(64)}`;

describe('Telegram scenario capability registry', () => {
  it('resolves the per-market SOURCE_REPORTED caution policy from the registries', () => {
    expect(telegramSourceReportedCautionAllowed('base_lending', 'aave-v3-ethereum')).toBe(false);
    expect(telegramSourceReportedCautionAllowed('base_lending', 'spark-lend-ethereum')).toBe(false);
    expect(telegramSourceReportedCautionAllowed('base_lending', 'aave-v3-base')).toBe(true);
    expect(telegramSourceReportedCautionAllowed('base_lending', 'morpho-blue-ethereum')).toBe(true);
    expect(telegramSourceReportedCautionAllowed('base_lending', 'jupiter-lend-earn-solana')).toBe(
      true
    );
    expect(telegramSourceReportedCautionAllowed('base_lending', 'jupiter-lend-borrow-solana')).toBe(
      true
    );
    expect(telegramSourceReportedCautionAllowed('base_lending', 'hypercore-earn')).toBe(true);
    expect(telegramSourceReportedCautionAllowed('base_lending', 'unregistered-market')).toBe(false);
    expect(telegramSourceReportedCautionAllowed('hyperliquid_perps', 'lighter-perps-mainnet')).toBe(
      true
    );
    expect(telegramSourceReportedCautionAllowed('dex_swap', 'base-weth-usdc')).toBe(true);
    expect(telegramSourceReportedCautionAllowed('base_lending', undefined)).toBe(false);
  });
  it('keeps every reviewed lending option parseable with its required market reference', () => {
    expect(TELEGRAM_LENDING_PROTOCOLS).toHaveLength(27);
    expect(TELEGRAM_LENDING_CHAINS.map(([chainId]) => chainId).sort((a, b) => a - b)).toEqual(
      [...new Set(TELEGRAM_LENDING_PROTOCOLS.map((protocol) => protocol.chainId))].sort(
        (a, b) => a - b
      )
    );

    for (const protocol of TELEGRAM_LENDING_PROTOCOLS) {
      const input: Record<string, unknown> = {
        chainId: protocol.chainId,
        protocolId: protocol.id,
        action: protocol.supplyOnly ? 'supply' : 'borrow',
        collateralSymbol: protocol.id === 'kamino-lend-main-usdc' ? 'USDC' : 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 5_000,
        debtValueUsd: protocol.id === 'kamino-lend-main-usdc' ? 0 : 1_200,
      };
      if (protocol.ref === 'marketId') input.marketId = BYTES32;
      if (protocol.ref === 'marketAddress') input.marketAddress = ADDRESS;
      if (protocol.id === 'jupiter-lend-earn-solana') {
        Object.assign(input, {
          collateralSymbol: 'USDC',
          loanSymbol: 'USDC',
          debtValueUsd: 0,
          assetMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        });
      }
      if (protocol.id === 'jupiter-lend-borrow-solana') {
        Object.assign(input, {
          collateralSymbol: 'WSOL',
          loanSymbol: 'USDC',
          vaultId: '1',
        });
      }
      if (protocol.id === 'hypercore-earn') {
        Object.assign(input, {
          collateralSymbol: 'HYPE',
          loanSymbol: 'HYPE',
          debtValueUsd: 0,
          assetMint: 'hypercore:hyperliquid-l1:HYPE',
          tokenIndex: '150',
        });
      }
      if (protocol.ref === 'dolomite')
        Object.assign(input, { collateralMarketId: '1', loanMarketId: '2', accountNumber: '0' });
      if (protocol.collateralVaultRequiredForBorrow && input.action === 'borrow')
        input.collateralVaultAddress = ADDRESS;

      expect(
        TelegramScenarioInputSchema.safeParse({ scenario: 'base_lending', input }).success
      ).toBe(true);
      expect(getTelegramLendingProtocol(protocol.id)).toEqual(protocol);
      if (protocol.id === 'spark-lend-ethereum') {
        expect(
          TelegramScenarioInputSchema.safeParse({
            scenario: 'base_lending',
            input: { ...input, collateralSymbol: 'WBTC' },
          }).success
        ).toBe(false);
      }
      if (protocol.id === 'kamino-lend-main-usdc') {
        expect(
          TelegramScenarioInputSchema.safeParse({
            scenario: 'base_lending',
            input: { ...input, action: 'borrow' },
          }).success
        ).toBe(false);
        expect(
          TelegramScenarioInputSchema.safeParse({
            scenario: 'base_lending',
            input: { ...input, collateralSymbol: 'SOL' },
          }).success
        ).toBe(false);
        expect(
          TelegramScenarioInputSchema.safeParse({
            scenario: 'base_lending',
            input: { ...input, debtValueUsd: 1 },
          }).success
        ).toBe(false);
      }

      const readInput = { ...input, accountAddress: ADDRESS };
      expect(
        TelegramScenarioInputSchema.safeParse({ scenario: 'base_lending', input: readInput })
          .success
      ).toBe(supportsTelegramLendingPositionRead(protocol.id));
    }
  });

  it('keeps every reviewed perpetual venue and market bounded to its registry policy', () => {
    expect(TELEGRAM_PERP_VENUES).toHaveLength(4);
    expect(getTelegramPerpVenue('synthetix-perps-mainnet')).toBeNull();
    expect(LIGHTER_PERP_MARKET_IDS).toEqual({ BTC: 1, ETH: 0 });
    expect(PERP_CLOSED_CANDIDATES.join(' ')).toContain('Variational');
    expect(PERP_CLOSED_CANDIDATES.join(' ')).toContain('HyperCore Spot');
    expect(PERP_CLOSED_CANDIDATES.join(' ')).not.toContain('THORChain');
    expect(PERP_CLOSED_CANDIDATES.join(' ')).not.toContain('native lending');
    expect(PERP_CLOSED_CANDIDATES.join(' ')).not.toContain('xyz HIP-3');
    expect(getTelegramPerpVenue('hyperliquid-hip3-perps-mainnet')?.assets).toEqual(
      expect.arrayContaining(['AAPL', 'SP500', 'XYZ100', 'GOLD', 'SILVER', 'CL', 'BRENTOIL'])
    );

    for (const venue of TELEGRAM_PERP_VENUES) {
      expect(venue.assets.length).toBeGreaterThan(0);
      expect(getTelegramPerpVenue(venue.id)).toEqual(venue);

      for (const assetSymbol of venue.assets) {
        const input: Record<string, unknown> = {
          protocolId: venue.id,
          ...(venue.dex ? { dex: venue.dex } : {}),
          action: 'open_long',
          assetSymbol,
          marginAssetSymbol: venue.marginAssetSymbol,
          sizeUsd: 1_000,
          marginValueUsd: 500,
        };
        expect(
          TelegramScenarioInputSchema.safeParse({ scenario: 'hyperliquid_perps', input }).success
        ).toBe(true);
        expect(
          TelegramScenarioInputSchema.safeParse({
            scenario: 'hyperliquid_perps',
            input: { ...input, accountAddress: ADDRESS },
          }).success
        ).toBe(supportsTelegramPerpAccountRead(venue.id));
        expect(
          TelegramScenarioInputSchema.safeParse({
            scenario: 'hyperliquid_perps',
            input: {
              ...input,
              marginAssetSymbol: venue.marginAssetSymbol === 'USDC' ? 'USDT' : 'USDC',
            },
          }).success
        ).toBe(false);
      }
    }
  });

  it('fails closed for unknown routes and assets outside the reviewed registry', () => {
    expect(getTelegramLendingProtocol('unreviewed-lending')).toBeNull();
    expect(getTelegramPerpVenue('unreviewed-perps')).toBeNull();
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'hyperliquid_perps',
        input: {
          protocolId: 'hyperliquid-perps-mainnet',
          action: 'open_long',
          assetSymbol: 'HYPE',
          marginAssetSymbol: 'USDC',
          sizeUsd: 1_000,
          marginValueUsd: 500,
        },
      }).success
    ).toBe(true);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'hyperliquid_perps',
        input: {
          protocolId: 'hyperliquid-hip3-perps-mainnet',
          dex: 'xyz',
          action: 'open_long',
          assetSymbol: 'GOLD',
          marginAssetSymbol: 'USDC',
          sizeUsd: 1_000,
          marginValueUsd: 500,
        },
      }).success
    ).toBe(true);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'hyperliquid_perps',
        input: {
          protocolId: 'hyperliquid-hip3-perps-mainnet',
          dex: 'xyz',
          action: 'open_long',
          assetSymbol: 'UNKNOWN',
          marginAssetSymbol: 'USDC',
          sizeUsd: 1_000,
          marginValueUsd: 500,
        },
      }).success
    ).toBe(false);
  });
});
