import {
  createTelegramAssessmentEvidenceContract,
  isValidInsightScenarioEvidenceContract,
} from '@/lib/telegram/evidence-contract';
import {
  collectSolanaKaminoPilotEvidence,
  SOLANA_KAMINO_PILOT_IDENTITY,
  verifySolanaKaminoPilotEvidence,
} from '@/lib/telegram/solana-kamino-pilot';

const NOW = new Date();
const NOW_SECONDS = Math.floor(NOW.getTime() / 1_000);
const RPC_ENDPOINT = 'https://solana-mainnet.example/rpc';
const SCOPE_FEED = 'So11111111111111111111111111111111111111112';
const SCOPE_MAPPING = 'Vote111111111111111111111111111111111111111';
const SOURCE_ACCOUNT = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const PRICE_INDEX = 3;
const FIXED_SCALE = 1n << 60n;

function decodeBase58(value: string): Uint8Array {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const character of value) {
    const digit = alphabet.indexOf(character);
    if (digit < 0) throw new Error(`Invalid base58 fixture: ${value}`);
    number = number * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (number > 0n) {
    bytes.push(Number(number & 0xffn));
    number >>= 8n;
  }
  bytes.reverse();
  let leadingZeroes = 0;
  while (leadingZeroes < value.length && value[leadingZeroes] === '1') leadingZeroes += 1;
  const decoded = new Uint8Array(leadingZeroes + bytes.length);
  decoded.set(bytes, leadingZeroes);
  if (decoded.byteLength !== 32) throw new Error(`Invalid public key fixture: ${value}`);
  return decoded;
}

function writeKey(data: Uint8Array, offset: number, value: string): void {
  data.set(decodeBase58(value), offset);
}

function writeU64(data: Uint8Array, offset: number, value: bigint): void {
  new DataView(data.buffer, data.byteOffset, data.byteLength).setBigUint64(offset, value, true);
}

function writeU32(data: Uint8Array, offset: number, value: number): void {
  new DataView(data.buffer, data.byteOffset, data.byteLength).setUint32(offset, value, true);
}

function writeU128(data: Uint8Array, offset: number, value: bigint): void {
  writeU64(data, offset, value & ((1n << 64n) - 1n));
  writeU64(data, offset + 8, value >> 64n);
}

function account(owner: string, data: Uint8Array) {
  return {
    owner,
    executable: false,
    lamports: 1_000_000,
    data: [Buffer.from(data).toString('base64'), 'base64'],
  };
}

function createFixtures(
  options: {
    depositLimit?: bigint;
    coinbasePrice?: string;
    reserveTimestampAgeSeconds?: number;
  } = {}
) {
  const marketData = new Uint8Array(4_664);
  marketData.set(Buffer.from('f6723262489d1c78', 'hex'));
  marketData.set(Buffer.from('USD'), 88);

  const reserveData = new Uint8Array(8_624);
  reserveData.set(Buffer.from('2bf2ccca1af73b7f', 'hex'));
  writeU64(reserveData, 16, 100n);
  writeU32(reserveData, 28, NOW_SECONDS - (options.reserveTimestampAgeSeconds ?? 0));
  writeKey(reserveData, 32, SOLANA_KAMINO_PILOT_IDENTITY.marketAddress);
  writeKey(reserveData, 128, SOLANA_KAMINO_PILOT_IDENTITY.usdcMint);
  writeU64(reserveData, 224, 100_000_000n);
  writeU128(reserveData, 232, 0n);
  writeU128(reserveData, 248, FIXED_SCALE);
  writeU64(reserveData, 264, BigInt(NOW_SECONDS));
  writeU64(reserveData, 272, 6n);
  writeKey(reserveData, 408, SOLANA_KAMINO_PILOT_IDENTITY.tokenProgramId);
  reserveData[4_856] = 0;
  reserveData[4_864] = 0;
  reserveData[4_872] = 80;
  writeU64(reserveData, 5_016, options.depositLimit ?? 1_000_000_000n);
  writeU64(reserveData, 5_096, 60n);
  writeKey(reserveData, 5_112, SCOPE_FEED);
  for (let index = 0; index < 4; index += 1) {
    new DataView(reserveData.buffer).setUint16(5_144 + index * 2, 65_535, true);
    new DataView(reserveData.buffer).setUint16(5_152 + index * 2, 65_535, true);
  }
  new DataView(reserveData.buffer).setUint16(5_144, PRICE_INDEX, true);

  const mintData = new Uint8Array(82);
  mintData[44] = 6;
  mintData[45] = 1;

  const pricesData = new Uint8Array(24_616);
  pricesData.set(Buffer.from('598076dd0648b492', 'hex'));
  writeKey(pricesData, 8, SCOPE_MAPPING);
  const priceOffset = 40 + PRICE_INDEX * 48;
  writeU64(pricesData, priceOffset, 1n);
  writeU64(pricesData, priceOffset + 8, 0n);
  writeU64(pricesData, priceOffset + 16, 102n);
  writeU64(pricesData, priceOffset + 24, BigInt(NOW_SECONDS));

  const mappingsData = new Uint8Array(8 + 512 * 32 + 512);
  mappingsData.set(Buffer.from('28f46e50ffd6f3bc', 'hex'));
  writeKey(mappingsData, 8 + PRICE_INDEX * 32, SOURCE_ACCOUNT);
  mappingsData[8 + 512 * 32 + PRICE_INDEX] = 1;

  return {
    market: account(SOLANA_KAMINO_PILOT_IDENTITY.programId, marketData),
    reserve: account(SOLANA_KAMINO_PILOT_IDENTITY.programId, reserveData),
    mint: account(SOLANA_KAMINO_PILOT_IDENTITY.tokenProgramId, mintData),
    prices: account(SOLANA_KAMINO_PILOT_IDENTITY.scopeProgramId, pricesData),
    mappings: account(SOLANA_KAMINO_PILOT_IDENTITY.scopeProgramId, mappingsData),
    coinbasePrice: options.coinbasePrice ?? '1',
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let consumed = false;
  return {
    ok: status >= 200 && status < 300,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-length' ? String(bytes.byteLength) : null,
    },
    body: {
      getReader: () => ({
        read: async () => {
          if (consumed) return { done: true as const, value: undefined };
          consumed = true;
          return { done: false as const, value: bytes };
        },
        cancel: async () => undefined,
        releaseLock: () => undefined,
      }),
    },
  } as unknown as Response;
}

function createFetch(
  options: {
    reserveOwner?: string;
    replayMismatch?: boolean;
    coinbasePrice?: string;
    depositLimit?: bigint;
    reserveTimestampAgeSeconds?: number;
  } = {}
): jest.MockedFunction<typeof fetch> {
  const fixtures = createFixtures(options);
  let accountReadCount = 0;
  return jest.fn(async (input, init) => {
    const url = String(input);
    if (url === RPC_ENDPOINT) {
      const request = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
        params: unknown[];
      };
      if (request.method === 'getGenesisHash') {
        return jsonResponse({
          jsonrpc: '2.0',
          id: request.id,
          result: SOLANA_KAMINO_PILOT_IDENTITY.genesisHash,
        });
      }
      if (request.method !== 'getMultipleAccounts')
        return jsonResponse({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -1, message: 'unexpected' },
        });

      accountReadCount += 1;
      const addresses = request.params[0] as string[];
      const accounts = addresses.map((_, index) => {
        if (index === 0) return fixtures.market;
        if (index === 1)
          return options.reserveOwner
            ? { ...fixtures.reserve, owner: options.reserveOwner }
            : fixtures.reserve;
        if (index === 2) return fixtures.mint;
        if (index === 3) {
          if (!options.replayMismatch || accountReadCount !== 3) return fixtures.prices;
          const changed = Buffer.from(fixtures.prices.data[0], 'base64');
          changed[40 + PRICE_INDEX * 48] = 2;
          return account(SOLANA_KAMINO_PILOT_IDENTITY.scopeProgramId, Uint8Array.from(changed));
        }
        return fixtures.mappings;
      });
      return jsonResponse({
        jsonrpc: '2.0',
        id: request.id,
        result: {
          context: { slot: 99 + accountReadCount },
          value: accounts,
        },
      });
    }
    if (
      url.startsWith('https://api.coinbase.com/api/v3/brokerage/market/products/USDC-USD/ticker')
    ) {
      const trades = [0, 1, 2].map((age) => ({
        trade_id: `trade-${age}`,
        product_id: 'USDC-USD',
        price: fixtures.coinbasePrice,
        size: '10',
        time: new Date(NOW.getTime() - age * 1_000).toISOString(),
      }));
      return jsonResponse({ trades });
    }
    throw new Error(`Unexpected fixture request: ${url}`);
  }) as jest.MockedFunction<typeof fetch>;
}

describe('Solana Kamino Main Market USDC pilot', () => {
  it('allows only when finalized reserve, Scope, and replayed account identity agree', async () => {
    const fetch = createFetch();
    const result = await collectSolanaKaminoPilotEvidence(50, {
      fetch,
      rpcEndpoints: [RPC_ENDPOINT],
      now: () => NOW,
    });

    expect(result).toMatchObject({ state: 'verified', verdict: 'ALLOW', slot: 102 });
    expect(result.sourceEvidence).toHaveLength(3);
    expect(result.sourceEvidence.every((item) => typeof item.rawPayload === 'string')).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(5); // genesis hash, three account reads, Coinbase window
  });

  it('retries a transient RPC 429 once and still verifies', async () => {
    const inner = createFetch();
    let rpc429s = 0;
    const fetch: jest.MockedFunction<typeof fetch> = jest.fn(async (input, init) => {
      const url = String(input);
      const body = init?.body ? String(init.body) : '';
      if (url === RPC_ENDPOINT && rpc429s === 0 && body.includes('getGenesisHash')) {
        rpc429s += 1;
        return new Response('rate limited', { status: 429 });
      }
      return inner(input, init);
    });
    const result = await collectSolanaKaminoPilotEvidence(50, {
      fetch,
      rpcEndpoints: [RPC_ENDPOINT],
      now: () => NOW,
    });
    expect(result).toMatchObject({ state: 'verified', verdict: 'ALLOW' });
    expect(rpc429s).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(6); // one extra for the retried genesis hash
  });

  it('fails closed when the candidate reserve owner does not match Kamino', async () => {
    const result = await collectSolanaKaminoPilotEvidence(50, {
      fetch: createFetch({ reserveOwner: '11111111111111111111111111111111' }),
      rpcEndpoints: [RPC_ENDPOINT],
      now: () => NOW,
    });

    expect(result).toMatchObject({ state: 'unavailable', verdict: 'CAUTION', sourceEvidence: [] });
  });

  it('withholds ALLOW when the Scope account changes during the bounded replay', async () => {
    const result = await collectSolanaKaminoPilotEvidence(50, {
      fetch: createFetch({ replayMismatch: true }),
      rpcEndpoints: [RPC_ENDPOINT],
      now: () => NOW,
    });

    expect(result).toMatchObject({ state: 'unavailable', verdict: 'CAUTION', sourceEvidence: [] });
  });

  it('blocks when the independent Coinbase USDC price disagrees with Kamino', async () => {
    const result = await collectSolanaKaminoPilotEvidence(50, {
      fetch: createFetch({ coinbasePrice: '1.01' }),
      rpcEndpoints: [RPC_ENDPOINT],
      now: () => NOW,
    });

    expect(result).toMatchObject({ state: 'conflict', verdict: 'BLOCK' });
    expect(result.reasons).toContain(
      'Kamino Scope, cached reserve price, and independent Coinbase USDC price disagree.'
    );
  });

  it('blocks a supply amount that exceeds remaining deposit capacity', async () => {
    const fetch = createFetch({ depositLimit: 100_000_000n });
    const result = await collectSolanaKaminoPilotEvidence(50, {
      fetch,
      rpcEndpoints: [RPC_ENDPOINT],
      now: () => NOW,
    });

    expect(result).toMatchObject({ state: 'verified', verdict: 'BLOCK' });
    expect(result.reasons).toContain(
      'The declared supply exceeds the reserve deposit capacity remaining at this snapshot.'
    );
  });

  it('re-reads matching finalized accounts and the Coinbase window before accepting signed evidence', async () => {
    const collected = await collectSolanaKaminoPilotEvidence(50, {
      fetch: createFetch(),
      rpcEndpoints: [RPC_ENDPOINT],
      now: () => NOW,
    });
    expect(collected.verdict).toBe('ALLOW');
    const input = {
      protocolId: 'kamino-lend-main-usdc',
      chainId: 0,
      action: 'supply',
      collateralSymbol: 'USDC',
      loanSymbol: 'USDC',
      collateralValueUsd: 50,
      debtValueUsd: 0,
    };
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'base_lending',
      input,
      assessment: {
        evaluatedAt: NOW.toISOString(),
        market: { parameterSource: 'kamino-main-usdc-reserve' },
        scope: { chainId: 0, protocolId: 'kamino-lend-main-usdc' },
        chainReadWindow: { chainId: 0, startBlock: '102', endBlock: '102' },
        sourceEvidence: collected.sourceEvidence,
      },
    });
    const request = { scenario: 'base_lending', input };

    expect(isValidInsightScenarioEvidenceContract(contract, request, NOW.getTime())).toBe(true);
    const wrongMarket = JSON.parse(JSON.stringify(contract)) as typeof contract;
    const protocolObservation = wrongMarket.observations.find(
      (row) => row.provider === 'kamino-main-usdc-reserve'
    );
    if (!protocolObservation || !protocolObservation.source)
      throw new Error('Kamino protocol evidence fixture missing');
    protocolObservation.source.marketId = 'solana:wrong-market';
    expect(isValidInsightScenarioEvidenceContract(wrongMarket, request, NOW.getTime())).toBe(false);
    await expect(
      verifySolanaKaminoPilotEvidence(contract, {
        fetchImpl: createFetch(),
        rpcEndpoints: [RPC_ENDPOINT],
        nowMs: NOW.getTime(),
      })
    ).resolves.toBe(true);

    const changedAccountFetch = createFetch({ replayMismatch: true });
    await expect(
      verifySolanaKaminoPilotEvidence(contract, {
        fetchImpl: changedAccountFetch,
        rpcEndpoints: [RPC_ENDPOINT],
        nowMs: NOW.getTime(),
      })
    ).resolves.toBe(false);
  });

  it('preserves a stale result as a verifiable non-ALLOW record', async () => {
    const result = await collectSolanaKaminoPilotEvidence(50, {
      fetch: createFetch({ reserveTimestampAgeSeconds: 120 }),
      rpcEndpoints: [RPC_ENDPOINT],
      now: () => NOW,
    });
    expect(result).toMatchObject({ state: 'stale', verdict: 'BLOCK' });

    const input = {
      protocolId: 'kamino-lend-main-usdc',
      chainId: 0,
      action: 'supply',
      collateralSymbol: 'USDC',
      loanSymbol: 'USDC',
      collateralValueUsd: 50,
      debtValueUsd: 0,
    };
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'base_lending',
      input,
      assessment: {
        evaluatedAt: NOW.toISOString(),
        market: { parameterSource: 'kamino-solana-pilot' },
        scope: { chainId: 0, protocolId: 'kamino-lend-main-usdc' },
        chainReadWindow: { chainId: 0, startBlock: '102', endBlock: '102' },
        sourceEvidence: result.sourceEvidence,
      },
    });
    expect(contract.observations).toContainEqual(
      expect.objectContaining({ kind: 'protocol_parameters', status: 'STALE' })
    );
    expect(
      isValidInsightScenarioEvidenceContract(
        contract,
        { scenario: 'base_lending', input },
        NOW.getTime()
      )
    ).toBe(true);
    await expect(
      verifySolanaKaminoPilotEvidence(contract, {
        fetchImpl: createFetch({ reserveTimestampAgeSeconds: 120 }),
        rpcEndpoints: [RPC_ENDPOINT],
        nowMs: NOW.getTime(),
      })
    ).resolves.toBe(true);
  });
});
