import { render, screen } from '@testing-library/react';

import { HomePageContent } from '@/components/marketing/HomePageContent';

describe('HomePage', () => {
  it('opens with the Insight product promise and clear evidence path', () => {
    render(<HomePageContent />);

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Go beneath the price');
    expect(screen.getByText(/reveals the oracle sources/i)).toBeInTheDocument();
    expect(document.querySelector('a[href="/platform/oracle-evidence"]')).toBeInTheDocument();
    expect(document.querySelector('a[href="/platform/decision-integrity"]')).toBeInTheDocument();
  });

  it('presents platform capabilities, scenarios, and integration paths', () => {
    render(<HomePageContent />);

    expect(screen.getByRole('heading', { name: /one evidence foundation/i })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Lending' })).toBeInTheDocument();
    expect(screen.getByText('Limited Beta')).toBeInTheDocument();
    expect(document.querySelector('a[href="/developers"]')).toBeInTheDocument();
    expect(document.querySelector('a[href="/pricing"]')).toBeInTheDocument();
  });

  it('does not make a live data table the first product experience', () => {
    render(<HomePageContent />);

    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByText(/providers sampled/i)).not.toBeInTheDocument();
  });

  it('has product-led metadata', async () => {
    const { metadata } = await import('../page');

    expect(metadata.title).toMatch(/Oracle Transparency & Risk Intelligence/i);
    expect(metadata.description).toMatch(/source/i);
    expect(metadata.openGraph?.type).toBe('website');
    expect(metadata.twitter?.card).toBe('summary_large_image');
  });
});
