import {
  customerEligibleMarketReferenceVenues,
  customerRawMarketReferenceDeliveryPermitted,
  evidenceRightsPermit,
  hasCustomerMarketReferenceRights,
  MARKET_REFERENCE_SOURCE_RIGHTS,
  MARKET_REFERENCE_VENUES,
} from '../evidenceRights';

describe('evidence rights', () => {
  it('admits exactly Kraken, GeckoTerminal and Jupiter for derived analytics', () => {
    expect(MARKET_REFERENCE_VENUES).toEqual(['kraken', 'geckoterminal', 'jupiter']);
    expect(Object.keys(MARKET_REFERENCE_SOURCE_RIGHTS).sort()).toEqual([
      'geckoterminal',
      'jupiter',
      'kraken',
    ]);
    expect(customerEligibleMarketReferenceVenues()).toEqual(['kraken', 'geckoterminal', 'jupiter']);

    for (const venue of MARKET_REFERENCE_VENUES) {
      expect(hasCustomerMarketReferenceRights(MARKET_REFERENCE_SOURCE_RIGHTS[venue])).toBe(true);
      expect(MARKET_REFERENCE_SOURCE_RIGHTS[venue].deliveryPolicy).toBe('derived-analytics-only');
    }
    expect(customerRawMarketReferenceDeliveryPermitted()).toBe(false);
  });

  it('does not treat a scope label without an agreement reference as customer rights', () => {
    expect(
      hasCustomerMarketReferenceRights({
        sourceId: 'kraken',
        rightsScope: 'vendor-licensed',
        agreementReference: null,
        deliveryPolicy: 'not-authorized',
      })
    ).toBe(false);
  });

  it('fails closed after a reviewed source agreement expires', () => {
    expect(
      hasCustomerMarketReferenceRights(
        {
          sourceId: 'kraken',
          rightsScope: 'vendor-licensed',
          agreementReference: 'agreement-123',
          deliveryPolicy: 'raw-data-permitted',
          validUntil: '2026-10-13T06:00:00.000Z',
        },
        Date.parse('2026-10-13T06:00:01.000Z')
      )
    ).toBe(false);
  });

  it('permits synthetic evidence only in a staging evaluation', () => {
    expect(evidenceRightsPermit('synthetic', 'staging')).toBe(true);
    expect(evidenceRightsPermit('synthetic', 'customer')).toBe(false);
    expect(evidenceRightsPermit('research-quarantined', 'staging')).toBe(false);
    expect(evidenceRightsPermit('customer-authorized', 'customer')).toBe(true);
  });
});
