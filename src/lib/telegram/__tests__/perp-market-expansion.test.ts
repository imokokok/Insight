import { keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { readExpandedPerpMarket } from '@/lib/perps/expandedPerpMarketData';
import { readLighterPerpMarket } from '@/lib/perps/lighterMarketData';

import { buildKeyRegistryConfig } from '../../attestations/keyRegistryConfig';
import { verifyInsightTelegramScenarioAssessment } from '../bot-verification';
import {
  createTelegramScenarioAssessment,
  TelegramScenarioInputSchema,
} from '../scenario-assessment';

jest.mock('@/lib/attestations/attesterAccount', () => {
  const { privateKeyToAccount: accountFromKey } = jest.requireActual('viem/accounts');
  const account = accountFromKey(`0x${'47'.repeat(32)}`);
  return {
    getAttesterAccount: async () => ({
      address: account.address,
      signTypedData: account.signTypedData.bind(account),
    }),
  };
});

jest.mock('@/lib/perps/lighterMarketData', () => ({ readLighterPerpMarket: jest.fn() }));
jest.mock('@/lib/perps/expandedPerpMarketData', () => ({ readExpandedPerpMarket: jest.fn() }));

const lighterRead = readLighterPerpMarket as jest.MockedFunction<typeof readLighterPerpMarket>;
const expandedRead = readExpandedPerpMarket as jest.MockedFunction<typeof readExpandedPerpMarket>;
const signer = privateKeyToAccount(`0x${'47'.repeat(32)}`);

const nowMs = Date.now();
const retrievedAt = new Date(nowMs).toISOString();

function descriptor(args: {
  kind: 'venue_market' | 'oracle_assessment';
  provider: string;
  marketId: string;
  assetIds: string[];
  endpoint: string;
  maxAgeSeconds?: number;
  observedAt?: string;
  verificationStatus?: 'passed' | 'failed' | 'not_attempted';
  reference?: string | null;
}) {
  const rawPayload = JSON.stringify({ provider: args.provider, price: 100, at: args.observedAt });
  return {
    kind: args.kind,
    provider: args.provider,
    retrievedAt,
    observedAt: args.observedAt ?? new Date(nowMs - 1_000).toISOString(),
    source: {
      sourceType: 'http_api' as const,
      sourceId: args.provider,
      endpoint: args.endpoint,
      contractAddress: null,
      method: 'GET public reference',
      schemaVersion: 'perp-evidence-v1',
      marketId: args.marketId,
      assetIds: args.assetIds,
    },
    rawPayload,
    payloadLocator: args.endpoint,
    payloadDigest: keccak256(toBytes(rawPayload)),
    maxAgeSeconds: args.maxAgeSeconds ?? 30,
    verification: {
      method: 'api_payload_replay' as const,
      status: args.verificationStatus ?? 'passed',
      reference: args.reference === undefined ? 'Independent spot reference' : args.reference,
      independent: true,
    },
  };
}

function lighterVenue(marketId: number, asset: 'BTC' | 'ETH') {
  return descriptor({
    kind: 'venue_market',
    provider: 'lighter-orderbook-api',
    marketId: `lighter:perp:${marketId}:${asset}`,
    assetIds: [`lighter:market:${marketId}`, `lighter:asset:${asset}`],
    endpoint: `https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails?market_id=${marketId}`,
  });
}

function benchmark(asset: string, overrides: Partial<Parameters<typeof descriptor>[0]> = {}) {
  if (asset === 'HYPE') {
    return descriptor({
      kind: 'oracle_assessment',
      provider: 'coingecko-simple-price:hyperliquid',
      marketId: 'coingecko:asset:hyperliquid',
      assetIds: ['coingecko:asset:hyperliquid'],
      endpoint: 'https://api.coingecko.com/api/v3/simple/price?ids=hyperliquid',
      maxAgeSeconds: 60,
      ...overrides,
    });
  }
  return descriptor({
    kind: 'oracle_assessment',
    provider: `coinbase-exchange-ticker:${asset}-USD`,
    marketId: `coinbase:spot:${asset}-USD`,
    assetIds: [`coinbase:product:${asset}-USD`],
    endpoint: `https://api.exchange.coinbase.com/products/${asset}-USD/ticker`,
    ...overrides,
  });
}

function readResult(
  venue: ReturnType<typeof descriptor>,
  reference?: ReturnType<typeof descriptor>
) {
  return {
    status: 'VERIFIED',
    decision: 'ALLOW',
    allowEligible: true,
    reasons: ['independent reference within bounds'],
    sourceEvidence: reference ? [venue, reference] : [venue],
    freshnessSeconds: 1,
    observedAt: new Date(nowMs - 1_000).toISOString(),
    retrievedAt,
    marketId: venue.source.marketId,
    benchmark: reference ? { provider: reference.provider } : null,
    markPrice: 100,
    indexPrice: 99,
    openInterest: 12,
    bids: [{ price: 99, remaining_base_amount: 2 }],
    asks: [{ price: 101, remaining_base_amount: 2 }],
  };
}

function request(protocolId: string, assetSymbol: string, marginAssetSymbol: 'USDC' | 'USDT') {
  return TelegramScenarioInputSchema.parse({
    scenario: 'hyperliquid_perps',
    input: {
      protocolId,
      action: 'open_long',
      assetSymbol,
      marginAssetSymbol,
      sizeUsd: 600,
      marginValueUsd: 300,
    },
  });
}

async function assessAndVerify(parsed: ReturnType<typeof request>) {
  const decision = await createTelegramScenarioAssessment(parsed);
  const verified = await verifyInsightTelegramScenarioAssessment({
    request: parsed,
    decision,
    keyRegistry: buildKeyRegistryConfig(signer.address),
    verifyEvidenceReplay: async () => true,
  });
  return { decision, verified };
}

beforeEach(() => {
  lighterRead.mockReset();
  expandedRead.mockReset();
});

describe('Telegram perp candidate market expansion', () => {
  it('binds Lighter BTC to market ID 1, keeps SOURCE_REPORTED and verifies the signed result', async () => {
    lighterRead.mockResolvedValue(
      readResult(lighterVenue(1, 'BTC'), benchmark('BTC')) as unknown as Awaited<
        ReturnType<typeof readLighterPerpMarket>
      >
    );
    const parsed = request('lighter-perps-mainnet', 'BTC', 'USDC');
    const { decision, verified } = await assessAndVerify(parsed);

    expect(lighterRead).toHaveBeenCalledWith(
      1,
      globalThis.fetch,
      expect.objectContaining({ expectedAsset: 'BTC' })
    );
    expect(decision.assessment).toMatchObject({
      verdict: 'CAUTION',
      evidenceReview: { status: 'SOURCE_REPORTED', allowEligible: false },
      scope: { marketId: 'lighter:perp:1:BTC', evidenceStatus: 'VERIFIED' },
    });
    expect(decision.assessment.evidenceContract.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'venue_market',
          provider: 'lighter-orderbook-api',
          status: 'SOURCE_REPORTED',
        }),
        expect.objectContaining({
          kind: 'oracle_assessment',
          provider: 'coinbase-exchange-ticker:BTC-USD',
          status: 'SOURCE_REPORTED',
        }),
      ])
    );
    expect(verified.decision.assessment.verdict).toBe('CAUTION');
  });

  it('fails closed on a Lighter asset/market identity mismatch', async () => {
    lighterRead.mockRejectedValue(new Error('LIGHTER_ASSET_MISMATCH'));
    const parsed = request('lighter-perps-mainnet', 'ETH', 'USDC');
    const { decision, verified } = await assessAndVerify(parsed);
    expect(lighterRead).toHaveBeenCalledWith(
      0,
      globalThis.fetch,
      expect.objectContaining({ expectedAsset: 'ETH' })
    );
    expect(decision.assessment.verdict).toBe('BLOCK');
    expect(String(decision.assessment.limitations)).toContain('LIGHTER_ASSET_MISMATCH');
    expect(verified.decision.assessment.verdict).toBe('BLOCK');
  });

  it('withholds ALLOW when the independent benchmark is missing', async () => {
    lighterRead.mockResolvedValue(
      readResult(lighterVenue(1, 'BTC')) as unknown as Awaited<
        ReturnType<typeof readLighterPerpMarket>
      >
    );
    const { decision } = await assessAndVerify(request('lighter-perps-mainnet', 'BTC', 'USDC'));
    expect(decision.assessment.verdict).toBe('CAUTION');
    expect(decision.assessment.evidenceReview.allowEligible).toBe(false);
  });

  it('blocks stale and conflicting Lighter benchmarks', async () => {
    const stale = readResult(
      lighterVenue(1, 'BTC'),
      benchmark('BTC', {
        observedAt: new Date(nowMs - 120_000).toISOString(),
        verificationStatus: 'failed',
      })
    );
    lighterRead.mockResolvedValueOnce(
      stale as unknown as Awaited<ReturnType<typeof readLighterPerpMarket>>
    );
    const staleDecision = await createTelegramScenarioAssessment(
      request('lighter-perps-mainnet', 'BTC', 'USDC')
    );
    expect(staleDecision.assessment.evidenceReview.status).toBe('STALE');
    expect(staleDecision.assessment.verdict).toBe('BLOCK');

    const conflict = readResult(
      lighterVenue(1, 'BTC'),
      benchmark('BTC', {
        verificationStatus: 'failed',
        reference: 'unavailable:benchmark deviation 400bps exceeds 150bps',
      })
    );
    lighterRead.mockResolvedValueOnce(
      conflict as unknown as Awaited<ReturnType<typeof readLighterPerpMarket>>
    );
    const conflictDecision = await createTelegramScenarioAssessment(
      request('lighter-perps-mainnet', 'BTC', 'USDC')
    );
    expect(conflictDecision.assessment.evidenceReview.status).toBe('CONFLICT');
    expect(conflictDecision.assessment.verdict).toBe('BLOCK');
  });

  it('opens HYPE only through the fresh CoinGecko reference and never claims ALLOW', async () => {
    const hypeVenue = descriptor({
      kind: 'venue_market',
      provider: 'hyperliquid-info-api',
      marketId: 'hyperliquid:perp:HYPE:0',
      assetIds: ['hyperliquid:asset:HYPE'],
      endpoint: 'https://api.hyperliquid.xyz/info',
    });
    expandedRead.mockResolvedValue(
      readResult(hypeVenue, benchmark('HYPE')) as unknown as Awaited<
        ReturnType<typeof readExpandedPerpMarket>
      >
    );
    const { decision } = await assessAndVerify(
      request('hyperliquid-perps-mainnet', 'HYPE', 'USDC')
    );
    expect(expandedRead).toHaveBeenCalledWith('hyperliquid', 'HYPE', globalThis.fetch);
    expect(decision.assessment.verdict).toBe('CAUTION');
    expect(String(decision.assessment.limitations)).toContain('CoinGecko HYPE-USD');
  });

  it('admits xyz macro markets through the evidence-bound adapter and never claims ALLOW', async () => {
    const xyzVenue = descriptor({
      kind: 'venue_market',
      provider: 'hyperliquid-info-api',
      marketId: 'xyz:perp:xyz:GOLD:0',
      assetIds: ['xyz:market:xyz:GOLD', 'xyz:assetIndex:0', 'xyz:asset:GOLD'],
      endpoint: 'https://api.hyperliquid.xyz/info',
    });
    const xyzReference = descriptor({
      kind: 'oracle_assessment',
      provider: 'cnbc-quote:@GC.1',
      marketId: 'cnbc:future:@GC.1',
      assetIds: ['commodity:xau'],
      endpoint:
        'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=%40GC.1',
      maxAgeSeconds: 60,
    });
    expandedRead.mockResolvedValue(
      readResult(xyzVenue, xyzReference) as unknown as Awaited<
        ReturnType<typeof readExpandedPerpMarket>
      >
    );
    const parsed = TelegramScenarioInputSchema.parse({
      scenario: 'hyperliquid_perps',
      input: {
        protocolId: 'hyperliquid-hip3-perps-mainnet',
        dex: 'xyz',
        action: 'open_long',
        assetSymbol: 'GOLD',
        marginAssetSymbol: 'USDC',
        sizeUsd: 600,
        marginValueUsd: 300,
      },
    });
    const { decision, verified } = await assessAndVerify(parsed);
    expect(expandedRead).toHaveBeenCalledWith('xyz', 'GOLD', globalThis.fetch);
    expect(verified.decision.assessment.verdict).toBe('CAUTION');
    expect(decision.assessment).toMatchObject({
      verdict: 'CAUTION',
      evidenceReview: { status: 'SOURCE_REPORTED', allowEligible: false },
      scope: { venue: 'xyz', dex: 'xyz', marketId: 'xyz:perp:xyz:GOLD:0' },
    });
    expect(String(decision.assessment.limitations)).toContain('xyz HIP-3 macro markets');
  });

  it('keeps unimplemented venues outside the allowlist', () => {
    for (const [protocolId, assetSymbol] of [
      ['variational-perps-mainnet', 'BTC'],
      ['thorchain-swap-mainnet', 'BTC'],
      ['hypercore-lending-mainnet', 'HYPE'],
    ]) {
      expect(
        TelegramScenarioInputSchema.safeParse({
          scenario: 'hyperliquid_perps',
          input: {
            protocolId,
            action: 'open_long',
            assetSymbol,
            marginAssetSymbol: 'USDC',
            sizeUsd: 600,
            marginValueUsd: 300,
          },
        }).success
      ).toBe(false);
    }
  });
});
