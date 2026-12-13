import { SCENARIO_PAGES } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Lending Risk Assessment — Insight',
  description:
    'Review oracle-dependent collateral and debt inputs, supported protocol parameters, and projected lending-position risk.',
};

export default function LendingSolutionPage() {
  return <MarketingContentPage content={SCENARIO_PAGES.lending} />;
}
