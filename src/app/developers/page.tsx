import { DEVELOPERS_PAGE } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Developers — Build with Insight',
  description:
    'Integrate Insight oracle evidence and decision assessments through REST APIs, AI / MCP, Guard SDK, or agent-specific guidance.',
};

export default function DevelopersPage() {
  return <MarketingContentPage content={DEVELOPERS_PAGE} />;
}
