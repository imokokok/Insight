import {
  Shield,
  Activity,
  Flame,
  Globe,
  Gamepad2,
  Hexagon,
  LayoutDashboard,
  BarChart3,
  Sun,
  Waves,
  Radio,
  Search,
  GitCompare,
  Settings,
  FileText,
  Radar,
} from 'lucide-react';

import { providerNames, chainNames, symbols } from '@/lib/constants';
import { PRICE_ORACLE_ORDER } from '@/lib/oracles/metadata';
import { OracleProvider, Blockchain, BLOCKCHAIN_VALUES } from '@/types/oracle';

import { type SearchResult, type SearchResultType } from './types';

import type { LucideIcon } from 'lucide-react';

// Oracle icons mapping
const oracleIcons: Partial<Record<OracleProvider, LucideIcon>> = {
  [OracleProvider.CHAINLINK]: Shield,
  [OracleProvider.PYTH]: Radio,
  [OracleProvider.STORK]: Radio,
  [OracleProvider.CHRONICLE]: Radio,
  [OracleProvider.API3]: Activity,
  [OracleProvider.REDSTONE]: Flame,
  [OracleProvider.DIA]: Globe,
  [OracleProvider.WINKLINK]: Gamepad2,
  [OracleProvider.SUPRA]: Hexagon,
  [OracleProvider.TWAP]: LayoutDashboard,
  [OracleProvider.REFLECTOR]: BarChart3,
  [OracleProvider.FLARE]: Sun,
  [OracleProvider.BAND]: Waves,
};

// Oracle descriptions mapping
const oracleDescriptions: Partial<Record<OracleProvider, string>> = {
  [OracleProvider.CHAINLINK]: 'Decentralized oracle network providing reliable price feeds',
  [OracleProvider.PYTH]:
    'On-chain Pyth Core price feeds on Solana and HyperEVM with publish-time and confidence evidence',
  [OracleProvider.STORK]:
    'Stork pushed feeds on BNB, Base, and HyperEVM with fixed-point value and timestamp evidence',
  [OracleProvider.API3]: 'First-party oracle solution with Airnode technology',
  [OracleProvider.REDSTONE]: 'Innovative oracle with on-chain data streaming',
  [OracleProvider.DIA]: 'Open-source oracle for financial data',
  [OracleProvider.WINKLINK]: 'TRON ecosystem oracle for price data',
  [OracleProvider.SUPRA]: 'Supra DORA data feeds',
  [OracleProvider.TWAP]: 'Time-weighted average price oracle for DeFi',
  [OracleProvider.REFLECTOR]: 'Stellar-based oracle with multi-signature consensus',
  [OracleProvider.FLARE]: 'Native FTSO oracle on Flare Network with decentralized price feeds',
  [OracleProvider.BAND]: 'BandChain v3 weighted-median price streams with source timestamps',
};

// Generate oracle search results
// Note: Oracle detail pages have been removed, links now point to cross-oracle comparison
function getOracleSearchResults(): SearchResult[] {
  return PRICE_ORACLE_ORDER.flatMap((provider) => {
    const icon = oracleIcons[provider];
    const description = oracleDescriptions[provider];
    if (!icon || !description) return [];
    return [
      {
        id: `oracle-${provider}`,
        title: providerNames[provider],
        description,
        type: 'oracle' as SearchResultType,
        href: `/price-insight`,
        icon,
        keywords: [provider.toLowerCase(), providerNames[provider].toLowerCase(), 'oracle'],
        priority: 10,
      },
    ];
  });
}

// Blockchain icons mapping
const blockchainIcons: Record<Blockchain, string> = {
  [Blockchain.ETHEREUM]: '/logos/cryptos/eth.svg',
  [Blockchain.ARBITRUM]: '/logos/cryptos/arb.svg',
  [Blockchain.OPTIMISM]: '/logos/cryptos/op.svg',
  [Blockchain.POLYGON]: '/logos/cryptos/matic.svg',
  [Blockchain.SOLANA]: '/logos/cryptos/sol.svg',
  [Blockchain.AVALANCHE]: '/logos/cryptos/avax.svg',
  [Blockchain.FANTOM]: '/logos/cryptos/ftm.svg',
  [Blockchain.CRONOS]: '',
  [Blockchain.JUNO]: '',
  [Blockchain.COSMOS]: '/logos/cryptos/atom.svg',
  [Blockchain.OSMOSIS]: '',
  [Blockchain.BNB_CHAIN]: '',
  [Blockchain.BASE]: '',
  [Blockchain.SCROLL]: '',
  [Blockchain.ZKSYNC]: '',
  [Blockchain.APTOS]: '',
  [Blockchain.SUI]: '',
  [Blockchain.GNOSIS]: '',
  [Blockchain.MANTLE]: '',
  [Blockchain.LINEA]: '',
  [Blockchain.CELESTIA]: '',
  [Blockchain.INJECTIVE]: '',
  [Blockchain.SEI]: '',
  [Blockchain.TRON]: '',
  [Blockchain.TON]: '',
  [Blockchain.NEAR]: '/logos/cryptos/near.svg',
  [Blockchain.AURORA]: '',
  [Blockchain.CELO]: '',
  [Blockchain.STARKNET]: '',
  [Blockchain.BLAST]: '',
  [Blockchain.CARDANO]: '',
  [Blockchain.POLKADOT]: '',
  [Blockchain.KAVA]: '',
  [Blockchain.MOONBEAM]: '',
  [Blockchain.MOONRIVER]: '',
  [Blockchain.METIS]: '',
  [Blockchain.STARKEX]: '',
  [Blockchain.STELLAR]: '',
  [Blockchain.FLARE]: '',
  [Blockchain.SUPRA_CHAIN]: '',
  [Blockchain.BANDCHAIN]: '/logos/oracles/band.svg',
  [Blockchain.MONAD]: '',
  [Blockchain.HYPEREVM]: '',
};

// Generate blockchain search results
function getBlockchainSearchResults(): SearchResult[] {
  return BLOCKCHAIN_VALUES.map((chain) => ({
    id: `blockchain-${chain}`,
    title: chainNames[chain],
    description: `Price data on ${chainNames[chain]}`,
    type: 'blockchain' as SearchResultType,
    href: `/price-insight?chain=${chain.toLowerCase()}`,
    iconUrl: blockchainIcons[chain] || undefined,
    icon: Globe,
    keywords: [chain.toLowerCase(), chainNames[chain].toLowerCase(), 'blockchain'],
    priority: 8,
  }));
}

// Generate trading pair search results
function getPairSearchResults(): SearchResult[] {
  return symbols.map((symbol) => ({
    id: `pair-${symbol}`,
    title: `${symbol}/USD`,
    description: 'Current price feed data',
    type: 'pair' as SearchResultType,
    href: `/price-insight?stage=observe&symbol=${symbol}`,
    keywords: [symbol.toLowerCase(), 'price', 'price feed'],
    priority: 9,
  }));
}

// Page search results
function getPageSearchResults(): SearchResult[] {
  return [
    {
      id: 'page-home',
      title: 'Home',
      description: 'Dashboard overview and quick access',
      type: 'page',
      href: `/`,
      icon: LayoutDashboard,
      keywords: ['home', 'dashboard'],
      priority: 10,
    },
    {
      id: 'page-oracle-evidence',
      title: 'Oracle Evidence',
      description: 'Inspect a current source record with verification context',
      type: 'page',
      href: `/price-insight?stage=observe`,
      icon: Search,
      keywords: ['price', 'query', 'source', 'evidence'],
      priority: 9,
    },
    {
      id: 'page-decision-integrity',
      title: 'Decision Integrity',
      description:
        'Check the integrity of the oracle inputs a decision would trust: pre-trade assessment and the evidence boundary',
      type: 'page',
      href: '/decision-integrity',
      icon: Shield,
      keywords: [
        'decision integrity',
        'decision-input integrity',
        'input integrity',
        'pre-trade',
        'pre trade',
        'assessment',
        'agent safety',
      ],
      priority: 9,
    },
    {
      id: 'page-price-insight',
      title: 'Compare & Assess',
      description: 'Compare oracle prices across providers and chains, then assess the risk',
      type: 'page',
      href: `/price-insight?stage=compare`,
      icon: GitCompare,
      keywords: ['price insight', 'comparison', 'cross oracle', 'cross chain', 'risk'],
      priority: 8,
    },
    {
      id: 'page-risk-intelligence',
      title: 'Risk Intelligence',
      description:
        'Explore source comparison, position stress, peg risk, and oracle monitoring tools',
      type: 'page',
      href: '/risk-intelligence',
      icon: Radar,
      keywords: ['risk', 'position stress', 'peg risk', 'oracle risk', 'liquidation'],
      priority: 8,
    },
    {
      id: 'page-developers',
      title: 'Developers',
      description: 'Explore REST API, AI / MCP, Guard SDK, and developer documentation',
      type: 'page',
      href: '/developers',
      icon: Settings,
      keywords: ['build', 'api', 'mcp', 'sdk', 'integration', 'developer'],
      priority: 7,
    },

    {
      id: 'page-settings',
      title: 'Settings',
      description: 'Configure application preferences',
      type: 'page',
      href: `/settings`,
      icon: Settings,
      keywords: ['settings'],
      priority: 6,
    },
  ];
}

// Feature search results
function getFeatureSearchResults(): SearchResult[] {
  return [
    {
      id: 'feature-comparison',
      title: 'Price Comparison',
      description: 'Compare prices across different oracle providers',
      type: 'feature',
      href: `/price-insight`,
      icon: GitCompare,
      keywords: ['comparison', 'compare'],
      priority: 8,
    },

    {
      id: 'feature-charts',
      title: 'Price Charts',
      description: 'Visualize price trends and historical data',
      type: 'feature',
      href: `/price-insight?stage=observe`,
      icon: BarChart3,
      keywords: ['chart', 'graph'],
      priority: 7,
    },
  ];
}

// Documentation search results
function getDocumentationSearchResults(): SearchResult[] {
  return [
    {
      id: 'doc-docs',
      title: 'Documentation',
      description: 'Guides, API reference, and technical documentation',
      type: 'documentation',
      href: '/docs',
      icon: FileText,
      keywords: ['api', 'reference', 'docs', 'documentation'],
      priority: 5,
    },
  ];
}

// Get all searchable items
export function getAllSearchResults(): SearchResult[] {
  return [
    ...getOracleSearchResults(),
    ...getBlockchainSearchResults(),
    ...getPairSearchResults(),
    ...getPageSearchResults(),
    ...getFeatureSearchResults(),
    ...getDocumentationSearchResults(),
  ];
}

// Group labels
export const searchGroupLabels: Record<SearchResultType, string> = {
  oracle: 'Oracles',
  pair: 'Pairs',
  blockchain: 'Blockchains',
  page: 'Pages',
  feature: 'Features',
  documentation: 'Documentation',
};
