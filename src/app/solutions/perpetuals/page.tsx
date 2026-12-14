import { SCENARIO_PAGES } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Perpetual Guard and Order Checks — Insight',
  description:
    'See how Insight checks underlying and margin oracle legs, declared leverage, market caps, and supported perpetual order context.',
};

export default function PerpetualsSolutionPage() {
  return <MarketingContentPage content={SCENARIO_PAGES.perpetuals} />;
}
