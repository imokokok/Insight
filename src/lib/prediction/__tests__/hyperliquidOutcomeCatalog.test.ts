import {
  getHyperliquidOutcomeChoices,
  listHyperliquidOutcomeCatalog,
} from '../hyperliquidOutcomeCatalog';

function fetcher(calls: string[] = []): typeof fetch {
  return async (url, init) => {
    calls.push(String(url));
    const body = JSON.parse(String(init?.body)) as { type: string };
    if (body.type === 'outcomeMeta') {
      return new Response(
        JSON.stringify({
          outcomes: [
            {
              outcome: 7,
              name: 'Recurring',
              description:
                'class:priceBinary|underlying:BTC|expiry:20270101-0000|targetPrice:100000',
              sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
            },
            {
              outcome: 8,
              name: 'Recurring',
              description:
                'class:priceBucket|underlying:BTC|expiry:20270101-0000|priceThresholds:60000,70000|index:2',
              sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
            },
            {
              outcome: 9,
              name: 'template:policyRateDecrease',
              description: 'institution:Federal Reserve|decisionLabel:December',
              sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify([
        {
          id: 'binaryPrice',
          role: { standaloneOutcome: { sideNames: ['Yes', 'No'] } },
          name: '{perp} above {threshold} at {time}?',
          description: 'A price outcome.',
          keywords: [
            ['perp', 'hlPerp'],
            ['threshold', 'uDecimal'],
          ],
        },
        {
          id: 'policyRateDecision',
          role: 'question',
          name: 'Rate decision',
          description: 'Event rules.',
          keywords: [],
        },
        {
          id: 'policyRateDecrease',
          role: { questionOutcome: { parent: 'policyRateDecision' } },
          name: 'Decrease',
          description: 'Child outcome.',
          keywords: [],
        },
      ]),
      { status: 200 }
    );
  };
}

describe('Hyperliquid HIP-4 outcome catalog', () => {
  it('returns paged price classes and template roles without requesting books', async () => {
    const calls: string[] = [];
    const result = await listHyperliquidOutcomeCatalog({
      protocolId: 'hyperliquid-hip4-outcomes-mainnet',
      offset: 0,
      limit: 2,
      now: () => Date.parse('2026-12-04T00:00:00Z'),
      fetcher: fetcher(calls),
    });
    expect(new Set(calls)).toEqual(new Set(['https://api.hyperliquid.xyz/info']));
    expect(calls).toHaveLength(2);
    expect(result.network).toBe('hyperliquid:mainnet');
    expect(result.outcomes[0]).toMatchObject({
      outcomeId: 7,
      supportClass: 'SUPPORTED_PRICE_BINARY',
    });
    expect(result.outcomes[1]).toMatchObject({
      outcomeId: 8,
      supportClass: 'SUPPORTED_PRICE_BUCKET',
    });
    expect(result.outcomes[1].sideAssets).toEqual([
      { sideIndex: 0, sideName: 'Yes', assetId: 100_000_080 },
      { sideIndex: 1, sideName: 'No', assetId: 100_000_081 },
    ]);
    expect(result.templates.map((template) => template.role.kind)).toEqual([
      'standaloneOutcome',
      'question',
      'questionOutcome',
    ]);
    expect(result.templates[1].support).toBe('REVIEW_REQUIRED');
  });

  it('searches outcomes before applying the bounded page window', async () => {
    const result = await listHyperliquidOutcomeCatalog({
      protocolId: 'hyperliquid-hip4-outcomes-testnet',
      offset: 0,
      limit: 1,
      search: 'policyRate',
      fetcher: fetcher(),
    });
    expect(result.network).toBe('hyperliquid:testnet');
    expect(result.pagination).toMatchObject({ total: 1, hasMore: false });
    expect(result.outcomes[0].outcomeId).toBe(9);
    expect(result.outcomes[0].supportClass).toBe('TEMPLATE_REVIEW_REQUIRED');
  });

  it('pages a HIP-4 question into actual binary contracts and preserves the fallback label', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          questions: [
            { question: 22, name: 'Tournament winner', namedOutcomes: [7, 8], fallbackOutcome: 9 },
          ],
          outcomes: [7, 8, 9].map((outcome) => ({
            outcome,
            name: 'template:teamOutcome',
            description: `team:Team ${outcome}`,
            sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
          })),
        }),
        { status: 200 }
      );
    const page = await getHyperliquidOutcomeChoices({
      protocolId: 'hyperliquid-hip4-outcomes-mainnet',
      kind: 'question',
      id: 22,
      offset: 1,
      limit: 1,
      fetcher,
    });
    expect(page).toMatchObject({
      title: 'Tournament winner',
      total: 3,
      unavailableCount: 0,
      choices: [{ outcomeId: 8, name: 'Team 8', sideNames: ['Yes', 'No'], fallback: false }],
    });
    const fallback = await getHyperliquidOutcomeChoices({
      protocolId: 'hyperliquid-hip4-outcomes-mainnet',
      kind: 'question',
      id: 22,
      offset: 2,
      limit: 8,
      fetcher,
    });
    expect(fallback.choices[0]).toMatchObject({
      outcomeId: 9,
      name: 'Other / fallback',
      fallback: true,
    });
    expect(fallback.unavailableCount).toBe(0);
  });

  it('reports question outcomes that cannot be shown because their metadata is missing', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          questions: [
            { question: 22, name: 'Tournament winner', namedOutcomes: [7, 8], fallbackOutcome: 9 },
          ],
          outcomes: [7, 9].map((outcome) => ({
            outcome,
            name: 'template:teamOutcome',
            description: `team:Team ${outcome}`,
            sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
          })),
        }),
        { status: 200 }
      );
    const result = await getHyperliquidOutcomeChoices({
      protocolId: 'hyperliquid-hip4-outcomes-mainnet',
      kind: 'question',
      id: 22,
      fetcher,
    });
    expect(result).toMatchObject({ total: 2, unavailableCount: 1 });
  });

  it('returns a standalone outcome with custom side names, without assuming Yes/No', async () => {
    const fetcher: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          outcomes: [
            {
              outcome: 77,
              name: 'template:eventOutcome',
              description: 'event:Final|winner:Team A',
              sideSpecs: [{ name: 'Team A wins' }, { name: 'Team B wins' }],
            },
          ],
        }),
        { status: 200 }
      );
    const result = await getHyperliquidOutcomeChoices({
      protocolId: 'hyperliquid-hip4-outcomes-testnet',
      kind: 'outcome',
      id: 77,
      fetcher,
    });
    expect(result.choices[0]).toMatchObject({
      outcomeId: 77,
      sideNames: ['Team A wins', 'Team B wins'],
      fallback: false,
    });
  });
});
