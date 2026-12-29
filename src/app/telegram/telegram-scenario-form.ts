type Locale = 'en' | 'zh';
type AmountField = 'collateral' | 'debt' | 'position' | 'margin' | 'swap';

const amountMessages: Record<Locale, Record<AmountField, string>> = {
  en: {
    collateral: 'Enter a positive collateral value in USD.',
    debt: 'Enter a non-negative debt value in USD.',
    position: 'Enter a positive position notional in USD.',
    margin: 'Enter a positive margin amount in USD.',
    swap: 'Enter a positive input amount in the selected asset.',
  },
  zh: {
    collateral: '请输入大于 0 的抵押品总值（美元）。',
    debt: '请输入大于或等于 0 的债务总额（美元）。',
    position: '请输入大于 0 的仓位名义价值（美元）。',
    margin: '请输入大于 0 的保证金（美元）。',
    swap: '请输入大于 0 的输入资产数量。',
  },
};

export function scenarioAmountMessage(
  locale: Locale,
  field: AmountField,
  maximum?: number
): string {
  if (maximum !== undefined && (field === 'position' || field === 'margin')) {
    const label =
      locale === 'zh'
        ? field === 'position'
          ? '仓位名义价值'
          : '保证金'
        : field === 'position'
          ? 'Position notional'
          : 'Margin';
    return locale === 'zh'
      ? `请输入有效的${label}，金额不得超过 ${maximum} 美元。`
      : `${label} must be a valid positive amount no greater than ${maximum} USD.`;
  }
  return amountMessages[locale][field];
}
