import { localizedAssessmentReceiptUrl } from './navigation.ts';

type AssessmentHistoryItem = {
  recordId: number;
  scenario: string;
  verdict: string;
  summary: string;
  receiptRef: string | null;
  createdAt: number;
  validUntil: number;
};

const scenarioLabel: Record<string, { en: string; zh: string }> = {
  base_lending: { en: 'Lending', zh: '借贷' },
  hyperliquid_perps: { en: 'Perpetuals', zh: '永续合约' },
  dex_swap: { en: 'DEX', zh: 'DEX 交易' },
};

function formatHistoryDate(timestamp: number, locale: 'en' | 'zh') {
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(timestamp * 1_000));
}

export function assessmentHistoryPage(
  result: {
    items: AssessmentHistoryItem[];
    nextCursor: { createdAt: number; recordId: number } | null;
  },
  locale: 'en' | 'zh',
  compact = false
): { text: string; replyMarkup: Record<string, unknown> } {
  const date = (timestamp: number) => formatHistoryDate(timestamp, locale);
  const before = result.nextCursor;
  // Navigation buttons come first so pagination remains visible even when a
  // full 20-item page produces a long inline keyboard of receipt links.
  const rows: Record<string, string>[][] = [];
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
  for (const item of result.items) {
    const label = scenarioLabel[item.scenario]?.[locale] ?? item.scenario;
    if (compact) {
      // A full page of long receipt URLs makes Telegram reject the inline
      // keyboard; open each receipt from its short callback detail page.
      rows.push([
        {
          text: `${label} · ${item.verdict} · ${date(item.createdAt)}`.slice(0, 64),
          callback_data: `history:item:${item.recordId}`,
        },
      ]);
      continue;
    }
    if (!item.receiptRef) continue;
    rows.push([
      {
        text: `${label} · ${item.verdict} · ${date(item.createdAt)}`.slice(0, 64),
        url: localizedAssessmentReceiptUrl(item.receiptRef, locale),
      },
    ]);
  }
  const title =
    locale === 'zh'
      ? '评估历史（每页 20 条，保留 30 天）'
      : 'Assessment history (20 per page, retained for 30 days)';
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
  const moreHint = before
    ? locale === 'zh'
      ? '\n还有更早记录，点击「更早记录」继续查看。'
      : '\nMore assessments are available; tap "Older assessments" to view earlier ones.'
    : '';
  return { text: `${title}\n${content}${moreHint}`, replyMarkup: { inline_keyboard: rows } };
}

export function assessmentHistoryItemPage(
  item: AssessmentHistoryItem | null,
  locale: 'en' | 'zh'
): { text: string; replyMarkup: Record<string, unknown> } {
  const back = {
    text: locale === 'zh' ? '返回评估历史' : 'Back to assessment history',
    callback_data: 'account:history',
  };
  if (!item) {
    return {
      text:
        locale === 'zh'
          ? '这条评估记录已过期或不可用。'
          : 'This assessment record has expired or is unavailable.',
      replyMarkup: { inline_keyboard: [[back]] },
    };
  }
  const label = scenarioLabel[item.scenario]?.[locale] ?? item.scenario;
  const date = formatHistoryDate(item.createdAt, locale);
  const title = locale === 'zh' ? '评估记录' : 'Assessment record';
  const summary = item.summary ? `\n${item.summary}` : '';
  const receiptNote = item.receiptRef
    ? ''
    : locale === 'zh'
      ? '\n该记录的已签名收据不可用。'
      : '\nThe signed receipt for this record is unavailable.';
  const rows: Record<string, string>[][] = [];
  if (item.receiptRef) {
    rows.push([
      {
        text: locale === 'zh' ? '打开已签名收据' : 'Open signed receipt',
        url: localizedAssessmentReceiptUrl(item.receiptRef, locale),
      },
    ]);
  }
  rows.push([back]);
  return {
    text: `${title}\n${label} · ${item.verdict} · ${date} UTC${summary}${receiptNote}`,
    replyMarkup: { inline_keyboard: rows },
  };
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

export function assessmentHistoryNavigationMarkup(
  replyMarkup: Record<string, unknown>
): Record<string, unknown> | undefined {
  const rows =
    (replyMarkup.inline_keyboard as Array<Array<Record<string, string>>> | undefined) ?? [];
  const navigation = rows
    .map((row) => row.filter((button) => Boolean(button.callback_data)))
    .filter((row) => row.length > 0);
  return navigation.length ? { inline_keyboard: navigation } : undefined;
}
