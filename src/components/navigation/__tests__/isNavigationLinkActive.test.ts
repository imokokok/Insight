import { isNavigationGroupActive, isNavigationLinkActive } from '../isNavigationLinkActive';
import { type NavItem } from '../types';

describe('isNavigationLinkActive', () => {
  it('matches a route that declares a required workflow query', () => {
    expect(
      isNavigationLinkActive(
        '/solutions/lending?chain=ethereum',
        '/solutions/lending',
        'chain=ethereum'
      )
    ).toBe(true);
  });

  it('does not mark a different workflow stage as active', () => {
    expect(
      isNavigationLinkActive(
        '/solutions/lending?chain=ethereum',
        '/solutions/lending',
        'chain=base'
      )
    ).toBe(false);
  });

  it('allows unrelated current query parameters while preserving the target contract', () => {
    expect(
      isNavigationLinkActive(
        '/solutions/lending?chain=ethereum',
        '/solutions/lending',
        'chain=ethereum&utm_source=docs'
      )
    ).toBe(true);
  });

  it('keeps path-only links active for nested routes', () => {
    expect(
      isNavigationLinkActive(
        '/solutions/prediction-markets',
        '/solutions/prediction-markets/event-1'
      )
    ).toBe(true);
  });

  it('uses query-aware matching for navigation groups', () => {
    const items: NavItem[] = [
      { href: '/solutions/lending?chain=ethereum', label: 'Lending' },
      { href: '/solutions/perpetuals', label: 'Perpetuals' },
    ];

    expect(isNavigationGroupActive(items, '/solutions/lending', 'chain=ethereum')).toBe(true);
    expect(isNavigationGroupActive(items, '/solutions/lending', 'chain=base')).toBe(false);
  });
});
