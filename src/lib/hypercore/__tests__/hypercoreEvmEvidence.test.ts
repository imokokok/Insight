import {
  decodeHypercoreReserveState,
  readHypercoreReserveAtPinnedBlock,
} from '../hypercoreEvmEvidence';

const RESERVE_RESULT = `0x${[
  '1f4',
  '0',
  '5c9719489630c',
  '0',
  '3ef3d7d',
  '1964',
  '5c9719489630c',
  '0',
]
  .map((value) => value.padStart(64, '0'))
  .join('')}` as `0x${string}`;

function rpcResponse(body: unknown): Response {
  return { ok: true, text: async () => JSON.stringify(body) } as Response;
}

type FetchHost = { fetch?: typeof fetch };
const fetchHost = globalThis as FetchHost;
const originalFetch = fetchHost.fetch;

function mockFetch(): jest.Mock {
  const fetchMock = jest.fn();
  fetchHost.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

afterEach(() => {
  if (originalFetch) fetchHost.fetch = originalFetch;
  else delete fetchHost.fetch;
});

describe('HyperCore L1 read evidence', () => {
  it('decodes the eight uint64 reserve words without precision loss', () => {
    const result = `0x${['1f4', '0', '5c9719489630c', '0', '3ef3d7d', '1964', '5c9719489630c', '0']
      .map((value) => value.padStart(64, '0'))
      .join('')}` as `0x${string}`;

    expect(decodeHypercoreReserveState(result)).toEqual({
      borrowYearlyRateBps: '500',
      supplyYearlyRateBps: '0',
      balanceRaw: '1628864544072460',
      utilizationBps: '0',
      oraclePxRaw: '66010493',
      ltvBps: '6500',
      totalSuppliedRaw: '1628864544072460',
      totalBorrowedRaw: '0',
    });
  });

  it('rejects malformed precompile output', () => {
    expect(() => decodeHypercoreReserveState('0x1234')).toThrow('HYPERCORE_L1_READ_INVALID');
  });

  it('reads a pinned reserve through bounded JSON-RPC calls', async () => {
    const fetchMock = mockFetch();
    fetchMock
      .mockResolvedValueOnce(rpcResponse({ jsonrpc: '2.0', id: 1, result: '0x3e7' }))
      .mockResolvedValueOnce(
        rpcResponse({
          jsonrpc: '2.0',
          id: 1,
          result: {
            number: '0x33d2d40',
            hash: '0x04b005e557a153aac406b0773f358d5280889b149c2ef6e22f1662207524be5c',
            timestamp: '0x6936a0c0',
          },
        })
      )
      .mockResolvedValueOnce(rpcResponse({ jsonrpc: '2.0', id: 1, result: RESERVE_RESULT }));

    const read = await readHypercoreReserveAtPinnedBlock(150);

    expect(read).toMatchObject({
      chainId: 999,
      tokenIndex: 150,
      blockNumber: '0x33d2d40',
      ltvBps: '6500',
      oraclePxRaw: '66010493',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const callPayload = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body));
    expect(callPayload).toMatchObject({
      method: 'eth_call',
      params: [
        {
          to: '0x0000000000000000000000000000000000000812',
          data: `0x${'96'.padStart(64, '0')}`,
        },
        '0x33d2d40',
      ],
    });
  });

  it('maps an RPC rate limit to a bounded reason', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(
      rpcResponse({ jsonrpc: '2.0', id: 1, error: { message: 'rate limit exceeded' } })
    );

    await expect(readHypercoreReserveAtPinnedBlock(150)).rejects.toThrow(
      'HYPERCORE_RPC_RATE_LIMITED'
    );
  });
});
