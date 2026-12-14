import { SCENARIO_PAGES } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Perpetuals Risk Assessment — Insight',
  description:
    'Review underlying and margin prices, caller-declared leverage, and supported order details before your application acts.',
};

export default function PerpetualsSolutionPage() {
  return <MarketingContentPage content={SCENARIO_PAGES.perpetuals} />;
}
