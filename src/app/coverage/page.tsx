import { CoverageEvidencePage } from '@/components/marketing/CoverageEvidencePage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Coverage and Evidence — Insight',
  description:
    'Explore Insight’s public oracle feed registry, inspect registry-only evidence for an asset and chain, and understand what a result does and does not establish.',
};

export default function CoveragePage() {
  return <CoverageEvidencePage />;
}
