type JsonRecord = Record<string, unknown>;

/** Keep the signed account-read status consistent with the accompanying read payload. */
export function accountReadMatchesEvidence(
  expectedAddressHash: string | null,
  accountRead: JsonRecord | null,
  evidenceContract: JsonRecord | null,
  expectedDex: string | null = null
): boolean {
  if (!evidenceContract) return expectedAddressHash === null && accountRead === null;
  if (expectedAddressHash === null) {
    return accountRead === null && evidenceContract.accountState === 'not_read';
  }
  if (!accountRead || accountRead.addressHash !== expectedAddressHash) return false;
  if (expectedDex !== null && accountRead.dex !== expectedDex) return false;
  if (evidenceContract.version === 3) {
    const observations = Array.isArray(evidenceContract.observations)
      ? evidenceContract.observations.filter(isRecord)
      : [];
    const accountObservations = observations.filter((row) => row.kind === 'account_state');
    if (accountObservations.length !== 1) return false;
    const status = accountObservations[0]?.status;
    if (accountRead.status === 'observed')
      return (
        evidenceContract.accountState === 'public_read' &&
        ['VERIFIED', 'SOURCE_REPORTED', 'STALE', 'UNMAPPED', 'CONFLICT'].includes(String(status))
      );
    if (accountRead.status === 'unavailable')
      return evidenceContract.accountState === 'unavailable' && status === 'UNAVAILABLE';
    return false;
  }
  if (accountRead.status === 'observed') return evidenceContract.accountState === 'public_read';
  if (accountRead.status === 'unavailable') return evidenceContract.accountState === 'unavailable';
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
