import { navigationConfig } from '../config';
import { type NavGroup } from '../types';

const groups = navigationConfig.filter((item): item is NavGroup => 'items' in item);

describe('navigationConfig', () => {
  it('uses the approved marketing-site navigation order', () => {
    expect(navigationConfig.map((item) => item.label)).toEqual([
      'Home',
      'Solutions',
      'Coverage & Evidence',
      'Developers',
      'Pricing',
    ]);
    expect(groups.map((group) => group.id)).toEqual([
      'solutions',
      'coverage-evidence',
      'developers',
    ]);
    expect(navigationConfig.at(-1)).toEqual(
      expect.objectContaining({ href: '/pricing', label: 'Pricing' })
    );
  });

  it('connects coverage, evidence, verification, and methodology from the main navigation', () => {
    const coverage = groups.find((group) => group.id === 'coverage-evidence');

    expect(coverage).toEqual(
      expect.objectContaining({ href: '/coverage', label: 'Coverage & Evidence' })
    );
    expect(coverage?.items.map((item) => item.href)).toEqual([
      '/coverage',
      '/coverage#feed-coverage',
      '/coverage#scenario-coverage',
      '/evidence',
      '/verify',
      '/trust',
    ]);
  });

  it('does not expose removed Platform routes in the marketing navigation', () => {
    const hrefs = navigationConfig.flatMap((item) =>
      'items' in item
        ? [item.href, item.footerHref, ...item.items.map((child) => child.href)]
        : [item.href]
    );

    expect(hrefs.some((href) => href?.startsWith('/platform'))).toBe(false);
  });

  it('keeps the four reviewed scenarios visible and marks prediction markets limited beta', () => {
    const solutions = groups.find((group) => group.id === 'solutions');

    expect(solutions?.items.map((item) => item.href)).toEqual([
      '/solutions/lending',
      '/solutions/perpetuals',
      '/solutions/dex-swaps',
      '/solutions/prediction-markets',
    ]);
    expect(solutions?.items.at(-1)).toEqual(
      expect.objectContaining({ label: 'Prediction Markets', badge: 'Limited Beta' })
    );
  });

  it('groups developer overview, integration paths, Agent Skills, and docs', () => {
    const developers = groups.find((group) => group.id === 'developers');

    expect(developers).toEqual(
      expect.objectContaining({
        href: '/developers',
        footerHref: '/developers',
        footerLabel: 'Developer overview',
      })
    );
    expect(developers?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ href: '/api', label: 'REST API' }),
        expect.objectContaining({ href: '/ai', label: 'AI / MCP' }),
        expect.objectContaining({ href: '/sdk', label: 'Guard SDK' }),
        expect.objectContaining({ href: '/developers#agent-skills', label: 'Agent Skills' }),
        expect.objectContaining({ href: '/docs', label: 'Documentation' }),
      ])
    );
  });
});
