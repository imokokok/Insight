import { SCENARIO_PAGES } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'DEX Swap Assessment — Insight',
  description:
    'Review both token price observations, supported quote and route details, and caller-set thresholds for a proposed DEX swap.',
};

export default function DexSwapSolutionPage() {
  return <MarketingContentPage content={SCENARIO_PAGES['dex-swaps']} />;
}
