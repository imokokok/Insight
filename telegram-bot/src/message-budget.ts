/**
 * Telegram message budget.
 *
 * Telegram rejects messages longer than 4096 characters. The assessment
 * summary is assembled from many independent blocks, so the result is fitted
 * to the budget before it is sent: the optional three-dimensional block is
 * dropped first, and only then is the body trimmed while the signed-report
 * tail is preserved.
 */
export const MAX_TELEGRAM_MESSAGE_CHARS = 4_096;

/** Leaves room for the trailing snapshot sentence the caller appends. */
export const TELEGRAM_SUMMARY_BUDGET = 3_900;

const TAIL_PRESERVE_CHARS = 320;

const OPTIONAL_LINE_PREFIXES = [
  '数据可用性：',
  'Data availability:',
  '逐项核对：',
  'Requirement check:',
  '协议参数与价格数据 ·',
  '场所市场数据 ·',
  '池报价数据 ·',
  'market data ·',
];

function isOptionalBlock(part: string): boolean {
  return OPTIONAL_LINE_PREFIXES.some((prefix) => part.startsWith(prefix));
}

export function fitTelegramSummary(
  parts: string[],
  budget: number = TELEGRAM_SUMMARY_BUDGET
): string {
  const usable = parts.filter((part) => typeof part === 'string' && part.length > 0);
  const joined = usable.join('\n');
  if (joined.length <= budget) return joined;
  const withoutOptional = usable.filter((part) => !isOptionalBlock(part));
  const trimmed = withoutOptional.join('\n');
  if (trimmed.length <= budget) return trimmed;
  const separator = '\n…\n';
  const head = trimmed.slice(0, Math.max(0, budget - TAIL_PRESERVE_CHARS - separator.length));
  const tail = trimmed.slice(-TAIL_PRESERVE_CHARS);
  return `${head}${separator}${tail}`;
}
