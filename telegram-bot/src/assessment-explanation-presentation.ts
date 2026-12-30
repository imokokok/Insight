import { localizeAssessmentProse } from './assessment-localization.ts';

import type { TelegramLocale } from './result-presentation.ts';

// The upstream response is bounded to 512 KiB before this presentation step.
const MAX_ITEMS = 2_048;
const MAX_ITEM_LENGTH = 512 * 1024;
const INLINE_LENGTH = 3_000;

function boundedProse(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
}

const EN_UNAVAILABLE_REASONS: Readonly<Record<string, string>> = {
  gateway_key_missing: 'RedStone gateway key is missing',
  signer_registry_unavailable: 'RedStone signer registry is unavailable',
  signer_registry_incomplete: 'RedStone signer registry is incomplete',
  signer_quorum_missing: 'RedStone signer quorum is missing',
  signed_package_verification_failed: 'RedStone signed package verification failed',
  gateway_unavailable: 'RedStone gateway is unavailable',
};

/** Turn raw upstream technical tokens into readable English without dropping facts. */
function englishReadableProse(text: string): string {
  return text
    .replace(
      /^Evidence gate: ([A-Z_]+) critical observations cannot support ALLOW(.*)$/,
      (_match, status: string, rest: string) => {
        const detail = rest.replace(/^ \(/, '').replace(/\)\.$/, '').trim();
        return (
          `Evidence gate: ${status} critical observations cannot support ALLOW.` +
          (detail && detail !== '.' ? ` Details: ${detail}` : '')
        );
      }
    )
    .replace(
      /price-deviation=([\d.]+)% exceeds=([\d.]+)%/g,
      'independent price deviation $1% exceeds the $2% limit'
    )
    .replace(
      /\bunavailable:([a-z0-9_]+)\b/gi,
      (match, code: string) => EN_UNAVAILABLE_REASONS[code.toLowerCase()] ?? match
    );
}

function sentenceSummary(text: string): string {
  if (text.startsWith('尚无中文译文。服务原文（英文）：'))
    return '此项说明暂无中文译文，请查看完整评估说明。';
  if (text.startsWith('证据准入：') && text.includes(' 详情：')) return text.split(' 详情：')[0];
  if (text.length <= 300) return text;
  const boundary = /[。！？]|[.!?](?=\s|$)/g;
  let match: RegExpExecArray | null;
  let end = 0;
  while ((match = boundary.exec(text)) && match.index + match[0].length <= 300) {
    end = match.index + match[0].length;
  }
  return end ? text.slice(0, end).trim() : text.slice(0, 299).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function assessmentExplanationPresentation(
  reasons: unknown,
  limitations: unknown,
  locale: TelegramLocale,
  reasonLimit: number
): { reasons: string[]; limitations: string[]; fullText: string | null } {
  const prepare = (value: unknown): { items: string[]; omitted: boolean } => {
    if (!Array.isArray(value)) return { items: [], omitted: false };
    const strings = value.filter(
      (item): item is string => typeof item === 'string' && !!item.trim()
    );
    let omitted = strings.length > MAX_ITEMS;
    const items = strings.slice(0, MAX_ITEMS).map((item) => {
      const clean = boundedProse(item);
      const shortened = clean.length > MAX_ITEM_LENGTH;
      if (shortened) omitted = true;
      const source = shortened
        ? clean.slice(0, MAX_ITEM_LENGTH).replace(/[\uD800-\uDBFF]$/, '')
        : clean;
      const localized =
        locale === 'en' ? englishReadableProse(source) : localizeAssessmentProse(source, locale);
      if (locale === 'zh' && localized.startsWith('服务返回了尚未翻译的补充说明')) {
        return (
          '尚无中文译文。服务原文（英文）：' +
          source +
          (shortened ? '（原文过长，已省略后续内容）' : '')
        );
      }
      return (
        localized +
        (shortened
          ? locale === 'zh'
            ? '（原文过长，已省略后续内容）'
            : ' (source shortened)'
          : '')
      );
    });
    return { items, omitted };
  };
  const why = prepare(reasons);
  const limits = prepare(limitations);
  const sections: string[] = [];
  const addSection = (label: string, items: string[]) => {
    if (items.length) sections.push(label + '\n' + items.map((item) => '• ' + item).join('\n'));
  };
  addSection(locale === 'zh' ? '判断理由' : 'Reasons', why.items);
  addSection(locale === 'zh' ? '范围限制' : 'Scope limits', limits.items);
  if (why.omitted || limits.omitted) {
    sections.push(
      locale === 'zh'
        ? '部分说明超出展示上限，已省略。'
        : 'Some explanations exceed the display limit and were omitted.'
    );
  }
  return {
    reasons: why.items.slice(0, reasonLimit).map(sentenceSummary),
    limitations: limits.items.slice(0, 3).map(sentenceSummary),
    fullText: sections.length ? sections.join('\n\n') : null,
  };
}

export function assessmentExplanationInline(text: string, locale: TelegramLocale): string | null {
  if (text.length > INLINE_LENGTH) return null;
  const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const heading =
    locale === 'zh' ? '完整评估说明（点开展开）' : 'Full assessment explanation (expand to read)';
  return heading + '\n<blockquote expandable>' + escaped + '</blockquote>';
}
