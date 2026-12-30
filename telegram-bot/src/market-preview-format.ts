export function marketUsage(locale: 'en' | 'zh'): string {
  const examples = [
    '/market hypercore-spot HYPE buy 1',
    '/market xyz-catalog SP500',
    '/market robinhood-stock AAPL',
    '/market variational BTC-PERP perpetual size_1k',
  ];
  return locale === 'zh' ? `用法：${examples.join('、')}` : `Usage: ${examples.join(', ')}`;
}

// Format display values only. Preserve very small nonzero values rather than showing zero.
export function formatPreviewDecimal(value: string, fractionDigits: number): string {
  const number = Number(value);
  if (!Number.isFinite(number) || (number !== 0 && Math.abs(number) < 10 ** -fractionDigits)) {
    return value;
  }
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: fractionDigits }).format(number);
}

export function marketSessionLabel(
  status: 'open' | 'closed' | 'unknown',
  locale: 'en' | 'zh' = 'zh'
): string {
  if (locale === 'en') return status;
  return { open: '开市', closed: '休市', unknown: '未知' }[status];
}

export function marketContractLabel(
  type: 'perpetual' | 'swap',
  locale: 'en' | 'zh' = 'zh'
): string {
  if (locale === 'en') return type;
  return type === 'perpetual' ? '永续' : '掉期';
}
