import { DECISION_INTEGRITY_PAGE } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Decision Integrity — Insight',
  description:
    'Assess the oracle evidence and reviewed scenario checks behind a proposed onchain action before your application decides whether to act.',
};

export default function DecisionIntegrityOverviewPage() {
  return <MarketingContentPage content={DECISION_INTEGRITY_PAGE} />;
}
