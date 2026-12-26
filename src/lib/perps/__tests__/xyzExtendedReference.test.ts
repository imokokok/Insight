import {
  buildExtendedMarketsUrl,
  EXTENDED_REFERENCE_SPECS,
  EXTENDED_USER_AGENT,
  readXyzExtendedNasdaq100Indicative,
  readXyzExtendedReference,
  readXyzExtendedReferences,
} from '../xyzExtendedReference';

function jsonResponse(payload: unknown, ok = true, status = 200): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return {
    ok,
    status,
    body: {
      getReader() {
        let sent = false;
        return {
          read: async () =>
            sent
              ? { done: true, value: undefined }
              : ((sent = true), { done: false, value: bytes }),
          cancel: async () => undefined,
        };
      },
    },
  } as unknown as Response;
}

describe('xyzExtendedReference', () => {
  const nowMs = Date.parse('2026-12-26T05:23:00Z');

  it('batches SP500, CL, and BRENTOIL into a single HTTP request with required User-Agent', async () => {
    const fetcher = jest.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(buildExtendedMarketsUrl(['SP500', 'CL', 'BRENTOIL']));
      expect((init?.headers as Record<string, string>)['User-Agent']).toBe(EXTENDED_USER_AGENT);
      return jsonResponse({
        status: 'OK',
        data: [
          {
            name: 'SPX500m-USD',
            status: 'ACTIVE',
            isOffHours: false,
            tradingHours: 'WEEKDAYS',
            marketStats: { indexPrice: '7412.0573', markPrice: '7412.10' },
          },
          {
            name: 'WTI-USD',
            status: 'ACTIVE',
            isOffHours: true,
            tradingHours: 'WEEKDAYS',
            marketStats: { indexPrice: '80.06', markPrice: '80.08' },
          },
          {
            name: 'XBR-USD',
            status: 'ACTIVE',
            isOffHours: true,
            tradingHours: 'WEEKDAYS',
            marketStats: { indexPrice: '88.1464', markPrice: '88.15' },
          },
        ],
      });
    }) as unknown as typeof fetch;

    const refs = await readXyzExtendedReferences(['SP500', 'CL', 'BRENTOIL'], fetcher, nowMs);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(refs.SP500).toMatchObject({
      market: 'SPX500m-USD',
      provider: 'extended-redstone:SPX500m-USD',
      referencePrice: 7412.0573,
      referenceStatus: 'active_conditional',
      basis: 'futures-converted-index',
      isOffHours: false,
      affectsVerdict: false,
    });
    expect(refs.CL).toMatchObject({
      market: 'WTI-USD',
      provider: 'extended-redstone:WTI-USD',
      referencePrice: 80.06,
      referenceStatus: 'off_hours_conditional',
      basis: 'roll-schedule-unverified',
      isOffHours: true,
      affectsVerdict: false,
    });
    expect(refs.BRENTOIL).toMatchObject({
      market: 'XBR-USD',
      provider: 'extended-redstone:XBR-USD',
      referencePrice: 88.1464,
      referenceStatus: 'off_hours_conditional',
      basis: 'roll-schedule-unverified',
      isOffHours: true,
      affectsVerdict: false,
    });
  });

  it('marks non-ACTIVE markets as inactive and does not expose XYZ100', async () => {
    expect('XYZ100' in EXTENDED_REFERENCE_SPECS).toBe(false);
    const fetcher = jest.fn(async () =>
      jsonResponse({
        status: 'OK',
        data: [
          {
            name: 'SPX500m-USD',
            status: 'REDUCE_ONLY',
            isOffHours: false,
            marketStats: { indexPrice: '7412.0573' },
          },
        ],
      })
    ) as unknown as typeof fetch;

    const ref = await readXyzExtendedReference('SP500', fetcher, nowMs);
    expect(ref?.referenceStatus).toBe('inactive');
  });

  it('fails closed on HTTP errors, non-OK payloads, or malformed responses', async () => {
    const httpError = jest.fn(async () => jsonResponse({}, false, 503)) as unknown as typeof fetch;
    expect(await readXyzExtendedReferences(['SP500', 'BRENTOIL'], httpError, nowMs)).toEqual({});

    const apiError = jest.fn(async () =>
      jsonResponse({ status: 'ERROR', data: [] })
    ) as unknown as typeof fetch;
    expect(await readXyzExtendedReferences(['SP500', 'BRENTOIL'], apiError, nowMs)).toEqual({});

    const malformed = jest.fn(async () =>
      jsonResponse({ status: 'OK', data: [{ name: 'SPX500m-USD' }] })
    ) as unknown as typeof fetch;
    expect(await readXyzExtendedReferences(['SP500'], malformed, nowMs)).toEqual({});
  });

  it('reads TECH100m-USD strictly as an indicative Nasdaq-100 reference', async () => {
    const fetcher = jest.fn(async (url: string) => {
      expect(url).toContain('market=TECH100m-USD');
      return jsonResponse({
        status: 'OK',
        data: [
          {
            name: 'TECH100m-USD',
            status: 'ACTIVE',
            isOffHours: false,
            tradingHours: 'WEEKDAYS',
            marketStats: { indexPrice: '27878.2152', markPrice: '27879.00' },
          },
        ],
      });
    }) as unknown as typeof fetch;

    const ref = await readXyzExtendedNasdaq100Indicative(fetcher, nowMs);
    expect(ref).toMatchObject({
      market: 'TECH100m-USD',
      referencePrice: 27878.2152,
      referenceStatus: 'active_conditional',
      indicativeOnly: true,
      substitutesFor: null,
      affectsVerdict: false,
    });
  });
});
