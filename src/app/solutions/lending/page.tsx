import { SCENARIO_PAGES } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Lending Risk Assessment — Insight',
  description:
    'Review collateral and debt price evidence, supported market parameters, and the proposed change to a lending position.',
};

export default function LendingSolutionPage() {
  return <MarketingContentPage content={SCENARIO_PAGES.lending} />;
}
