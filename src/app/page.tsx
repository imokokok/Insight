import { HomePageContent } from '@/components/marketing/HomePageContent';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Insight — Oracle Transparency & Risk Intelligence for DeFi',
  description:
    'Insight reveals the oracle sources behind a price, their agreement and freshness, then turns that evidence into an explainable assessment before a person or agent acts.',
  keywords: [
    'oracle transparency',
    'oracle risk intelligence',
    'decision-input integrity',
    'DeFi risk assessment',
    'oracle evidence',
    'onchain agents',
  ],
  openGraph: {
    title: 'Insight — Oracle Transparency & Risk Intelligence for DeFi',
    description:
      'Inspect the oracle evidence behind a price and assess the inputs behind an onchain decision.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Insight — Oracle Transparency & Risk Intelligence for DeFi',
    description:
      'Inspect the oracle evidence behind a price and assess the inputs behind an onchain decision.',
  },
};

// Keep the marketing homepage static. Interactive price and risk tools load
// their own bounded data when a visitor chooses to open them.
export const revalidate = 3600;

export default function HomePage() {
  return <HomePageContent />;
}
