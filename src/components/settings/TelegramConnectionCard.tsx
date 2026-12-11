'use client';

import { useCallback, useEffect, useState } from 'react';

import { CheckCircle2, ExternalLink, Link2, Loader2, Unlink } from 'lucide-react';
import { z } from 'zod';

import { Button } from '@/components/ui/Button';
import {
  apiErrorMessage,
  parseApiEnvelope,
  requireApiData,
} from '@/lib/api/client/responseValidation';
import { insightTelegramStartUrl } from '@/lib/telegram/botLink';
import { useSession } from '@/stores/authStore';

interface ConnectionData {
  linked: boolean;
  linkedAt: string | null;
  telegramUserIdSuffix: string | null;
}

const ConnectionDataSchema: z.ZodType<ConnectionData> = z.object({
  linked: z.boolean(),
  linkedAt: z.string().nullable(),
  telegramUserIdSuffix: z.string().nullable(),
});

function formatLinkedAt(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : 'Unknown';
}

export function TelegramConnectionCard() {
  const session = useSession();
  const accessToken = session?.access_token;
  const [connection, setConnection] = useState<ConnectionData | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [justDisconnected, setJustDisconnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadConnection = useCallback(async () => {
    if (!accessToken) {
      setLoading(false);
      setConnection(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/telegram/link/management', {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(15_000),
        cache: 'no-store',
      });
      const result = parseApiEnvelope(await response.json(), 'Telegram link response');
      if (!response.ok || !result.success) {
        throw new Error(apiErrorMessage(result, 'Could not check Telegram link status'));
      }
      setConnection(requireApiData(result, ConnectionDataSchema, 'Telegram link response'));
      setJustDisconnected(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not check Telegram link status');
    } finally {
      setLoading(false);
    }
  }, [accessToken]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void loadConnection();
    });
    return () => {
      cancelled = true;
    };
  }, [loadConnection]);

  useEffect(() => {
    if (window.location.hash !== '#telegram-link') return;
    const frame = requestAnimationFrame(() => {
      document.getElementById('telegram-link')?.scrollIntoView({ behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const disconnect = async () => {
    if (!accessToken) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch('/api/telegram/link/management', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(15_000),
        cache: 'no-store',
      });
      const result = parseApiEnvelope(await response.json(), 'Telegram unlink response');
      if (!response.ok || !result.success) {
        throw new Error(apiErrorMessage(result, 'Could not disconnect Telegram account'));
      }
      setConnection({ linked: false, linkedAt: null, telegramUserIdSuffix: null });
      setJustDisconnected(true);
      setConfirmDisconnect(false);
      setNotice(
        'Telegram is disconnected. Your Insight account, credits, subscription, and completed usage history remain intact.'
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not disconnect Telegram account');
    } finally {
      setBusy(false);
    }
  };

  const botLink = insightTelegramStartUrl(
    connection?.linked || justDisconnected ? 'account_unlinked' : 'account_link'
  );

  return (
    <section id="telegram-link" className="settings-record scroll-mt-24">
      <div className="border-b border-slate-100 px-6 py-5">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center border border-sky-200 bg-sky-50">
            <Link2 className="h-5 w-5 text-sky-700" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Telegram connection</h2>
            <p className="text-sm text-slate-500">
              Manage the Telegram account linked to this Insight account.
            </p>
          </div>
        </div>
      </div>

      <div className="space-y-4 p-6">
        {error && (
          <div
            role="alert"
            className="border-l-2 border-red-500 bg-red-50 p-3 text-sm text-red-700"
          >
            {error}
          </div>
        )}
        {notice && (
          <div
            role="status"
            className="border-l-2 border-emerald-500 bg-emerald-50 p-3 text-sm text-emerald-800"
          >
            <span className="inline-flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4" />
              {notice}
            </span>
          </div>
        )}

        {loading ? (
          <p className="flex items-center gap-2 text-sm text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin" /> Checking Telegram connection…
          </p>
        ) : error && !connection ? (
          <Button variant="secondary" size="sm" onClick={() => void loadConnection()}>
            Retry
          </Button>
        ) : connection?.linked ? (
          <>
            <div className="border-y border-emerald-200 bg-emerald-50/50 p-4">
              <p className="text-sm font-medium text-emerald-900">Connected to Insight</p>
              <p className="mt-1 text-sm text-emerald-800">
                Telegram account ending in {connection.telegramUserIdSuffix ?? '••••'}
              </p>
              {connection.linkedAt && (
                <p className="mt-1 text-xs text-emerald-700">
                  Connected {formatLinkedAt(connection.linkedAt)}
                </p>
              )}
            </div>

            {confirmDisconnect ? (
              <div className="space-y-3 border-y border-amber-200 bg-amber-50/60 p-4">
                <p className="text-sm text-amber-950">
                  Disconnecting only removes the Telegram link. Your Insight account, credits,
                  subscription, and completed history stay in place. Return to the bot afterward to
                  clear any pending confirmation buttons.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={busy}
                    onClick={() => void disconnect()}
                    leftIcon={
                      busy ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Unlink className="h-4 w-4" />
                      )
                    }
                  >
                    {busy ? 'Disconnecting…' : 'Confirm disconnect'}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => setConfirmDisconnect(false)}
                  >
                    Keep connected
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setConfirmDisconnect(true)}
                leftIcon={<Unlink className="h-4 w-4" />}
              >
                Disconnect Telegram
              </Button>
            )}
          </>
        ) : (
          <>
            <p className="text-sm text-slate-600">
              No Telegram account is linked. Link from the private Insight bot chat to use this
              account’s shared credits.
            </p>
            <a
              href={botLink}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 border border-slate-950 bg-slate-950 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
            >
              Open Insight Bot <ExternalLink className="h-4 w-4" />
            </a>
          </>
        )}

        {justDisconnected && (
          <a
            href={botLink}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-2 text-sm font-semibold text-blue-700 hover:text-blue-900"
          >
            Return to the bot to clear pending confirmations <ExternalLink className="h-4 w-4" />
          </a>
        )}
      </div>
    </section>
  );
}
