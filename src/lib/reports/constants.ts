import { getSupportedOracleProviders } from '@/lib/oracles/factory';
import type { OracleProvider } from '@/types/oracle';

export const REPORT_ASSETS = [
  // Major crypto
  'BTC',
  'ETH',
  'SOL',
  'BNB',
  'XRP',
  'ADA',
  'DOGE',
  'LINK',
  // Stablecoins (depeg risk)
  'USDC',
  'USDT',
  'DAI',
  // Wrapped / liquid-staking assets (peg risk)
  'WBTC',
  'CBBTC',
  'TBTC',
  'STETH',
  'WSTETH',
  'CBETH',
  // Major DeFi collateral/borrow assets (liquidation risk)
  'AAVE',
  'UNI',
  'CRV',
  'COMP',
  'MKR',
  'SNX',
] as const;

// The collector constructs each client before checking the feed registry.
// Keep enum members without a factory constructor out of the collection loop.
export const REPORT_PROVIDERS: OracleProvider[] = getSupportedOracleProviders();
