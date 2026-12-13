import { RISK_INTELLIGENCE_PAGE } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Risk Intelligence — Insight',
  description:
    'Choose a focused Insight analysis for oracle divergence, position stress, peg risk, provider context, or reports.',
};

export default function RiskIntelligenceOverviewPage() {
  return <MarketingContentPage content={RISK_INTELLIGENCE_PAGE} />;
}
