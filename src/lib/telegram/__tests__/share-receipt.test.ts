import { hashTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  buildTelegramVerifyUrl,
  buildTelegramShareUrl,
  decodeTelegramShareReceipt,
  encodeTelegramScenarioShareReceipt,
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
});
