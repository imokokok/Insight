import { TRUST_PAGE } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Trust, Methodology and Evidence Verification — Insight',
  description:
    'Understand Insight assessment scope, source evidence, supported signatures, independent verification, and claim boundaries.',
};

export default function TrustPage() {
  return <MarketingContentPage content={TRUST_PAGE} />;
}
