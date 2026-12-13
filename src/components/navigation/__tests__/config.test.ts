import { navigationConfig, workspaceNavigationConfig } from '../config';
import { type NavGroup } from '../types';

const groups = navigationConfig.filter((item): item is NavGroup => 'items' in item);

describe('navigationConfig', () => {
  it('puts Insight platform and user scenarios before integration details', () => {
    expect(groups.map((group) => group.id)).toEqual([
      'platform',
      'use-cases',
      'developers',
      'trust',
    ]);
    expect(navigationConfig.at(-1)).toEqual(
      expect.objectContaining({ href: '/pricing', label: 'Pricing' })
    );
  });

  it('exposes the three core platform capabilities', () => {
    const platform = groups.find((group) => group.id === 'platform');

    expect(platform?.items.map((item) => item.href)).toEqual([
      '/platform',
      '/platform/oracle-evidence',
      '/platform/decision-integrity',
      '/platform/risk-intelligence',
    ]);
    expect(platform?.items[1].label).toBe('Oracle Evidence overview');
  });

  it('labels the interactive evidence workspace separately from its overview', () => {
    expect(workspaceNavigationConfig[0]).toEqual(
      expect.objectContaining({ href: '/price-insight?stage=observe', label: 'Evidence Explorer' })
    );
  });

  it('keeps the four reviewed scenarios visible and marks prediction markets limited beta', () => {
    const useCases = groups.find((group) => group.id === 'use-cases');

    expect(useCases?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ href: '/solutions/lending', label: 'Lending' }),
        expect.objectContaining({ href: '/solutions/perpetuals', label: 'Perpetuals' }),
        expect.objectContaining({ href: '/solutions/dex-swaps', label: 'DEX Swaps' }),
        expect.objectContaining({
          href: '/solutions/prediction-markets',
          label: 'Prediction Markets',
          badge: 'Limited Beta',
        }),
      ])
    );
  });

  it('groups the REST API, AI / MCP, Guard SDK, and documentation under Developers', () => {
    const developers = groups.find((group) => group.id === 'developers');

    expect(developers?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ href: '/api', label: 'REST API' }),
        expect.objectContaining({ href: '/ai', label: 'AI / MCP' }),
        expect.objectContaining({ href: '/sdk', label: 'Guard SDK' }),
        expect.objectContaining({ href: '/docs', label: 'Documentation' }),
      ])
    );
  });

  it('keeps verification and methodology under Trust', () => {
    const trust = groups.find((group) => group.id === 'trust');

    expect(trust?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ href: '/trust', label: 'Methodology and limits' }),
        expect.objectContaining({ href: '/verify', label: 'Verify evidence' }),
      ])
    );
  });
});
