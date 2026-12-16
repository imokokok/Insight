import { SCENARIO_PAGES } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Lending Guard and Position Checks — Insight',
  description:
    'See how Insight separately checks collateral and loan oracle evidence, selected market parameters, and caller-declared post-action lending values.',
};

export default function LendingSolutionPage() {
  return <MarketingContentPage content={SCENARIO_PAGES.lending} />;
}
