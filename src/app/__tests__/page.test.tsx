import { render, screen } from '@testing-library/react';

import { HomePageContent } from '@/components/marketing/HomePageContent';

describe('HomePage', () => {
  it('opens with the Insight product promise and clear evidence path', () => {
    render(<HomePageContent />);

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Go beneath the price');
    expect(
      screen.getByText(/makes oracle evidence and risk context easier to inspect/i)
    ).toBeInTheDocument();
    expect(screen.queryByText(/Telegram Bot/i)).not.toBeInTheDocument();
    expect(document.querySelector('a[href="https://t.me/InsightMarketCheckBot"]')).toBeNull();
    expect(document.querySelector('a[href="/solutions"]')).toBeInTheDocument();
  });

  it('presents Insight capabilities, scenarios, and integration paths', () => {
    render(<HomePageContent />);

    expect(
      screen.getByRole('heading', { name: /evidence, risk, and decision context/i })
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Lending' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Perpetuals' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'DEX swaps' })).toBeInTheDocument();
    expect(document.querySelector('a[href="/developers"]')).toBeInTheDocument();
    expect(document.querySelector('a[href="/pricing"]')).toBeInTheDocument();
    expect(document.querySelector('a[href^="/platform"]')).not.toBeInTheDocument();
  });

  it('does not make a live data table the first product experience', () => {
    render(<HomePageContent />);

    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByText(/providers sampled/i)).not.toBeInTheDocument();
  });

  it('has product-led metadata', async () => {
    const { metadata } = await import('../page');

    expect(metadata.title).toMatch(/Oracle Evidence and Risk Context/i);
    expect(metadata.description).toMatch(/oracle evidence/i);
    expect(metadata.openGraph?.type).toBe('website');
    expect(metadata.twitter?.card).toBe('summary_large_image');
  });
});
