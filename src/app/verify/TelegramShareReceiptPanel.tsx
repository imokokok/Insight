'use client';

import { useEffect, useState, type ReactNode } from 'react';

import { CheckCircle2, Loader2, ShieldCheck, XCircle } from 'lucide-react';

import { insightTelegramShareStartUrl } from '@/lib/telegram/botLink';
import {
  decodeTelegramShareReceipt,
  verifyTelegramShareReceipt,
} from '@/lib/telegram/share-receipt';
import type { TelegramScenarioShareVerification } from '@/lib/telegram/share-receipt';

type Locale = 'en' | 'zh';
type PanelState =
  | { status: 'loading' }
  | { status: 'verified'; result: TelegramScenarioShareVerification }
  | { status: 'invalid'; message: string };

const labels = {
  en: {
    eyebrow: 'INSIGHT TELEGRAM · SIGNED RECEIPT',
    title: 'Verify a shared assessment',
    intro:
      'This privacy-safe receipt contains only signed scenario or market identifiers, verdict, report hash, and signer. It does not contain the full assessment report or account inputs.',
    loading: 'Checking the signature and published signer key…',
    invalidTitle: 'This receipt could not be verified',
    invalidFallback: 'The receipt is malformed or its signature is invalid.',
    valid: 'SIGNATURE VERIFIED',
    untrusted: 'SIGNATURE VALID · KEY TRUST UNKNOWN',
    expired: 'HISTORICAL RECEIPT · VALIDITY WINDOW ENDED',
    scenario: 'Assessment scope',
    verdict: 'Signed verdict',
    reportHash: 'Committed report hash',
    signer: 'Signer',
    keyId: 'Trusted key ID',
    issuedAt: 'Issued at (UTC)',
    validUntil: 'Verification window ends (UTC)',
    limitations:
      'The signature proves that the signer committed to the displayed assessment scope, verdict, and report hash. The underlying report, reasons, and source data are not included here, so this card cannot verify or display those details. Prediction-market checks cover venue structure and quotes only; they do not assess oracle risk, forecast event outcomes, or determine final settlement. The verification window is not a data-freshness guarantee or transaction authorization.',
    botAction: 'Open Insight Bot to assess this scenario',
    noRegistry:
      'The signature is valid, but the published key registry could not establish signer trust. Do not treat this as a fully trusted Insight receipt.',
    scenarios: {
      base_lending: 'Lending scenario',
      hyperliquid_perps: 'Perpetual risk scenario',
      dex_swap: 'DEX quote scenario',
    },
    families: {
      kalshi_guard: 'Kalshi market structure and quote check',
      polymarket_guard: 'Polymarket binary market structure and quote check',
      polymarket_outcome: 'Polymarket market structure and selected-outcome quote check',
      hip4_outcome: 'Hyperliquid HIP-4 market structure and quote check',
      multi_outcome: 'Prediction-market group structure and quote check',
    },
    action: 'Signed market action',
    verdicts: ['ALLOW', 'CAUTION', 'BLOCK'],
  },
  zh: {
    eyebrow: 'INSIGHT TELEGRAM · 签名收据',
    title: '核验分享的评估',
    intro:
      '这份隐私安全的收据仅包含签名覆盖的场景或市场标识、判断、报告摘要和签名方，不包含完整评估报告或账户输入。',
    loading: '正在核对签名和公开的签名方密钥…',
    invalidTitle: '无法核验此收据',
    invalidFallback: '收据格式错误或签名无效。',
    valid: '签名已核验',
    untrusted: '签名有效 · 密钥信任未确认',
    expired: '历史收据 · 核验窗口已结束',
    scenario: '评估范围',
    verdict: '签名判断',
    reportHash: '签名报告摘要',
    signer: '签名方',
    keyId: '可信密钥 ID',
    issuedAt: '签发时间（UTC）',
    validUntil: '核验窗口截止（UTC）',
    limitations:
      '签名证明签名方承诺了所展示的评估范围、判断和报告摘要。此处不含底层报告、原因和来源数据，因此这张卡片无法核验或展示这些细节。预测市场检查仅覆盖平台结构与报价，不评估预言机风险、不预测事件结果，也不判断最终结算。核验窗口不代表数据持续新鲜，也不构成交易授权。',
    botAction: '在 Insight Bot 中评估此场景',
    noRegistry:
      '签名本身有效，但公开密钥注册表无法确认签名方可信。请勿将其视为已完整信任的 Insight 收据。',
    scenarios: {
      base_lending: '借贷情景评估',
      hyperliquid_perps: '永续风险情景',
      dex_swap: 'DEX 报价情景',
    },
    families: {
      kalshi_guard: 'Kalshi 市场结构与报价检查',
      polymarket_guard: 'Polymarket 二元市场结构与报价检查',
      polymarket_outcome: 'Polymarket 市场结构与所选结果报价检查',
      hip4_outcome: 'Hyperliquid HIP-4 市场结构与报价检查',
      multi_outcome: '预测市场结果组结构与报价检查',
    },
    action: '签名市场动作',
    verdicts: ['允许', '提示', '阻断'],
  },
} as const;

function fmtTime(seconds: number): string {
  return new Date(seconds * 1_000).toISOString().replace('T', ' ').replace('.000Z', ' UTC');
}

export default function TelegramShareReceiptPanel({
  encodedReceipt,
  locale,
}: {
  encodedReceipt: string | null;
  locale: Locale;
}) {
  const copy = labels[locale];
  const [state, setState] = useState<PanelState>({ status: 'loading' });

  useEffect(() => {
    let active = true;
    async function verify() {
      const receipt = encodedReceipt ? decodeTelegramShareReceipt(encodedReceipt) : null;
      if (!receipt) {
        if (active) setState({ status: 'invalid', message: copy.invalidFallback });
        return;
      }
      let registry: unknown;
      try {
        const response = await fetch('/.well-known/oracle-keys.json', {
          headers: { accept: 'application/json' },
          cache: 'no-store',
        });
        if (response.ok) registry = await response.json();
      } catch {
        registry = undefined;
      }
      try {
        const result = await verifyTelegramShareReceipt(receipt, registry);
        if (active) setState({ status: 'verified', result });
      } catch (error) {
        if (active)
          setState({
            status: 'invalid',
            message: error instanceof Error ? error.message : copy.invalidFallback,
          });
      }
    }
    void verify();
    return () => {
      active = false;
    };
  }, [encodedReceipt, copy.invalidFallback]);

  const result = state.status === 'verified' ? state.result : null;
  const trusted = Boolean(result?.trustedSigner);

  return (
    <main className="min-h-screen bg-slate-50 px-5 py-12 text-slate-900 sm:px-8">
      <div className="mx-auto max-w-3xl">
        <p className="font-mono text-xs tracking-[0.16em] text-blue-700">{copy.eyebrow}</p>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">{copy.title}</h1>
        <p className="mt-4 max-w-2xl text-base leading-7 text-slate-600">{copy.intro}</p>

        {state.status === 'loading' && (
          <div
            className="mt-8 flex items-center gap-3 border-y border-slate-200 bg-white p-6"
            role="status"
          >
            <Loader2 className="h-5 w-5 animate-spin text-blue-700" />
            <span className="text-sm text-slate-600">{copy.loading}</span>
          </div>
        )}

        {state.status === 'invalid' && (
          <section className="mt-8 border-y border-red-200 bg-white p-6" role="alert">
            <div className="flex items-center gap-3">
              <XCircle className="h-6 w-6 text-red-600" />
              <h2 className="text-lg font-semibold">{copy.invalidTitle}</h2>
            </div>
            <p className="mt-3 break-words text-sm text-red-700">{state.message}</p>
          </section>
        )}

        {result && (
          <section className="mt-8 space-y-5">
            <div
              className={`flex items-center gap-3 border-y p-5 ${
                trusted ? 'border-emerald-200 bg-emerald-50' : 'border-amber-200 bg-amber-50'
              }`}
            >
              {trusted ? (
                <CheckCircle2 className="h-6 w-6 shrink-0 text-emerald-700" />
              ) : (
                <ShieldCheck className="h-6 w-6 shrink-0 text-amber-700" />
              )}
              <div>
                <h2 className="font-semibold text-slate-900">
                  {result.expired ? copy.expired : trusted ? copy.valid : copy.untrusted}
                </h2>
                {!trusted && <p className="mt-1 text-sm text-amber-900">{copy.noRegistry}</p>}
              </div>
            </div>

            <dl className="grid gap-px border border-slate-200 bg-slate-200 sm:grid-cols-2">
              <ReceiptDetail label={copy.scenario}>
                {result.scenario
                  ? copy.scenarios[result.scenario]
                  : result.family
                    ? copy.families[result.family]
                    : '—'}
                {result.family && (
                  <span className="mt-1 block break-all font-mono text-xs text-slate-500">
                    {result.subject}
                    {result.action ? ` · ${copy.action}: ${result.action}` : ''}
                  </span>
                )}
              </ReceiptDetail>
              <ReceiptDetail label={copy.verdict}>{copy.verdicts[result.verdict]}</ReceiptDetail>
              <ReceiptDetail label={copy.issuedAt}>{fmtTime(result.issuedAt)}</ReceiptDetail>
              <ReceiptDetail label={copy.validUntil}>{fmtTime(result.validUntil)}</ReceiptDetail>
              <ReceiptDetail label={copy.keyId}>{result.keyId ?? '—'}</ReceiptDetail>
              <ReceiptDetail label={copy.signer} mono>
                {result.attester}
              </ReceiptDetail>
              <ReceiptDetail label={copy.reportHash} mono full>
                {result.assessmentHash}
              </ReceiptDetail>
            </dl>

            <p className="border-l-2 border-blue-600 bg-blue-50 px-5 py-4 text-sm leading-6 text-slate-700">
              {copy.limitations}
            </p>
            <a
              href={insightTelegramShareStartUrl(result.scenario ?? 'prediction_market')}
              className="inline-flex min-h-11 items-center justify-center bg-blue-700 px-5 py-3 text-sm font-semibold text-white hover:bg-blue-800"
            >
              {copy.botAction}
            </a>
          </section>
        )}
      </div>
    </main>
  );
}

function ReceiptDetail({
  label,
  children,
  mono = false,
  full = false,
}: {
  label: string;
  children: ReactNode;
  mono?: boolean;
  full?: boolean;
}) {
  return (
    <div className={`min-w-0 bg-white p-4 ${full ? 'sm:col-span-2' : ''}`}>
      <dt className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className={`mt-2 break-all text-sm text-slate-900 ${mono ? 'font-mono' : ''}`}>
        {children}
      </dd>
    </div>
  );
}
