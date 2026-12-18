import { SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID } from '../../perps/synthetixMainnetConstants';
import { TelegramScenarioInputSchema } from '../scenario-assessment';
import {
  getTelegramLendingProtocol,
  getTelegramPerpVenue,
  supportsTelegramLendingPositionRead,
  supportsTelegramPerpAccountRead,
  TELEGRAM_LENDING_CHAINS,
  TELEGRAM_LENDING_PROTOCOLS,
  TELEGRAM_PERP_VENUES,
} from '../scenario-capabilities';

const ADDRESS = `0x${'1'.repeat(40)}`;
const BYTES32 = `0x${'2'.repeat(64)}`;

describe('Telegram scenario capability registry', () => {
  it('keeps every reviewed lending option parseable with its required market reference', () => {
    expect(TELEGRAM_LENDING_PROTOCOLS).toHaveLength(23);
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

    for (const venue of TELEGRAM_PERP_VENUES) {
      if (venue.id === SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID) {
        expect(venue.assets).toEqual([]);
        const dynamicMarketInput = {
          protocolId: venue.id,
          action: 'open_long',
          assetSymbol: '1000PEPE',
          marginAssetSymbol: venue.marginAssetSymbol,
          sizeUsd: 1_000,
          marginValueUsd: 500,
        };
        expect(
          TelegramScenarioInputSchema.safeParse({
            scenario: 'hyperliquid_perps',
            input: dynamicMarketInput,
          }).success
        ).toBe(true);
        expect(
          TelegramScenarioInputSchema.safeParse({
            scenario: 'hyperliquid_perps',
            input: { ...dynamicMarketInput, marginAssetSymbol: 'USDC' },
          }).success
        ).toBe(false);
        expect(getTelegramPerpVenue(venue.id)).toEqual(venue);
        continue;
      }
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
    ).toBe(false);
  });
});
