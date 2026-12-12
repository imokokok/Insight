import { assessMultiOutcomeMarket } from '../multiOutcomeAssessment';

function book(coin: string, bid: number, ask: number, time = Date.now()) {
  return Response.json({
    coin,
    time,
    levels: [[{ px: String(bid), sz: '10' }], [{ px: String(ask), sz: '10' }]],
  });
}

function oversizedStreamingResponse(): Response {
  const chunks = [new Uint8Array(48 * 1024), new Uint8Array(20 * 1024)];
  let index = 0;
  return {
    ok: true,
    headers: new Headers(),
    body: {
      getReader: () => ({
        read: async () =>
          index < chunks.length
            ? { done: false, value: chunks[index++] }
            : { done: true, value: undefined },
        cancel: async () => undefined,
        releaseLock: () => undefined,
      }),
    },
  } as unknown as Response;
}

function outcomeMetadata(outcomes: number[]) {
  return {
    questions: [
      {
        question: 7,
        name: 'template:question-template',
        fallbackOutcome: outcomes.at(-1),
        namedOutcomes: outcomes.slice(0, -1),
        settledNamedOutcomes: [],
      },
    ],
    outcomes: outcomes.map((outcome) => ({
      outcome,
      name: 'template:outcome-template',
      description: `name:Outcome ${outcome}`,
      sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
    })),
  };
}

function templates() {
  return [
    { id: 'question-template', role: 'question' },
    { id: 'outcome-template', role: { questionOutcome: { parent: 'question-template' } } },
  ];
}

function context(outcomes: number[]) {
  return [
    { tokens: [] },
    outcomes.map((outcome) => ({ coin: `#${outcome * 10}`, midPx: '0.5', dayNtlVlm: '100' })),
  ];
}

function setupFetchMock(
  l2Book: (coin: string) => Promise<Response> | Response,
  outcomes = [1, 2, 3]
) {
  const requests: Array<{ type: string; coin?: string; hasSignal: boolean }> = [];
  const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { type: string; coin?: string };
    requests.push({ ...body, hasSignal: Boolean(init?.signal) });
    if (body.type === 'outcomeMeta') return Response.json(outcomeMetadata(outcomes));
    if (body.type === 'outcomeTemplates') return Response.json(templates());
    if (body.type === 'spotMetaAndAssetCtxs') return Response.json(context(outcomes));
    if (body.type === 'l2Book' && body.coin) return l2Book(body.coin);
    throw new Error(`Unexpected Hyperliquid request: ${body.type}`);
  }) as typeof fetch;
  return { fetchMock, requests };
}

describe('multi-outcome assessment', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: originalFetch,
    });
  });

  it('uses per-outcome L2 books and source timestamps for HIP-4 group quotes', async () => {
    const { fetchMock, requests } = setupFetchMock((coin) => {
      const prices: Record<string, [number, number]> = {
        '#10': [0.48, 0.52],
        '#11': [0.48, 0.52],
        '#20': [0.28, 0.32],
        '#21': [0.68, 0.72],
        '#30': [0.18, 0.22],
        '#31': [0.78, 0.82],
      };
      const [bid, ask] = prices[coin]!;
      return book(coin, bid, ask);
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const assessment = await assessMultiOutcomeMarket({
      kind: 'multi_outcome',
      venue: 'hyperliquid_hip4',
      groupId: '7',
      network: 'mainnet',
    });

    expect(assessment.checks).toContainEqual(
      expect.objectContaining({ id: 'quote-freshness', status: 'pass' })
    );
    expect(assessment.checks).toContainEqual(
      expect.objectContaining({ id: 'quote-integrity', status: 'pass' })
    );
    expect(assessment.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: '1',
          yesBid: 0.48,
          yesAsk: 0.52,
          noBid: 0.48,
          noAsk: 0.52,
          yesPrice: 0.5,
          noPrice: 0.5,
          quoteSource: 'hyperliquid-info-l2Book',
          observedAt: expect.any(String),
          warnings: [],
        }),
      ])
    );
    const secondCandidate = assessment.candidates.find(({ id }) => id === '2');
    expect(secondCandidate?.yesPrice).toBeCloseTo(0.3);
    expect(secondCandidate?.noPrice).toBe(0.7);
    expect(requests.filter(({ type }) => type === 'l2Book')).toHaveLength(6);
    expect(
      requests.filter(({ type }) => type === 'l2Book').every(({ hasSignal }) => hasSignal)
    ).toBe(true);
  });

  it('keeps HIP-4 quotes incomplete when an L2 response exceeds the payload bound', async () => {
    const { fetchMock } = setupFetchMock((coin) => {
      if (coin === '#10') return oversizedStreamingResponse();
      if (coin === '#20')
        return new Response('too large', {
          headers: { 'content-length': String(64 * 1024 + 1) },
        });
      return book(coin, 0.48, 0.52);
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const assessment = await assessMultiOutcomeMarket({
      kind: 'multi_outcome',
      venue: 'hyperliquid_hip4',
      groupId: '7',
      network: 'mainnet',
    });

    expect(assessment.verdict).toBe('BLOCK');
    expect(assessment.checks).toContainEqual(
      expect.objectContaining({ id: 'quote-freshness', status: 'caution' })
    );
    expect(assessment.checks).toContainEqual(
      expect.objectContaining({ id: 'quote-integrity', status: 'block' })
    );
    expect(assessment.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: '2', yesPrice: null, observedAt: null }),
        expect.objectContaining({
          id: '1',
          yesPrice: null,
          observedAt: null,
          warnings: expect.arrayContaining([
            'per-outcome L2 quote is unavailable, invalid, or outside the acquisition bound',
          ]),
        }),
      ])
    );
  });

  it('caps HIP-4 group quote fanout and concurrency and leaves uncovered outcomes unquoted', async () => {
    const outcomes = Array.from({ length: 18 }, (_, index) => index + 1);
    let active = 0;
    let maxActive = 0;
    const { fetchMock, requests } = setupFetchMock(async (coin) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return book(coin, 0.48, 0.52);
    }, outcomes);
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const assessment = await assessMultiOutcomeMarket({
      kind: 'multi_outcome',
      venue: 'hyperliquid_hip4',
      groupId: '7',
      network: 'mainnet',
    });

    expect(requests.filter(({ type }) => type === 'l2Book')).toHaveLength(32);
    expect(maxActive).toBeLessThanOrEqual(8);
    expect(assessment.reasons).toContain(
      'HIP-4 per-outcome L2 quote acquisition is capped at 16 outcomes per assessment'
    );
    expect(assessment.verdict).toBe('BLOCK');
    expect(assessment.checks).toContainEqual(
      expect.objectContaining({ id: 'quote-freshness', status: 'caution' })
    );
    expect(assessment.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: '17', yesPrice: null, observedAt: null }),
        expect.objectContaining({ id: '18', yesPrice: null, observedAt: null }),
      ])
    );
  });
});
