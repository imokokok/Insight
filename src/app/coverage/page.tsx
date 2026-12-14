import { CoverageEvidencePage } from '@/components/marketing/CoverageEvidencePage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Scenario Coverage Explorer — Insight',
  description:
    'Search Insight’s public feed registry and compare reviewed protocol and market profiles across four assessment scenarios.',
};

export default function CoveragePage() {
  return <CoverageEvidencePage />;
}
