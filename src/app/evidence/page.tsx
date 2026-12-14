import { EvidencePage } from '@/components/marketing/EvidencePage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Assessment Examples & Independent Receipt Verification — Insight',
  description:
    'Explore a fixed lending assessment fixture and independently verify a separate public signed receipt sample.',
};

export default function EvidenceRoute() {
  return <EvidencePage />;
}
