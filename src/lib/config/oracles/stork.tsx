import { Bird } from 'lucide-react';

import { OracleProvider, Blockchain } from '@/types/oracle';

import { COMMON_TABS, createOracleConfig } from './helpers';

/** Stork's active on-chain adapters cover BNB Chain, Base, and HyperEVM. */
export const storkConfig = createOracleConfig({
  provider: OracleProvider.STORK,
  name: 'Stork',
  symbol: 'STORK',
  defaultChain: Blockchain.BASE,
  supportedChains: [Blockchain.BNB_CHAIN, Blockchain.BASE, Blockchain.HYPEREVM],
  color: '#00A7B5',
  icon: <Bird aria-label="Stork" size={40} strokeWidth={1.75} />,
  features: {
    hasPublisherAnalytics: true,
    hasPriceFeeds: true,
    hasCoreFeatures: true,
    hasRiskAssessment: true,
  },
  tabs: [COMMON_TABS.MARKET, COMMON_TABS.NETWORK, COMMON_TABS.PRICE_FEEDS, COMMON_TABS.RISK],
});
