import { localizedAssessmentReceiptUrl } from './navigation.ts';

export function assessmentHistoryPage(
  result: {
    items: Array<{
      recordId: number;
      scenario: string;
      verdict: string;
      summary: string;
      receiptRef: string | null;
      createdAt: number;
      validUntil: number;
    }>;
    nextCursor: { createdAt: number; recordId: number } | null;
  },
  locale: 'en' | 'zh'
): { text: string; replyMarkup: Record<string, unknown> } {
  const scenarioLabel: Record<string, { en: string; zh: string }> = {
    base_lending: { en: 'Lending', zh: '借贷' },
    hyperliquid_perps: { en: 'Perpetuals', zh: '永续合约' },
    dex_swap: { en: 'DEX', zh: 'DEX 交易' },
  };
  const date = (timestamp: number) =>
    new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'UTC',
    }).format(new Date(timestamp * 1_000));
  const rows: Record<string, string>[][] = result.items.flatMap((item) => {
    if (!item.receiptRef) return [];
    const label = scenarioLabel[item.scenario]?.[locale] ?? item.scenario;
    return [
      [
        {
          text: `${label} · ${item.verdict} · ${date(item.createdAt)}`.slice(0, 64),
          url: localizedAssessmentReceiptUrl(item.receiptRef, locale),
        },
      ],
    ];
  });
  const before = result.nextCursor;
  if (before) {
    rows.push([
      {
        text: locale === 'zh' ? '更早记录' : 'Older assessments',
        callback_data: `history:next:${before.createdAt}:${before.recordId}`,
      },
    ]);
  }
  rows.push([
    {
      text: locale === 'zh' ? '返回账户与设置' : 'Back to account & settings',
      callback_data: 'product:account',
    },
  ]);
  const title =
    locale === 'zh'
      ? '评估历史（最多 20 条，保留 30 天）'
      : 'Assessment history (up to 20, retained for 30 days)';
  const content = result.items.length
    ? result.items
        .map((item) => {
          const label = scenarioLabel[item.scenario]?.[locale] ?? item.scenario;
          return `${label} · ${item.verdict} · ${date(item.createdAt)} UTC`;
        })
        .join('\n')
    : locale === 'zh'
      ? '暂无评估记录。完成的场景评估会在此显示，可重新打开并核验已签名收据。'
      : 'No assessments yet. Completed scenario checks will appear here with links to their signed receipts.';
  return { text: `${title}\n${content}`, replyMarkup: { inline_keyboard: rows } };
}

/** Render receipt links in the message when Telegram rejects the inline keyboard. */
export function assessmentHistoryFallback(page: {
  text: string;
  replyMarkup: Record<string, unknown>;
}): { text: string; replyMarkup: Record<string, unknown> } {
  const escape = (value: string) =>
    value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const rows = page.replyMarkup.inline_keyboard as Array<Array<Record<string, string>>>;
  const links: string[] = [];
  const navigation: Array<Array<Record<string, string>>> = [];
  for (const row of rows) {
    const buttons: Array<Record<string, string>> = [];
    for (const button of row) {
      if (button.url) {
        try {
          const url = new URL(button.url);
          if (url.protocol === 'https:') {
            links.push(`<a href="${escape(url.toString())}">${escape(button.text ?? '')}</a>`);
          }
        } catch {
          // Omit malformed receipt links from the fallback.
        }
      } else if (button.callback_data) {
        buttons.push(button);
      }
    }
    if (buttons.length) navigation.push(buttons);
  }
  return {
    text: [escape(page.text), ...links].join('\n'),
    replyMarkup: { inline_keyboard: navigation },
  };
}
