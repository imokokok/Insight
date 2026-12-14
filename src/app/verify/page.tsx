import TelegramShareReceiptPanel from './TelegramShareReceiptPanel';
import VerifyClient from './VerifyClient';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Verify an Insight Receipt — Insight',
  description:
    'Check a signed Insight receipt in your browser against the published signer key registry. Inspect validity, signer status, schema, scope, and the raw payload.',
};

export default async function VerifyPage({
  searchParams,
}: {
  searchParams: Promise<{ telegramReceipt?: string | string[]; lang?: string | string[] }>;
}) {
  const params = await searchParams;
  if (params.telegramReceipt !== undefined) {
    const encodedReceipt =
      typeof params.telegramReceipt === 'string' ? params.telegramReceipt : null;
    const locale =
      params.lang === 'zh' || (Array.isArray(params.lang) && params.lang[0] === 'zh') ? 'zh' : 'en';
    return <TelegramShareReceiptPanel encodedReceipt={encodedReceipt} locale={locale} />;
  }
  return <VerifyClient />;
}
