import { HomePageContent } from '@/components/marketing/HomePageContent';

import type { Metadata } from 'next';

const socialImage = {
  url: '/insight-social-card.png',
  width: 1200,
  height: 630,
  alt: 'Insight — Oracle Evidence and Risk Context for DeFi',
};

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
    images: [socialImage],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Insight — Oracle Evidence and Risk Context for DeFi',
    description:
      'Review oracle evidence and risk context for lending, trading, and market decisions.',
    images: [socialImage.url],
  },
};

// Keep the marketing homepage static. Interactive price and risk tools load
// their own bounded data when a visitor chooses to open them.
export const revalidate = 3600;

export default function HomePage() {
  return <HomePageContent />;
}
