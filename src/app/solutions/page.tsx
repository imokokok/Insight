import { SOLUTIONS_PAGE } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Use Cases — Insight Oracle Risk Intelligence',
  description:
    'Explore Insight assessment workflows for lending, perpetuals, DEX swaps, and limited-beta prediction markets.',
};

export default function SolutionsPage() {
  return <MarketingContentPage content={SOLUTIONS_PAGE} />;
}
