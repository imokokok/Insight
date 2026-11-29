import { PolymarketEventExplorer } from './PolymarketEventExplorer';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Polymarket Event Explorer — Insight',
  description:
    'Browse Polymarket events and inspect their binary child markets, rules, prices, and liquidity.',
  robots: { index: false, follow: false },
};

export default function PolymarketMarketsPage() {
  return <PolymarketEventExplorer />;
}
