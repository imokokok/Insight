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
  if (accountRead.status === 'observed') return evidenceContract.accountState === 'public_read';
  if (accountRead.status === 'unavailable') return evidenceContract.accountState === 'unavailable';
  return false;
}
