import { resolveFeed } from '@/lib/oracles/utils/dynamicFeedResolver';

import { ETHEREUM_TOKEN_ADDRESSES } from './ethereumTokenAddresses';

export interface DIAAssetConfig {
  symbol: string;
  blockchain: string;
  address: string;
  decimals?: number;
}

export const DIA_ASSET_MAPPING: Record<string, DIAAssetConfig> = {
  BTC: {
    symbol: 'BTC',
    blockchain: 'Bitcoin',
    address: '0x0000000000000000000000000000000000000000',
  },
  ETH: {
    symbol: 'ETH',
    blockchain: 'Ethereum',
    address: '0x0000000000000000000000000000000000000000',
  },
  WETH: {
    symbol: 'WETH',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.WETH,
  },
  WBTC: {
    symbol: 'WBTC',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.WBTC,
  },
  USDC: {
    symbol: 'USDC',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.USDC,
  },
  USDT: {
    symbol: 'USDT',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.USDT,
  },
  DAI: {
    symbol: 'DAI',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.DAI,
  },
  LINK: {
    symbol: 'LINK',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.LINK,
  },
  UNI: {
    symbol: 'UNI',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.UNI,
  },
  AAVE: {
    symbol: 'AAVE',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.AAVE,
  },
  MKR: {
    symbol: 'MKR',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.MKR,
  },
  COMP: {
    symbol: 'COMP',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.COMP,
  },
  SNX: {
    symbol: 'SNX',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.SNX,
  },
  CRV: {
    symbol: 'CRV',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.CRV,
  },
  SUSHI: {
    symbol: 'SUSHI',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.SUSHI,
  },
  YFI: {
    symbol: 'YFI',
    blockchain: 'Ethereum',
    address: '0x0bc529c00C6401aEF6D220BE8C6Ea1667F6Ad93e',
  },
  '1INCH': {
    symbol: '1INCH',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES['1INCH'],
  },
  BAL: {
    symbol: 'BAL',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.BAL,
  },
  LDO: {
    symbol: 'LDO',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.LDO,
  },
  GMX: {
    symbol: 'GMX',
    blockchain: 'Arbitrum',
    address: '0xfc5A1A6EB076a2C7aD06eD22C90d7E710E35ad0a',
  },
  DYDX: {
    symbol: 'DYDX',
    blockchain: 'Ethereum',
    address: '0x92D6C1e31e14520e676a687F0a93788B716BEff5',
  },
  BNB: {
    symbol: 'BNB',
    blockchain: 'BinanceSmartChain',
    address: '0x0000000000000000000000000000000000000000',
  },
  SOL: {
    symbol: 'SOL',
    blockchain: 'Solana',
    address: '0x0000000000000000000000000000000000000000',
  },
  MATIC: {
    symbol: 'MATIC',
    blockchain: 'Polygon',
    address: '0x0000000000000000000000000000000000001010',
  },
  AVAX: {
    symbol: 'AVAX',
    blockchain: 'Avalanche',
    address: '0x0000000000000000000000000000000000000000',
  },
  ARB: {
    symbol: 'ARB',
    blockchain: 'Ethereum',
    address: '0xB50721BCf8d664c30412Cfbc6cf7a15145234ad1',
  },
  OP: {
    symbol: 'OP',
    blockchain: 'Optimism',
    address: '0x4200000000000000000000000000000000000042',
  },
  ATOM: {
    symbol: 'ATOM',
    blockchain: 'Cosmos',
    address: '0x0000000000000000000000000000000000000000',
  },
  DOT: {
    symbol: 'DOT',
    blockchain: 'Polkadot',
    address: '0x0000000000000000000000000000000000000000',
  },
  ADA: {
    symbol: 'ADA',
    blockchain: 'Cardano',
    address: '0x0000000000000000000000000000000000000000',
  },
  LTC: {
    symbol: 'LTC',
    blockchain: 'Litecoin',
    address: '0x0000000000000000000000000000000000000000',
  },
  BCH: {
    symbol: 'BCH',
    blockchain: 'BitcoinCash',
    address: '0x0000000000000000000000000000000000000000',
  },
  ETC: {
    symbol: 'ETC',
    blockchain: 'EthereumClassic',
    address: '0x0000000000000000000000000000000000000000',
  },
  XLM: {
    symbol: 'XLM',
    blockchain: 'Stellar',
    address: '0x0000000000000000000000000000000000000000',
  },
  FIL: {
    symbol: 'FIL',
    blockchain: 'Filecoin',
    address: '0x0000000000000000000000000000000000000000',
  },
  NEAR: {
    symbol: 'NEAR',
    blockchain: 'NEAR',
    address: '0x0000000000000000000000000000000000000000',
  },
  FRAX: {
    symbol: 'FRAX',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.FRAX,
  },
  BUSD: {
    symbol: 'BUSD',
    blockchain: 'Ethereum',
    address: '0x4Fabb145d64652a948d72533023f6E7A623C7C53',
  },
  STETH: {
    symbol: 'STETH',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.STETH,
  },
  // ─── Cross-provider validation set: pinned DIA quotations (2026-12-23) ───
  // Assets whose reserve-plan coverage needs a third independent provider.
  // Each (blockchain, address) pair was verified against DIA's exact
  // assetQuotation endpoint (symbol, chain, contract and freshness) before
  // inclusion; the collector still re-validates identity and 900s freshness on
  // every run. AERO quotes on Base, ASTER on BNB Smart Chain, and JitoSOL /
  // mSOL on Solana, so their pinned chain must stay in sync with the
  // DIA_BLOCKCHAIN_CHAIN_ID map in the forward-only collector.
  WSTETH: {
    symbol: 'WSTETH',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.WSTETH,
  },
  CBETH: {
    symbol: 'CBETH',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.CBETH,
  },
  RETH: {
    symbol: 'RETH',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.RETH,
  },
  WEETH: {
    symbol: 'WEETH',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.WEETH,
  },
  RSETH: {
    symbol: 'RSETH',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.RSETH,
  },
  EZETH: {
    symbol: 'EZETH',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.EZETH,
  },
  CBBTC: {
    symbol: 'CBBTC',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.CBBTC,
  },
  LBTC: {
    symbol: 'LBTC',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.LBTC,
  },
  KBTC: {
    symbol: 'KBTC',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.KBTC,
  },
  USDE: {
    symbol: 'USDE',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.USDE,
  },
  USDS: {
    symbol: 'USDS',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.USDS,
  },
  PYUSD: {
    symbol: 'PYUSD',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.PYUSD,
  },
  GHO: {
    symbol: 'GHO',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.GHO,
  },
  EURC: {
    symbol: 'EURC',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.EURC,
  },
  USDG: {
    symbol: 'USDG',
    blockchain: 'Ethereum',
    address: ETHEREUM_TOKEN_ADDRESSES.USDG,
  },
  AERO: {
    symbol: 'AERO',
    blockchain: 'Base',
    address: '0x940181a94A35A4569E4529A3CDfB74e38FD98631',
  },
  ASTER: {
    symbol: 'ASTER',
    blockchain: 'BinanceSmartChain',
    address: '0x000Ae314E2A2172a039B26378814C252734f556A',
  },
  JITOSOL: {
    symbol: 'JITOSOL',
    blockchain: 'Solana',
    address: 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn',
  },
  MSOL: {
    symbol: 'MSOL',
    blockchain: 'Solana',
    address: 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',
  },
  // ─── Raul canary set: verified DIA asset identifiers (2026-08-18) ────────
  // These four were empirically confirmed against DIA's API to resolve to the
  // CORRECT asset (no symbol-mapping collision) with 0% price spread across
  // repeated pulls. Pinning the (blockchain, address) routes getAssetPrice to
  // the precise `assetQuotation/{blockchain}/{address}` endpoint instead of the
  // collision-prone `/quotation/{symbol}` fallback, eliminating the class of
  // bug that previously made DIA flap ICP to an ETH-price match.
  //   HYPE / ICP are native L1 tokens (no ERC-20), so their DIA address is the
  //   chain-native identifier DIA indexes them under — NOT an Ethereum contract.
  HYPE: {
    symbol: 'HYPE',
    blockchain: 'Hyperliquid',
    address: '0x0d01dc56dcaaca66ad901c959b4011ec',
  },
  ICP: {
    symbol: 'ICP',
    blockchain: 'InternetComputer',
    address: 'ryjl3-tyaaa-aaaaa-aaaba-cai',
  },
  VVV: {
    symbol: 'VVV',
    blockchain: 'Base',
    address: '0xacfE6019Ed1A7Dc6f7B508C02d1b04ec88cC21bf',
  },
  STG: {
    symbol: 'STG',
    blockchain: 'Ethereum',
    address: '0xAf5191B0De278C7286d6C7CC6ab6BB8A73bA2Cd6',
  },
};

export async function getDIAAssetConfigAsync(symbol: string): Promise<DIAAssetConfig | null> {
  const upperSymbol = symbol.toUpperCase();

  // Database-first: prefer the DB value so feed-discovery updates take effect.
  try {
    const feed = await resolveFeed('dia', upperSymbol, 0);
    if (feed) {
      const metadata = feed.metadata as Record<string, unknown> | null;
      return {
        symbol: upperSymbol,
        blockchain: (metadata?.blockchain as string) || '',
        address: feed.address,
        decimals: feed.decimals || undefined,
      };
    }
  } catch {
    // Database lookup failed, fall through to hardcoded
  }

  // Hardcoded fallback when database is unavailable or has no entry.
  const hardcoded = DIA_ASSET_MAPPING[upperSymbol];
  if (hardcoded) {
    return hardcoded;
  }

  return null;
}
