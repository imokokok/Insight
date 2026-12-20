import { FLARE_SYMBOL_TO_FEED_ID } from '../constants/flareConstants';

describe('Flare feed ID encoding', () => {
  it('encodes bytes21 feed IDs without a Node-only Buffer dependency', () => {
    expect(FLARE_SYMBOL_TO_FEED_ID.BTC).toBe(`0x014254432f555344${'00'.repeat(13)}`);
    expect(
      Object.values(FLARE_SYMBOL_TO_FEED_ID).every((feedId) => /^0x[0-9a-f]{42}$/.test(feedId))
    ).toBe(true);
  });
});
