import { SOLUTIONS_PAGE } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Solutions — Insight Oracle and DeFi Risk Intelligence',
  description:
    'See how Insight reviews oracle evidence and supported risk context for lending, perpetuals, DEX swaps, and limited-beta prediction markets.',
};

export default function SolutionsPage() {
  return <MarketingContentPage content={SOLUTIONS_PAGE} />;
}
