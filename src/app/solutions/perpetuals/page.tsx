import { SCENARIO_PAGES } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Perpetuals Risk Assessment — Insight',
  description:
    'Assess supported perpetual-market inputs, declared leverage, and venue-specific order context before an application acts.',
};

export default function PerpetualsSolutionPage() {
  return <MarketingContentPage content={SCENARIO_PAGES.perpetuals} />;
}
