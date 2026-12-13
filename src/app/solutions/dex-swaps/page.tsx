import { SCENARIO_PAGES } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'DEX Swap Assessment — Insight',
  description:
    'Review source and destination price evidence, quote quality, execution thresholds, and supported route details for DEX swaps.',
};

export default function DexSwapSolutionPage() {
  return <MarketingContentPage content={SCENARIO_PAGES['dex-swaps']} />;
}
