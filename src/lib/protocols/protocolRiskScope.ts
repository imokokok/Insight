/**
 * Protocols with verified D1 risk collection. All other protocols remain deferred.
 * Change this scope only after verifying the corresponding collection sources.
 */
export const PROTOCOL_RISK_D1_PROTOCOL_IDS = ['compound-v3-arbitrum', 'compound-v3-base'] as const;

const scopedProtocolIds = new Set<string>(PROTOCOL_RISK_D1_PROTOCOL_IDS);

export function isProtocolRiskD1Scoped(protocolId: string): boolean {
  return scopedProtocolIds.has(protocolId);
}
