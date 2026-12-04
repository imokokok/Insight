import { getX402Config, parseX402Config, X402_MCP_ROUTE } from '@/lib/api/x402/config';
import { priceAtomicForTool } from '@/lib/api/x402/mcpBridge';
import {
  getMcpX402HttpServer,
  MCP_INDEXER_QUOTE_TOOL,
  X402PaymentRailUnavailableError,
} from '@/lib/api/x402/resourceServer';

import { GET } from '../route';

jest.mock('@/lib/api/x402/config', () => {
  const actual = jest.requireActual('@/lib/api/x402/config');
  return { ...actual, getX402Config: jest.fn() };
});

jest.mock('@/lib/api/x402/mcpBridge', () => ({
  priceAtomicForTool: jest.fn(() => '40000'),
}));

jest.mock('@/lib/api/x402/resourceServer', () => {
  class X402PaymentRailUnavailableError extends Error {
    networks: readonly string[];

    constructor(networks: readonly string[]) {
      super(`No supported rail: ${networks.join(', ')}`);
      this.name = 'X402PaymentRailUnavailableError';
      this.networks = networks;
    }
  }

  return {
    getMcpX402HttpServer: jest.fn(),
    MCP_INDEXER_QUOTE_TOOL: 'trade_guard',
    X402PaymentRailUnavailableError,
  };
});

const PAY_TO = '0xAbC0000000000000000000000000000000000001';
const getServerMock = getMcpX402HttpServer as jest.Mock;
const getConfigMock = getX402Config as jest.Mock;

function config() {
  return parseX402Config({
    X402_ENABLED: 'true',
    X402_EVM_ENABLED: 'true',
    X402_NETWORK: 'eip155:8453',
    X402_EVM_NETWORKS: 'eip155:1,eip155:8453',
    X402_PAY_TO: PAY_TO,
    X402_FACILITATOR_URL: 'https://facilitator.example',
  });
}

describe('x402 discovery route', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getConfigMock.mockReturnValue(config());
  });

  it('publishes only facilitator-supported networks for the unified MCP product', async () => {
    getServerMock.mockResolvedValue({
      routes: {
        [X402_MCP_ROUTE]: {
          accepts: [{ network: 'eip155:8453' }],
        },
      },
    });

    const response = await GET();
    const manifest = (await response.json()) as {
      resources: Array<{ url: string; accepts: Array<{ network: string }> }>;
    };

    expect(response.status).toBe(200);
    expect(manifest.resources).toHaveLength(1);
    expect(manifest.resources[0]?.url).toBe('https://www.oracleinsight.xyz/api/mcp');
    expect(manifest.resources[0]?.accepts.map((entry) => entry.network)).toEqual(['eip155:8453']);
    expect(getServerMock).toHaveBeenCalledTimes(1);
    expect(priceAtomicForTool).toHaveBeenCalledWith(MCP_INDEXER_QUOTE_TOOL, {
      op: 'check_safety',
    });
  });

  it('returns 503 instead of listing a product when no configured rail is available', async () => {
    getServerMock.mockRejectedValue(new X402PaymentRailUnavailableError(['eip155:1']));

    const response = await GET();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'X402_PAYMENT_RAIL_UNAVAILABLE',
      message: 'No x402 payment rail is available.',
    });
  });
});
