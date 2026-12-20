import { HomePageContent } from '@/components/marketing/HomePageContent';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Insight — Oracle Evidence and Risk Context for DeFi',
  description:
    'Insight makes oracle evidence and risk context easier to inspect, then helps DeFi teams review the inputs behind lending, trading, and market decisions.',
  keywords: [
    'oracle evidence',
    'oracle transparency',
    'DeFi risk intelligence',
    'decision-input integrity',
    'DeFi risk assessment',
    'oracle evidence',
    'onchain agents',
  ],
  openGraph: {
    title: 'Insight — Oracle Evidence and Risk Context for DeFi',
    description:
      'Review oracle evidence and risk context for lending, trading, and market decisions.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Insight — Oracle Evidence and Risk Context for DeFi',
    description:
      'Review oracle evidence and risk context for lending, trading, and market decisions.',
  },
};

// Keep the marketing homepage static. Interactive price and risk tools load
// their own bounded data when a visitor chooses to open them.
export const revalidate = 3600;

export default function HomePage() {
  return <HomePageContent />;
}
