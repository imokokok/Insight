import { PLATFORM_PAGE } from '@/components/marketing/content';
import { MarketingContentPage } from '@/components/marketing/MarketingContentPage';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Insight Platform — Oracle Evidence and Decision Integrity',
  description:
    'Explore Insight’s shared evidence foundation for oracle transparency, risk intelligence, decision-input assessment, and supported verification.',
};

export default function PlatformPage() {
  return <MarketingContentPage content={PLATFORM_PAGE} />;
}
