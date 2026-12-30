'use client';

import { useState } from 'react';

import { ChevronDown, ChevronUp, Loader2, ReceiptText } from 'lucide-react';
import { z } from 'zod';

import { Button } from '@/components/ui/Button';
import {
  apiErrorMessage,
  parseApiEnvelope,
  requireApiData,
} from '@/lib/api/client/responseValidation';

import { useSettingsText } from './settingsLocale';

const LedgerEntrySchema = z.object({
  id: z.string(),
  delta: z.number(),
  kind: z.string(),
  channel: z.enum(['telegram', 'api', 'account']),
  source: z.string().nullable(),
  reason: z.string().nullable(),
  requestId: z.string().nullable(),
  ref: z.string().nullable(),
  createdAt: z.string(),
});

const LedgerPageSchema = z.object({
  entries: z.array(LedgerEntrySchema),
  nextCursor: z.string().nullable(),
});

type LedgerEntry = z.infer<typeof LedgerEntrySchema>;

interface CreditLedgerHistoryProps {
  accessToken: string | null | undefined;
}

function entryLabel(entry: LedgerEntry): string {
  if (entry.kind === 'topup') return 'Credit top-up';
  if (entry.kind === 'grant') return 'Credit allowance';
  if (entry.kind === 'refund') return 'Credit refund';
  if (entry.kind === 'usage') return 'Assessment charge';
  if (entry.reason) {
    return entry.reason
      .replace(/^(telegram_|api_)/, '')
      .replaceAll('_', ' ')
      .replace(/^./, (character) => character.toUpperCase());
  }
  return 'Credit adjustment';
}

export function CreditLedgerHistory({ accessToken }: CreditLedgerHistoryProps) {
  const { t, locale } = useSettingsText();
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<LedgerEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPage = async (nextCursor: string | null) => {
    if (!accessToken || loading) return;
    setLoading(true);
    setError(null);
    try {
      const query = nextCursor ? `?cursor=${encodeURIComponent(nextCursor)}` : '';
      const response = await fetch(`/api/billing/wallet/ledger${query}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      });
      const result = parseApiEnvelope(await response.json(), 'Credit history response');
      if (!response.ok || !result.success) {
        throw new Error(apiErrorMessage(result, 'Could not load credit history'));
      }
      const page = requireApiData(result, LedgerPageSchema, 'Credit history response');
      setEntries((current) => (nextCursor ? [...current, ...page.entries] : page.entries));
      setCursor(page.nextCursor);
      setLoaded(true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load credit history');
    } finally {
      setLoading(false);
    }
  };

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (!loaded) void loadPage(null);
  };

  return (
    <div className="mt-4 border-t border-slate-200 pt-4">
      <Button
        variant="ghost"
        size="sm"
        onClick={toggle}
        leftIcon={<ReceiptText className="h-4 w-4" />}
        rightIcon={open ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
      >
        {t(open ? 'Hide full credit history' : 'View full credit history')}
      </Button>
      <p className="mt-1 text-xs text-slate-500">
        {t(
          'One Insight balance shared across supported usage. API key monthly budgets are additional limits.'
        )}
      </p>

      {open && (
        <div className="mt-3">
          {error && (
            <div
              role="alert"
              className="mb-3 flex flex-wrap items-center gap-2 text-sm text-red-700"
            >
              <span>{t(error)}</span>
              <Button variant="secondary" size="sm" onClick={() => void loadPage(cursor)}>
                {t('Retry')}
              </Button>
            </div>
          )}
          {loading && (
            <p className="flex items-center gap-2 py-3 text-sm text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" /> {t('Loading credit history…')}
            </p>
          )}
          {!loading && loaded && entries.length === 0 && !error && (
            <p className="py-3 text-sm text-slate-500">{t('No credit activity yet.')}</p>
          )}
          {entries.length > 0 && (
            <ul className="divide-y divide-slate-200 border-y border-slate-200">
              {entries.map((entry) => {
                const positive = entry.delta > 0;
                const receiptId = entry.requestId ?? entry.id;
                return (
                  <li
                    key={entry.id}
                    className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-slate-800">{t(entryLabel(entry))}</p>
                      <p className="text-xs text-slate-500">
                        {entry.channel === 'telegram'
                          ? 'Telegram'
                          : entry.channel === 'api'
                            ? 'Insight API'
                            : t('Insight account')}
                        {' · '}
                        {new Date(entry.createdAt).toLocaleString(
                          locale === 'zh' ? 'zh-CN' : 'en-US'
                        )}
                      </p>
                      <p className="text-xs text-slate-400">
                        {t('Receipt')}: {receiptId}
                      </p>
                    </div>
                    <span
                      className={`font-semibold tabular-nums ${
                        positive ? 'text-emerald-700' : 'text-slate-800'
                      }`}
                    >
                      {positive ? '+' : ''}
                      {entry.delta.toLocaleString()} cr
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          {cursor && !loading && (
            <Button
              variant="secondary"
              size="sm"
              className="mt-3"
              onClick={() => void loadPage(cursor)}
            >
              {t('Load more')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
