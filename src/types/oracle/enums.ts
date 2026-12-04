export enum OracleProvider {
  CHAINLINK = 'chainlink',
  PYTH = 'pyth',
  STORK = 'stork',
  CHRONICLE = 'chronicle',
  API3 = 'api3',
  REDSTONE = 'redstone',
  DIA = 'dia',
  WINKLINK = 'winklink',
  SUPRA = 'supra',
  TWAP = 'twap',
  REFLECTOR = 'reflector',
  FLARE = 'flare',
  BAND = 'band',
}

export enum Blockchain {
  ETHEREUM = 'ethereum',
  ARBITRUM = 'arbitrum',
  OPTIMISM = 'optimism',
  POLYGON = 'polygon',
  SOLANA = 'solana',
  AVALANCHE = 'avalanche',
  FANTOM = 'fantom',
  CRONOS = 'cronos',
  JUNO = 'juno',
  COSMOS = 'cosmos',
  OSMOSIS = 'osmosis',
  BNB_CHAIN = 'bnb-chain',
  BASE = 'base',
  SCROLL = 'scroll',
  ZKSYNC = 'zksync',
  APTOS = 'aptos',
  SUI = 'sui',
  GNOSIS = 'gnosis',
  MANTLE = 'mantle',
  LINEA = 'linea',
  CELESTIA = 'celestia',
  INJECTIVE = 'injective',
  SEI = 'sei',
  TRON = 'tron',
  TON = 'ton',
  NEAR = 'near',
  AURORA = 'aurora',
  CELO = 'celo',
  STARKNET = 'starknet',
  BLAST = 'blast',
  CARDANO = 'cardano',
  POLKADOT = 'polkadot',
  KAVA = 'kava',
  MOONBEAM = 'moonbeam',
  MOONRIVER = 'moonriver',
  METIS = 'metis',
  STARKEX = 'starkex',
  STELLAR = 'stellar',
  FLARE = 'flare',
  SUPRA_CHAIN = 'supra-chain',
  BANDCHAIN = 'bandchain',
  /** Legacy key retained only to decode historical observations. */
  MONAD = 'monad',
  HYPEREVM = 'hyperevm',
}

export const ORACLE_PROVIDER_VALUES: readonly OracleProvider[] = Object.values(OracleProvider);

/**
 * Chains accepted by current product inputs. Keep the legacy Monad enum for
 * decoding archived observations, but do not expose it as a supported chain.
 */
export const BLOCKCHAIN_VALUES: readonly Blockchain[] = Object.values(Blockchain).filter(
  (chain) => chain !== Blockchain.MONAD
);
