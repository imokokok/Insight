import { EvidencePage } from '@/components/marketing/EvidencePage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Assessment Evidence and Receipt Verification — Insight',
  description:
    'Inspect a representative Insight assessment, understand its evidence boundaries, and verify a signed receipt.',
};

export default function EvidenceRoute() {
  return <EvidencePage />;
}
