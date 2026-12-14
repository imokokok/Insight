import { usePathname } from 'next/navigation';

import { render, screen } from '@testing-library/react';

import { INSIGHT_TELEGRAM_BOT_URL } from '@/lib/telegram/botLink';

import Footer from '../Footer';

jest.mock('next/image', () => ({
  __esModule: true,
  default: ({
    src,
    alt,
    width,
    height,
  }: {
    src: string;
    alt: string;
    width: number;
    height: number;
  }) => (
    // Test double for next/image; optimization is intentionally outside jsdom.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} width={width} height={height} />
  ),
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    href,
    children,
    className,
    'aria-label': ariaLabel,
  }: {
    href: string;
    children: React.ReactNode;
    className?: string;
    'aria-label'?: string;
  }) => (
    <a href={href} className={className} aria-label={ariaLabel}>
      {children}
    </a>
  ),
}));

jest.mock('next/navigation', () => ({
  usePathname: jest.fn(),
}));

const mockUsePathname = jest.mocked(usePathname);

const renderFooter = () => render(<Footer />);

describe('Footer', () => {
  beforeEach(() => {
    mockUsePathname.mockReturnValue('/');
  });

  it('renders the Insight brand and product positioning', () => {
    renderFooter();

    expect(screen.getByAltText('Insight Logo')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Oracle evidence. Explainable assessment.' })
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Oracle transparency and risk intelligence for DeFi teams/i)
    ).toBeInTheDocument();
    expect(screen.getByText(/© 2026 Insight\. All rights reserved\./i)).toBeInTheDocument();
  });

  it.each([
    ['Lending', '/solutions/lending'],
    ['Perpetuals', '/solutions/perpetuals'],
    ['DEX Swaps', '/solutions/dex-swaps'],
    ['Prediction Markets · Limited Beta', '/solutions/prediction-markets'],
  ])('links to the %s solution', (label, href) => {
    renderFooter();

    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', href);
  });

  it.each([
    ['Developer overview', '/developers'],
    ['REST API', '/api'],
    ['AI / MCP', '/ai'],
    ['Guard SDK', '/sdk'],
    ['Agent Skills', '/developers#agent-skills'],
    ['Documentation', '/docs'],
  ])('links to %s developer resources', (label, href) => {
    renderFooter();

    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', href);
  });

  it.each([
    ['Trust and methodology', '/trust'],
    ['Provider context', '/reputation'],
    ['Verify evidence', '/verify'],
    ['Reports', '/reports'],
    ['Insight pricing', '/pricing'],
  ])('links to %s resources', (label, href) => {
    renderFooter();

    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', href);
  });

  it.each([
    ['Email', '/contact'],
    ['Twitter', 'https://x.com/imokokok27'],
    ['Discord', 'https://discord.gg/YSNgebjBqh'],
    ['Telegram community', 'https://t.me/+6_HoDnRoDK0zNWI1'],
  ])('renders the %s contact link', (label, href) => {
    renderFooter();

    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', href);
  });

  it('links to the Telegram Bot separately from the community channel', () => {
    renderFooter();

    expect(screen.getByRole('link', { name: 'Telegram Bot' })).toHaveAttribute(
      'href',
      INSIGHT_TELEGRAM_BOT_URL
    );
  });

  it.each([
    ['Privacy Policy', '/privacy'],
    ['Terms of Service', '/terms'],
    ['Refund Policy', '/refund'],
    ['Contact', '/contact'],
  ])('renders the %s legal link', (label, href) => {
    renderFooter();

    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', href);
  });

  it('opens external links in a new tab with safe rel attributes', () => {
    renderFooter();

    const externalLinks = screen
      .getAllByRole('link')
      .filter((link) => link.getAttribute('href')?.startsWith('http'));

    expect(externalLinks.length).toBeGreaterThan(0);
    externalLinks.forEach((link) => {
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    });
  });

  it('shows compact resources in the workspace footer', () => {
    mockUsePathname.mockReturnValue('/price-insight');
    renderFooter();

    expect(screen.getByRole('navigation', { name: 'Workspace resources' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to website' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('link', { name: 'Insight pricing' })).toHaveAttribute(
      'href',
      '/pricing'
    );
    expect(screen.queryByRole('navigation', { name: 'Solutions' })).not.toBeInTheDocument();
  });
});
