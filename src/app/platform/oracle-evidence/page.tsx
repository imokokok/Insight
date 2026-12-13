import { ORACLE_EVIDENCE_PAGE } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Oracle Evidence — Insight',
  description:
    'Inspect oracle source coverage, freshness, agreement, divergence, and the observations behind a price.',
};

export default function OracleEvidencePage() {
  return <MarketingContentPage content={ORACLE_EVIDENCE_PAGE} />;
}
