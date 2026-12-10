import { assessMultiOutcomeMarket } from '../multiOutcomeAssessment';

describe('multi-outcome assessment', () => {
  it('keeps HIP-4 bulk context midpoints cautious when no per-outcome quote time exists', async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ type: string; url: string }> = [];
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { type: string };
      requests.push({ type: body.type, url: String(input) });
      if (body.type === 'outcomeMeta')
        return Response.json({
          questions: [
            {
              question: 7,
              name: 'template:question-template',
              fallbackOutcome: 3,
              namedOutcomes: [1, 2],
              settledNamedOutcomes: [],
            },
          ],
          outcomes: [1, 2, 3].map((outcome) => ({
            outcome,
            name: 'template:outcome-template',
            description: `name:Outcome ${outcome}`,
            sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
          })),
        });
      if (body.type === 'outcomeTemplates')
        return Response.json([
          { id: 'question-template', role: 'question' },
          { id: 'outcome-template', role: { questionOutcome: { parent: 'question-template' } } },
        ]);
      return Response.json([
        { tokens: [] },
        [
          { coin: '#10', midPx: '0.5', dayNtlVlm: '100' },
          { coin: '#20', midPx: '0.3', dayNtlVlm: '100' },
          { coin: '#30', midPx: '0.2', dayNtlVlm: '100' },
        ],
      ]);
    }) as typeof fetch;
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    try {
      const assessment = await assessMultiOutcomeMarket({
        kind: 'multi_outcome',
        venue: 'hyperliquid_hip4',
        groupId: '7',
        network: 'mainnet',
      });
      expect(assessment.verdict).toBe('CAUTION');
      expect(assessment.checks).toContainEqual(
        expect.objectContaining({ id: 'quote-freshness', status: 'caution' })
      );
      expect(assessment.candidates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: '1',
            yesPrice: 0.5,
            observedAt: null,
            quoteSource: 'hyperliquid-spotMetaAndAssetCtxs.midPx',
            warnings: expect.arrayContaining([
              'bulk midpoint has no per-outcome timestamp or spread',
            ]),
          }),
        ])
      );
      expect(requests.map(({ type }) => type).sort()).toEqual([
        'outcomeMeta',
        'outcomeTemplates',
        'spotMetaAndAssetCtxs',
      ]);
    } finally {
      if (originalFetch) {
        Object.defineProperty(globalThis, 'fetch', {
          configurable: true,
          writable: true,
          value: originalFetch,
        });
      } else {
        delete (globalThis as { fetch?: typeof fetch }).fetch;
      }
    }
  });
});
