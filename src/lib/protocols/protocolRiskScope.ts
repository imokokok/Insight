/**
 * Protocols with verified D1 risk collection. All other protocols remain deferred.
 * Change this scope only after verifying the corresponding collection sources.
 */
export const PROTOCOL_RISK_D1_PROTOCOL_IDS = ['compound-v3-arbitrum', 'compound-v3-base'] as const;

const scopedProtocolIds = new Set<string>(PROTOCOL_RISK_D1_PROTOCOL_IDS);

export function isProtocolRiskD1Scoped(protocolId: string): boolean {
  return scopedProtocolIds.has(protocolId);
}

export interface CompoundRiskBaseIdentity {
  chainId: number;
  comet: string;
  baseToken: string;
  symbol: string;
}

const compoundBaseAssets: Record<string, CompoundRiskBaseIdentity | undefined> = {
  'compound-v3-arbitrum': {
    chainId: 42161,
    comet: '0x9c4ec768c28520b50860ea7a15bd7213a9ff58bf',
    baseToken: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    symbol: 'USDC',
  },
  'compound-v3-base': {
    chainId: 8453,
    comet: '0xb125e6687d4313864e53df431d5425969c15eb2f',
    baseToken: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    symbol: 'USDC',
  },
};

export function getProtocolRiskD1BaseAsset(
  protocolId: string
): CompoundRiskBaseIdentity | undefined {
  return Object.hasOwn(compoundBaseAssets, protocolId) ? compoundBaseAssets[protocolId] : undefined;
}

export function isProtocolRiskD1BaseAsset(protocolId: string, symbol: string): boolean {
  return getProtocolRiskD1BaseAsset(protocolId)?.symbol === symbol;
}
