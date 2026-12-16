import { SCENARIO_PAGES } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Prediction Markets — Insight Limited Beta',
  description:
    'Inspect supported Polymarket, Kalshi, and Hyperliquid HIP-4 market rules, lifecycle, outcome quotes, and timing in a venue-specific limited beta.',
};

export default function PredictionMarketsSolutionPage() {
  return <MarketingContentPage content={SCENARIO_PAGES['prediction-markets']} />;
}
