/**
 * Policy ceiling selected on 2026-12-02 to match the existing 10,000-row
 * export cap in src/app/api/v1/price-records/export/route.ts. This bounds the
 * logical page window, not provider-billed reads.
 */
export const MAX_OFFSET_PAGE_WINDOW = 10_000;

export function isWithinOffsetPageWindow(limit: number, offset: number): boolean {
  return (
    Number.isSafeInteger(limit) &&
    limit > 0 &&
    Number.isSafeInteger(offset) &&
    offset >= 0 &&
    offset <= MAX_OFFSET_PAGE_WINDOW - limit
  );
}
