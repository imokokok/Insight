import { SCENARIO_PAGES } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Prediction Markets — Insight Limited Beta',
  description:
    'Explore Insight’s limited-beta, venue-specific market-structure and quote checks for supported prediction-market profiles.',
};

export default function PredictionMarketsSolutionPage() {
  return <MarketingContentPage content={SCENARIO_PAGES['prediction-markets']} />;
}
