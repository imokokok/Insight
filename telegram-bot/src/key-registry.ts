function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

/** Validate the published attester key epoch before accepting a signed Telegram result. */
export function isTrustedInsightAttester(
  registry: unknown,
  address: string,
  issuedAt: number
): boolean {
  if (
    !isRecord(registry) ||
    (registry.public_keys !== undefined && registry.keys !== undefined) ||
    (registry.revoked_keys !== undefined && registry.revoked !== undefined)
  ) {
    return false;
  }
  const keys = registry.public_keys ?? registry.keys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 100) return false;
  const matches = keys.filter(
    (entry) =>
      isRecord(entry) &&
      typeof entry.public_key === 'string' &&
      entry.public_key.toLowerCase() === address.toLowerCase()
  );
  if (matches.length !== 1) return false;
  const key = matches[0];
  if (
    !isRecord(key) ||
    key.revoked !== false ||
    (key.role !== undefined && key.role !== 'attester') ||
    typeof key.key_id !== 'string' ||
    key.key_id.length < 1 ||
    key.key_id.length > 128 ||
    typeof key.validFrom !== 'string' ||
    !Number.isFinite(Date.parse(key.validFrom)) ||
    (key.validUntil !== null &&
      (typeof key.validUntil !== 'string' || !Number.isFinite(Date.parse(key.validUntil))))
  ) {
    return false;
  }
  if (
    issuedAt < Date.parse(key.validFrom) / 1_000 ||
    (key.validUntil !== null && issuedAt >= Date.parse(key.validUntil) / 1_000)
  ) {
    return false;
  }
  const revoked = registry.revoked_keys ?? registry.revoked ?? [];
  return (
    Array.isArray(revoked) &&
    !revoked.some((entry) => isRecord(entry) && entry.key_id === key.key_id)
  );
}
