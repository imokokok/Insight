import { SCENARIO_PAGES } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Prediction Markets — Insight Limited Beta',
  description:
    'Review venue-published market rules, lifecycle details, and available outcome quotes for supported Polymarket, Kalshi, and Hyperliquid HIP-4 profiles in limited beta.',
};

export default function PredictionMarketsSolutionPage() {
  return <MarketingContentPage content={SCENARIO_PAGES['prediction-markets']} />;
}
