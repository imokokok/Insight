import { resolveInsightTimeseriesD1Database, type Database } from '../insightTimeseriesD1';

type SessionLike = {
  prepare(sql: string): { bind(...values: unknown[]): unknown };
  batch(statements: unknown[]): Promise<Array<{ results: unknown[]; success: boolean }>>;
};

describe('InsightTimeseriesD1Http feed-registry session adapter', () => {
  const previousAccount = process.env.CLOUDFLARE_ACCOUNT_ID;
  const previousToken = process.env.CLOUDFLARE_API_TOKEN;
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env.CLOUDFLARE_ACCOUNT_ID = 'a'.repeat(32);
    process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  });
  afterEach(() => {
    global.fetch = originalFetch;
    if (previousAccount === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
    else process.env.CLOUDFLARE_ACCOUNT_ID = previousAccount;
    if (previousToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = previousToken;
  });

  it('exposes withSession().batch through one D1 query batch request', async () => {
    const payload = new TextEncoder().encode(
      JSON.stringify({
        success: true,
        result: [
          { success: true, results: [{ x: 1 }], meta: { served_by_primary: true } },
          { success: true, results: [{ y: 2 }], meta: { served_by_primary: true } },
        ],
      })
    );
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: async () =>
              sent ? { done: true } : ((sent = true), { done: false, value: payload }),
          };
        },
      },
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    const db = (await resolveInsightTimeseriesD1Database()) as Database & {
      withSession(bookmark?: string): SessionLike;
    };
    const session = db.withSession('bookmark');
    const statements = [
      session.prepare('SELECT ? AS x').bind(1),
      session.prepare('SELECT ? AS y').bind('two'),
    ];

    const results = await session.batch(statements);

    expect(results).toEqual([
      { success: true, results: [{ x: 1 }], meta: { served_by_primary: true } },
      { success: true, results: [{ y: 2 }], meta: { served_by_primary: true } },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      batch: [
        { sql: 'SELECT ? AS x', params: [1] },
        { sql: 'SELECT ? AS y', params: ['two'] },
      ],
    });
  });
});
