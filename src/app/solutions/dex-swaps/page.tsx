import { SCENARIO_PAGES } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'DEX Swap Guard from Quote to Fill — Insight',
  description:
    'See how a reviewed DEX swap route is checked against both asset prices, quote freshness, slippage, price impact, TWAP deviation, and exact call data.',
};

export default function DexSwapSolutionPage() {
  return <MarketingContentPage content={SCENARIO_PAGES['dex-swaps']} />;
}
