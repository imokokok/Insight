import { hashTypedData, keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { verifyPolymarketAssessmentAttestation } from '../assessment-attestation';

const signer = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const DOMAIN = {
  name: 'Insight Polymarket Market Assessment',
  version: '1',
  chainId: 1,
} as const;
const TYPES = {
  PolymarketMarketAssessment: [
    { name: 'assessmentHash', type: 'bytes32' },
    { name: 'marketId', type: 'string' },
    { name: 'outcome', type: 'string' },
    { name: 'verdict', type: 'uint8' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
    .join(',')}}`;
}

describe('verifyPolymarketAssessmentAttestation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    Reflect.deleteProperty(globalThis, 'fetch');
  });

  it('verifies the assessment hash, EIP-712 signature, and trusted production key', async () => {
    const issuedAt = 1_795_000_000;
    jest.spyOn(Date, 'now').mockReturnValue((issuedAt + 30) * 1000);
    const assessment = {
      schema: 'insight.polymarket-market-assessment.v1' as const,
      verdict: 'ALLOW' as const,
      evaluatedAt: new Date(issuedAt * 1000).toISOString(),
      market: { id: 'market-1', question: 'Will X happen?' },
      outcome: { name: 'Yes', probability: 0.6 },
      quotes: null,
      checks: [],
      reasons: [],
      disclosure: 'Read-only market assessment.',
    };
    const assessmentHash = keccak256(toBytes(canonical(assessment)));
    const message = {
      assessmentHash,
      marketId: 'market-1',
      outcome: 'Yes',
      verdict: 0,
      issuedAt: BigInt(issuedAt),
      validUntil: BigInt(issuedAt + 60),
      schemaVersion: 1n,
    };
    const typedData = {
      domain: DOMAIN,
      types: TYPES,
      primaryType: 'PolymarketMarketAssessment' as const,
      message,
    };
    const signature = await signer.signTypedData(typedData);
    const envelope = {
      schema: 'insight.polymarket-market-assessment-attestation.v1',
      decisionHash: assessmentHash,
      attestation: {
        type: 'PolymarketMarketAssessment',
        schemaVersion: 1,
        uid: hashTypedData(typedData),
        attester: signer.address,
        signedAt: new Date(issuedAt * 1000).toISOString(),
        validForSeconds: 60,
        signature,
        data: {
          assessmentHash,
          marketId: 'market-1',
          outcome: 'Yes',
          verdict: 0,
          issuedAt,
          validUntil: issuedAt + 60,
          schemaVersion: 1,
        },
      },
    };
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: jest.fn(
        async () =>
          ({
            ok: true,
            json: async () => ({
              public_keys: [
                {
                  key_id: 'insight-production',
                  public_key: signer.address,
                  validFrom: '2026-01-01',
                  validUntil: null,
                  revoked: false,
                  role: 'attester',
                },
              ],
              revoked_keys: [],
            }),
          }) as Response
      ),
    });

    await expect(
      verifyPolymarketAssessmentAttestation(assessment, envelope)
    ).resolves.toMatchObject({
      valid: true,
      signer: signer.address,
      keyId: 'insight-production',
      validUntil: new Date((issuedAt + 60) * 1000).toISOString(),
    });
  });

  it('rejects when the displayed assessment was changed after signing', async () => {
    const envelope = {
      schema: 'insight.polymarket-market-assessment-attestation.v1',
      decisionHash: `0x${'00'.repeat(32)}`,
      attestation: {
        type: 'PolymarketMarketAssessment',
        schemaVersion: 1,
        uid: `0x${'00'.repeat(32)}`,
        attester: signer.address,
        signedAt: new Date('2026-11-29T00:00:00.000Z').toISOString(),
        validForSeconds: 60,
        signature: `0x${'00'.repeat(65)}`,
        data: {
          assessmentHash: `0x${'00'.repeat(32)}`,
          marketId: 'market-1',
          outcome: 'Yes',
          verdict: 0,
          issuedAt: 1_795_000_000,
          validUntil: 1_795_000_060,
          schemaVersion: 1,
        },
      },
    };
    const assessment = {
      schema: 'insight.polymarket-market-assessment.v1' as const,
      verdict: 'ALLOW' as const,
      evaluatedAt: '2026-11-29T00:00:00.000Z',
      market: { id: 'market-1' },
      outcome: { name: 'Yes', probability: 0.6 },
      quotes: null,
      checks: [],
      reasons: [],
      disclosure: 'Changed text.',
    };

    await expect(verifyPolymarketAssessmentAttestation(assessment, envelope)).rejects.toThrow(
      'Signed assessment fields do not match the displayed assessment.'
    );
  });
});
