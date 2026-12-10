import TelegramShareReceiptPanel from './TelegramShareReceiptPanel';
import VerifyClient from './VerifyClient';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Verify a Receipt - Insight',
  description:
    'Verify an Insight Telegram assessment signature and trusted signer in your browser. Shared receipts disclose only the signed verdict and report hash, not the private assessment report.',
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
