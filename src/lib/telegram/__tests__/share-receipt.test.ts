import { hashTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  HYPERLIQUID_OUTCOME_DOMAIN,
  HYPERLIQUID_OUTCOME_TYPES,
} from '../../../../telegram-bot/src/hyperliquid-outcome-assessment';
import {
  KALSHI_GUARD_DOMAIN,
  KALSHI_GUARD_TYPES,
} from '../../../../telegram-bot/src/kalshi-assessment';
import {
  MULTI_OUTCOME_ASSESSMENT_DOMAIN,
  MULTI_OUTCOME_ASSESSMENT_TYPES,
} from '../../../../telegram-bot/src/multi-outcome-assessment';
import {
  INSIGHT_POLYMARKET_GUARD_DOMAIN,
  INSIGHT_POLYMARKET_GUARD_TYPES,
} from '../polymarket-guard-verification';
import {
  INSIGHT_POLYMARKET_MARKET_ASSESSMENT_DOMAIN,
  INSIGHT_POLYMARKET_MARKET_ASSESSMENT_TYPES,
} from '../polymarket-market-verification';
import {
  buildTelegramVerifyUrl,
  buildTelegramShareUrl,
  decodeTelegramShareReceipt,
  encodeTelegramScenarioShareReceipt,
  encodeTelegramShareReceipt,
  verifyTelegramShareReceipt,
} from '../share-receipt';

const DOMAIN = { name: 'Insight Telegram Read-only Assessment', version: '1' } as const;
const TYPES = {
  TelegramScenarioAssessment: [
    { name: 'assessmentHash', type: 'bytes32' },
    { name: 'scenario', type: 'string' },
    { name: 'verdict', type: 'uint8' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;

const signer = privateKeyToAccount(`0x${'47'.repeat(32)}` as `0x${string}`);
const now = 1_800_000_000;

async function signedMarketDecision(
  family:
    | 'kalshi_guard'
    | 'polymarket_guard'
    | 'polymarket_outcome'
    | 'hip4_outcome'
    | 'multi_outcome'
) {
  const common = {
    assessmentHash: `0x${'cd'.repeat(32)}` as `0x${string}`,
    verdict: 1 as const,
    issuedAt: now - 10,
    validUntil: now + 50,
    schemaVersion: 1,
  };
  let type: string;
  let data: Record<string, unknown>;
  let typedData:
    | ReturnType<typeof kalshiTypedData>
    | ReturnType<typeof polymarketGuardTypedData>
    | ReturnType<typeof polymarketOutcomeTypedData>
    | ReturnType<typeof hip4TypedData>
    | ReturnType<typeof multiOutcomeTypedData>;
  switch (family) {
    case 'kalshi_guard':
      type = 'KalshiGuardDecision';
      data = {
        ...common,
        protocolId: 'kalshi-prediction-mainnet',
        marketTicker: 'TEST-MARKET',
        action: 'buy_yes',
      };
      typedData = kalshiTypedData(data);
      break;
    case 'polymarket_guard':
      type = 'PolymarketGuardDecision';
      data = {
        ...common,
        protocolId: 'polymarket-prediction-mainnet',
        marketSlug: 'test-market',
        action: 'buy_up',
      };
      typedData = polymarketGuardTypedData(data);
      break;
    case 'polymarket_outcome':
      type = 'PolymarketMarketAssessment';
      data = { ...common, marketId: '0xmarket', outcome: 'Yes' };
      typedData = polymarketOutcomeTypedData(data);
      break;
    case 'hip4_outcome':
      type = 'HyperliquidOutcomeDecision';
      data = {
        ...common,
        protocolId: 'hyperliquid-hip4-outcomes-mainnet',
        outcomeId: 42,
        action: 'buy_side_0',
      };
      typedData = hip4TypedData(data);
      break;
    case 'multi_outcome':
      type = 'MultiOutcomeMarketAssessment';
      data = { ...common, venue: 'polymarket', network: 'polygon-mainnet', groupId: 'test-group' };
      typedData = multiOutcomeTypedData(data);
      break;
  }
  const attestation = {
    type,
    schemaVersion: 1,
    uid: hashTypedData(typedData),
    attester: signer.address,
    signature: await signer.signTypedData(typedData),
    data,
  };
  switch (family) {
    case 'kalshi_guard':
      return {
        schema: 'insight.kalshi-guard-decision.v1',
        guard: { sensitiveReason: 'do not share' },
        attestation,
      };
    case 'polymarket_guard':
      return {
        schema: 'insight.polymarket-guard-decision.v1',
        guard: { sensitiveReason: 'do not share' },
        attestation,
      };
    case 'polymarket_outcome':
      return {
        assessment: {
          schema: 'insight.polymarket-market-assessment.v1',
          sensitiveReason: 'do not share',
        },
        attestation: {
          schema: 'insight.polymarket-market-assessment-attestation.v1',
          decisionHash: common.assessmentHash,
          attestation,
        },
      };
    case 'hip4_outcome':
      return {
        schema: 'insight.hyperliquid-hip4-outcome-decision.v1',
        guard: { sensitiveReason: 'do not share' },
        attestation,
      };
    case 'multi_outcome':
      return {
        assessment: {
          schema: 'insight.multi-outcome-market-assessment.v1',
          sensitiveReason: 'do not share',
        },
        attestation: {
          schema: 'insight.multi-outcome-market-assessment-attestation.v1',
          decisionHash: common.assessmentHash,
          attestation,
        },
      };
  }
}

function kalshiTypedData(data: Record<string, unknown>) {
  return {
    domain: KALSHI_GUARD_DOMAIN,
    types: KALSHI_GUARD_TYPES,
    primaryType: 'KalshiGuardDecision' as const,
    message: {
      assessmentHash: data.assessmentHash as `0x${string}`,
      protocolId: String(data.protocolId),
      marketTicker: String(data.marketTicker),
      action: String(data.action),
      verdict: Number(data.verdict) as 0 | 1 | 2,
      issuedAt: BigInt(Number(data.issuedAt)),
      validUntil: BigInt(Number(data.validUntil)),
      schemaVersion: 1n,
    },
  };
}

function polymarketGuardTypedData(data: Record<string, unknown>) {
  return {
    domain: INSIGHT_POLYMARKET_GUARD_DOMAIN,
    types: INSIGHT_POLYMARKET_GUARD_TYPES,
    primaryType: 'PolymarketGuardDecision' as const,
    message: {
      assessmentHash: data.assessmentHash as `0x${string}`,
      protocolId: String(data.protocolId),
      marketSlug: String(data.marketSlug),
      action: String(data.action),
      verdict: Number(data.verdict) as 0 | 1 | 2,
      issuedAt: BigInt(Number(data.issuedAt)),
      validUntil: BigInt(Number(data.validUntil)),
      schemaVersion: 1n,
    },
  };
}

function polymarketOutcomeTypedData(data: Record<string, unknown>) {
  return {
    domain: INSIGHT_POLYMARKET_MARKET_ASSESSMENT_DOMAIN,
    types: INSIGHT_POLYMARKET_MARKET_ASSESSMENT_TYPES,
    primaryType: 'PolymarketMarketAssessment' as const,
    message: {
      assessmentHash: data.assessmentHash as `0x${string}`,
      marketId: String(data.marketId),
      outcome: String(data.outcome),
      verdict: Number(data.verdict) as 0 | 1 | 2,
      issuedAt: BigInt(Number(data.issuedAt)),
      validUntil: BigInt(Number(data.validUntil)),
      schemaVersion: 1n,
    },
  };
}

function hip4TypedData(data: Record<string, unknown>) {
  return {
    domain: HYPERLIQUID_OUTCOME_DOMAIN,
    types: HYPERLIQUID_OUTCOME_TYPES,
    primaryType: 'HyperliquidOutcomeDecision' as const,
    message: {
      assessmentHash: data.assessmentHash as `0x${string}`,
      protocolId: String(data.protocolId),
      outcomeId: BigInt(Number(data.outcomeId)),
      action: String(data.action),
      verdict: Number(data.verdict) as 0 | 1 | 2,
      issuedAt: BigInt(Number(data.issuedAt)),
      validUntil: BigInt(Number(data.validUntil)),
      schemaVersion: 1n,
    },
  };
}

function multiOutcomeTypedData(data: Record<string, unknown>) {
  return {
    domain: MULTI_OUTCOME_ASSESSMENT_DOMAIN,
    types: MULTI_OUTCOME_ASSESSMENT_TYPES,
    primaryType: 'MultiOutcomeMarketAssessment' as const,
    message: {
      assessmentHash: data.assessmentHash as `0x${string}`,
      venue: String(data.venue),
      network: String(data.network),
      groupId: String(data.groupId),
      verdict: Number(data.verdict) as 0 | 1 | 2,
      issuedAt: BigInt(Number(data.issuedAt)),
      validUntil: BigInt(Number(data.validUntil)),
      schemaVersion: 1n,
    },
  };
}

async function signedDecision() {
  const data = {
    assessmentHash: `0x${'ab'.repeat(32)}`,
    scenario: 'hyperliquid_perps',
    verdict: 1,
    issuedAt: now - 10,
    validUntil: now - 10 + 30 * 86_400,
    schemaVersion: 2,
  };
  const typedData = {
    domain: DOMAIN,
    types: TYPES,
    primaryType: 'TelegramScenarioAssessment' as const,
    message: {
      ...data,
      assessmentHash: data.assessmentHash as `0x${string}`,
      verdict: data.verdict as 0 | 1 | 2,
      issuedAt: BigInt(data.issuedAt),
      validUntil: BigInt(data.validUntil),
      schemaVersion: 2n,
    },
  };
  return {
    schema: 'insight.telegram-scenario-assessment.v2',
    scenario: data.scenario,
    assessment: {
      request: { input: { accountAddressHash: `0x${'cd'.repeat(32)}` } },
      secretPositionAmount: '999999',
    },
    attestation: {
      type: 'TelegramScenarioAssessment',
      schemaVersion: 2,
      uid: hashTypedData(typedData),
      attester: signer.address,
      signature: await signer.signTypedData(typedData),
      data,
    },
  };
}

function keyRegistry(publicKey: string) {
  return {
    public_keys: [
      {
        key_id: 'insight-telegram-test',
        public_key: publicKey,
        validFrom: '2026-01-01',
        validUntil: null,
        revoked: false,
        role: 'attester',
      },
    ],
    revoked_keys: [],
  };
}

describe('Telegram scenario share receipt', () => {
  it('shares only signed verdict metadata and verifies it against the trusted registry', async () => {
    const decision = await signedDecision();
    const encoded = encodeTelegramScenarioShareReceipt(decision);

    expect(encoded).toBeTruthy();
    const receipt = decodeTelegramShareReceipt(encoded!);
    expect(
      receipt?.schema === 'insight.telegram-scenario-share.v1' && receipt.attestation.data
    ).toMatchObject({
      scenario: 'hyperliquid_perps',
      verdict: 1,
    });
    expect(JSON.stringify(receipt)).not.toContain('accountAddressHash');
    expect(JSON.stringify(receipt)).not.toContain('secretPositionAmount');

    await expect(
      verifyTelegramShareReceipt(receipt, keyRegistry(signer.address), now)
    ).resolves.toMatchObject({
      signatureValid: true,
      trustedSigner: true,
      keyId: 'insight-telegram-test',
      expired: false,
      scenario: 'hyperliquid_perps',
      verdict: 1,
    });
  });

  it('builds a Telegram share link to the local verifier without including report inputs', async () => {
    const decision = await signedDecision();
    const share = buildTelegramShareUrl(decision, 'https://www.oracleinsight.xyz/', 'zh');
    const directVerify = buildTelegramVerifyUrl(decision, 'https://www.oracleinsight.xyz/', 'zh');

    expect(share).toBeTruthy();
    expect(directVerify).toBeTruthy();
    const shareUrl = new URL(share!);
    expect(shareUrl.origin).toBe('https://t.me');
    const verifyUrl = new URL(shareUrl.searchParams.get('url')!);
    expect(verifyUrl.toString()).toBe(directVerify);
    expect(verifyUrl.pathname).toBe('/verify');
    expect(verifyUrl.searchParams.get('lang')).toBe('zh');
    const shareText = shareUrl.searchParams.get('text') ?? '';
    expect(shareText).toContain('https://t.me/InsightMarketCheckBot?start=share_hyperliquid_perps');
    expect(shareText).not.toContain('accountAddressHash');
    expect(shareText).not.toContain('secretPositionAmount');
    const receipt = decodeTelegramShareReceipt(verifyUrl.searchParams.get('telegramReceipt')!);
    expect(JSON.stringify(receipt)).not.toContain('secretPositionAmount');
    expect(buildTelegramShareUrl(decision, 'http://localhost:3000', 'en')).toBeNull();
  });

  it('preserves signature validity separately from key trust and expiry', async () => {
    const decision = await signedDecision();
    const receipt = decodeTelegramShareReceipt(encodeTelegramScenarioShareReceipt(decision)!);

    await expect(
      verifyTelegramShareReceipt(receipt, { public_keys: [] }, now)
    ).resolves.toMatchObject({
      signatureValid: true,
      trustedSigner: false,
      keyId: null,
      expired: false,
    });
    await expect(
      verifyTelegramShareReceipt(receipt, keyRegistry(signer.address), now + 31 * 86_400)
    ).resolves.toMatchObject({ signatureValid: true, trustedSigner: true, expired: true });
  });

  it('rejects tampered, malformed, oversized, and wrong-schema receipts', async () => {
    const decision = await signedDecision();
    const encoded = encodeTelegramScenarioShareReceipt(decision)!;
    const receipt = decodeTelegramShareReceipt(encoded)!;
    const tampered = {
      ...receipt,
      attestation: {
        ...receipt.attestation,
        data: { ...receipt.attestation.data, verdict: 2 as const },
      },
    };

    await expect(
      verifyTelegramShareReceipt(tampered, keyRegistry(signer.address), now)
    ).rejects.toThrow('TELEGRAM_SHARE_UID_MISMATCH');
    expect(decodeTelegramShareReceipt(`${encoded}!`)).toBeNull();
    expect(decodeTelegramShareReceipt('A'.repeat(4_097))).toBeNull();
    expect(encodeTelegramScenarioShareReceipt({ ...decision, schema: 'other' })).toBeNull();
  });

  it('shares and verifies every fixed prediction-market signature family without private report data', async () => {
    const families = [
      'kalshi_guard',
      'polymarket_guard',
      'polymarket_outcome',
      'hip4_outcome',
      'multi_outcome',
    ] as const;
    for (const family of families) {
      const decision = await signedMarketDecision(family);
      const encoded = encodeTelegramShareReceipt({ schema: 'private-report', decision });
      expect(encoded).toBeTruthy();
      const receipt = decodeTelegramShareReceipt(encoded!);
      expect(receipt && 'family' in receipt && receipt.family).toBe(family);
      expect(JSON.stringify(receipt)).not.toContain('sensitiveReason');
      await expect(
        verifyTelegramShareReceipt(receipt, keyRegistry(signer.address), now)
      ).resolves.toMatchObject({
        signatureValid: true,
        trustedSigner: true,
        expired: false,
        family,
      });
      const share = buildTelegramShareUrl({ decision }, 'https://www.oracleinsight.xyz/', 'zh');
      expect(share).toContain('https://t.me/share/url?');
      expect(new URL(share!).searchParams.get('text')).toContain(
        'https://t.me/InsightMarketCheckBot?start=share_prediction_market'
      );
    }
  });

  it('rejects tampered signed prediction identifiers and unknown signature families', async () => {
    const decision = await signedMarketDecision('kalshi_guard');
    const encoded = encodeTelegramShareReceipt(decision)!;
    const receipt = decodeTelegramShareReceipt(encoded)!;
    if (!('family' in receipt)) throw new Error('Prediction receipt expected');
    const tampered = {
      ...receipt,
      attestation: {
        ...receipt.attestation,
        data: { ...receipt.attestation.data, action: 'buy_no' },
      },
    };
    await expect(
      verifyTelegramShareReceipt(tampered, keyRegistry(signer.address), now)
    ).rejects.toThrow('TELEGRAM_SHARE_UID_MISMATCH');
    expect(
      decodeTelegramShareReceipt(
        Buffer.from(JSON.stringify({ ...receipt, family: 'unrecognized' }), 'utf8').toString(
          'base64url'
        )
      )
    ).toBeNull();
  });
});
