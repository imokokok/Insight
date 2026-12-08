'use client';

import { useState } from 'react';

import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { z } from 'zod';

import { LendingSafetyPanel } from '@/components/safety/LendingSafetyPanel';
import { Button } from '@/components/ui/Button';
import {
  apiErrorCode,
  apiErrorMessage,
  parseApiEnvelope,
  requireApiData,
} from '@/lib/api/client/responseValidation';
import type { LendingSafetyAction, ProtocolSafetyContext } from '@/lib/safety/preTrade';
import { useSession } from '@/stores/authStore';

type Verdict = 'PASS' | 'CAUTION' | 'DANGER' | 'BLOCK';

interface ProviderPrice {
  price: number;
  deviationPct: number | null;
  isOutlier: boolean;
  dataAgeSeconds: number | null;
  isStale: boolean;
  confidence: number | null;
  reputationScore: number | null;
  status: 'success' | 'unsupported' | 'error';
}

interface ContributingFactor {
  rule: string;
  value: number;
  threshold: number;
  triggeredVerdict: 'CAUTION' | 'DANGER' | 'BLOCK';
  message: string;
}

interface DepegWarning {
  stablecoin: string;
  deviationPct: number;
  riskLevel: string;
}

interface SafetyResult {
  verdict: Verdict;
  consensusPrice: number;
  maxDeviationPct: number;
  manipulationRiskScore: number;
  staleDataRisk: boolean;
  crossProviderAgreement: number;
  recommendedMaxPositionUsd: number;
  participantCount: number;
  providerPrices: Record<string, ProviderPrice>;
  depegWarnings: DepegWarning[];
  warnings: string[];
  contributingFactors: ContributingFactor[];
  evaluatedAt: string;
  latencyMs: number;
  /** Composite advisory score: max of available 1h/6h scores after calibration where supported. */
  mlScore: number | null;
  /** trainedAt of the model that produced mlScore; null when no model active. */
  mlModelVersion: string | null;
  mlModelFreshness: 'current' | 'stale' | 'unknown' | null;
  mlModelAgeDays: number | null;
  mlModelReviewAfterDays: number | null;
  /** Near-term 1h score, calibrated where supported (null when unavailable). */
  mlScore1h: number | null;
  /** Strategic 6h score, calibrated where supported (null when unavailable). */
  mlScore6h: number | null;
  mlRiskLevel: 'low' | 'medium' | 'high' | null;
  mlMediumThreshold: number | null;
  mlHighThreshold: number | null;
  /** Model-free anomaly score [0,1] vs the 24h cross-oracle baseline. */
  anomalyScore: number;
  /** EIP-712 offchain attestation proving this check ran, or null. */
  attestation: { uid: string } | null;
  /** Lending-specific oracle-safety context (null unless a protocolId was passed). */
  protocolSafety: ProtocolSafetyContext | null;
  /** Concrete user-executable actions for the lending path (empty for swaps). */
  recommendedActions: LendingSafetyAction[];
}

const ProviderPriceSchema: z.ZodType<ProviderPrice> = z.object({
  price: z.number(),
  deviationPct: z.number().nullable(),
  isOutlier: z.boolean(),
  dataAgeSeconds: z.number().nullable(),
  isStale: z.boolean(),
  confidence: z.number().nullable(),
  reputationScore: z.number().nullable(),
  status: z.enum(['success', 'unsupported', 'error']),
});

const ProtocolSafetySchema: z.ZodType<ProtocolSafetyContext> = z.object({
  protocolId: z.string(),
  protocolName: z.string(),
  criticalDeviationPct: z.number(),
  bufferConsumedPct: z.number(),
  liquidationThreshold: z.number(),
  maxLtv: z.number(),
  parameterSource: z.enum(['scheduled_dynamic', 'static_config']).optional(),
  parametersFetchedAt: z.string().nullable().optional(),
});

const LendingSafetyActionSchema: z.ZodType<LendingSafetyAction> = z.object({
  type: z.enum(['freeze_borrow', 'reduce_position', 'wait_convergence', 'add_collateral']),
  severity: z.enum(['info', 'caution', 'danger', 'block']),
  title: z.string(),
  detail: z.string(),
  targetDeviationPct: z.number().optional(),
  targetBufferPct: z.number().optional(),
});

const SafetyResultSchema: z.ZodType<SafetyResult> = z.object({
  verdict: z.enum(['PASS', 'CAUTION', 'DANGER', 'BLOCK']),
  consensusPrice: z.number(),
  maxDeviationPct: z.number(),
  manipulationRiskScore: z.number(),
  staleDataRisk: z.boolean(),
  crossProviderAgreement: z.number(),
  recommendedMaxPositionUsd: z.number(),
  participantCount: z.number(),
  providerPrices: z.record(z.string(), ProviderPriceSchema),
  depegWarnings: z.array(
    z.object({ stablecoin: z.string(), deviationPct: z.number(), riskLevel: z.string() })
  ),
  warnings: z.array(z.string()),
  contributingFactors: z.array(
    z.object({
      rule: z.string(),
      value: z.number(),
      threshold: z.number(),
      triggeredVerdict: z.enum(['CAUTION', 'DANGER', 'BLOCK']),
      message: z.string(),
    })
  ),
  evaluatedAt: z.string(),
  latencyMs: z.number(),
  mlScore: z.number().nullable(),
  mlModelVersion: z.string().nullable(),
  mlModelFreshness: z.enum(['current', 'stale', 'unknown']).nullable(),
  mlModelAgeDays: z.number().nullable(),
  mlModelReviewAfterDays: z.number().nullable(),
  mlScore1h: z.number().nullable(),
  mlScore6h: z.number().nullable(),
  mlRiskLevel: z.enum(['low', 'medium', 'high']).nullable(),
  mlMediumThreshold: z.number().nullable(),
  mlHighThreshold: z.number().nullable(),
  anomalyScore: z.number(),
  attestation: z.object({ uid: z.string() }).nullable(),
  protocolSafety: ProtocolSafetySchema.nullable(),
  recommendedActions: z.array(LendingSafetyActionSchema),
});

const CHAIN_OPTIONS = [
  { label: 'Ethereum', value: 1 },
  { label: 'Arbitrum', value: 42161 },
  { label: 'Base', value: 8453 },
  { label: 'BNB Chain', value: 56 },
  { label: 'Polygon', value: 137 },
  { label: 'Optimism', value: 10 },
  { label: 'Avalanche', value: 43114 },
  { label: 'Chain-agnostic', value: 0 },
];

const ACTION_OPTIONS: Array<{ label: string; value: string }> = [
  { label: 'Swap', value: 'swap' },
  { label: 'Borrow', value: 'borrow' },
  { label: 'Lend', value: 'lend' },
  { label: 'Liquidate', value: 'liquidate' },
  { label: 'Repay', value: 'repay' },
];

/** Lending protocols shown when the demo action is borrow/lend. The pre-trade
 * API resolves protocol safety (buffer consumption) against these. */
const PROTOCOL_OPTIONS: Array<{ label: string; value: string }> = [
  { label: 'Aave V3 · Ethereum', value: 'aave-v3-ethereum' },
  { label: 'Aave V3 · Arbitrum', value: 'aave-v3-arbitrum' },
  { label: 'Compound V3 · Ethereum', value: 'compound-v3-ethereum' },
  { label: 'Morpho Blue · Ethereum', value: 'morpho-blue-ethereum' },
];

const VERDICT_CONFIG: Record<
  Verdict,
  {
    label: string;
    color: string;
    bg: string;
    border: string;
    icon: typeof ShieldCheck;
    summary: string;
  }
> = {
  PASS: {
    label: 'PASS',
    color: 'text-emerald-700',
    bg: 'bg-emerald-50',
    border: 'border-emerald-200',
    icon: CheckCircle2,
    summary:
      'Observed oracle signals pass the configured checks. Review your execution policy and authorization.',
  },
  CAUTION: {
    label: 'CAUTION',
    color: 'text-amber-700',
    bg: 'bg-amber-50',
    border: 'border-amber-200',
    icon: ShieldCheck,
    summary: 'Minor risk signals detected. Consider reducing size.',
  },
  DANGER: {
    label: 'DANGER',
    color: 'text-orange-700',
    bg: 'bg-orange-50',
    border: 'border-orange-200',
    icon: ShieldAlert,
    summary: 'Significant oracle risk. Do not execute without review.',
  },
  BLOCK: {
    label: 'BLOCK',
    color: 'text-red-700',
    bg: 'bg-red-50',
    border: 'border-red-200',
    icon: ShieldX,
    summary: 'Critical risk. Do not execute. Oracle may be manipulated.',
  },
};

function formatUsd(n: number): string {
  return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function formatPct(n: number, withSign = true): string {
  return `${n >= 0 && withSign ? '+' : ''}${n.toFixed(2)}%`;
}

export function PreTradeSafetyDemo({ apiKey }: { apiKey?: string }) {
  const session = useSession();
  const [asset, setAsset] = useState('ETH');
  const [chainId, setChainId] = useState(1);
  const [action, setAction] = useState('swap');
  const [protocolId, setProtocolId] = useState('aave-v3-ethereum');
  const [amount, setAmount] = useState('100000');

  // Buffer-consumption + recommendedActions are lending-path concepts; only
  // attach a protocol when the action can open/liquidate a position.
  const isLending = action === 'borrow' || action === 'lend';
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SafetyResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function runCheck() {
    setLoading(true);
    setError(null);
    setResult(null);

    try {
      const params = new URLSearchParams({
        asset,
        chainId: String(chainId),
        action,
        tradeAmountUsd: amount,
      });
      if (isLending) params.set('protocolId', protocolId);
      const headers: Record<string, string> = {};
      if (apiKey) {
        headers['X-API-Key'] = apiKey;
      } else if (session?.access_token) {
        headers.Authorization = `Bearer ${session.access_token}`;
      }

      const endpoint = apiKey ? '/api/v1/safety/pre-trade' : '/api/demo/pre-trade';
      const res = await fetch(`${endpoint}?${params.toString()}`, { headers });
      const json = parseApiEnvelope(await res.json(), 'Pre-trade safety response');

      if (!res.ok || !json.success) {
        const code = apiErrorCode(json);
        const message = apiErrorMessage(json, 'Request failed');
        if (res.status === 401 || res.status === 402) {
          setError(`${code}: ${message}`);
        } else {
          setError(`${code}: ${message}`);
        }
        return;
      }

      setResult(requireApiData(json, SafetyResultSchema, 'Pre-trade safety response'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error');
    } finally {
      setLoading(false);
    }
  }

  const canCall = Boolean(session?.access_token || apiKey);

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
      {/* ---- Form ---- */}
      <div className="space-y-5">
        <div>
          <label
            htmlFor="pre-trade-asset"
            className="block text-sm font-medium text-slate-700 mb-1.5"
          >
            Asset
          </label>
          <input
            id="pre-trade-asset"
            type="text"
            value={asset}
            onChange={(e) => setAsset(e.target.value.toUpperCase())}
            placeholder="ETH"
            className="w-full border border-slate-900/20 bg-white px-3.5 py-2.5 font-mono text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
          />
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label
              htmlFor="pre-trade-chain"
              className="block text-sm font-medium text-slate-700 mb-1.5"
            >
              Chain
            </label>
            <select
              id="pre-trade-chain"
              value={chainId}
              onChange={(e) => setChainId(Number(e.target.value))}
              className="w-full border border-slate-900/20 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            >
              {CHAIN_OPTIONS.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label
              htmlFor="pre-trade-action"
              className="block text-sm font-medium text-slate-700 mb-1.5"
            >
              Action
            </label>
            <select
              id="pre-trade-action"
              value={action}
              onChange={(e) => setAction(e.target.value)}
              className="w-full border border-slate-900/20 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            >
              {ACTION_OPTIONS.map((a) => (
                <option key={a.value} value={a.value}>
                  {a.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {isLending && (
          <div>
            <label
              htmlFor="pre-trade-protocol"
              className="block text-sm font-medium text-slate-700 mb-1.5"
            >
              Lending Protocol
            </label>
            <select
              id="pre-trade-protocol"
              value={protocolId}
              onChange={(e) => setProtocolId(e.target.value)}
              className="w-full border border-slate-900/20 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            >
              {PROTOCOL_OPTIONS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>
        )}

        <div>
          <label
            htmlFor="pre-trade-amount"
            className="block text-sm font-medium text-slate-700 mb-1.5"
          >
            Trade size (USD)
          </label>
          <div className="relative">
            <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 text-sm">
              $
            </span>
            <input
              id="pre-trade-amount"
              type="number"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="100000"
              className="w-full border border-slate-900/20 bg-white py-2.5 pl-7 pr-3.5 font-mono text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
        </div>

        <Button
          onClick={runCheck}
          disabled={loading || !canCall}
          className="inline-flex w-full items-center justify-center gap-2 border border-blue-600 bg-blue-600 px-5 py-3 font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
        >
          {loading ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              Checking oracle integrity…
            </>
          ) : (
            <>
              <Sparkles className="w-4 h-4" />
              Run Pre-Trade Safety Check
            </>
          )}
        </Button>

        {!canCall && (
          <p className="text-xs text-slate-500 text-center">
            Sign in or provide an API key below to run a live check.
          </p>
        )}
        {error && (
          <div className="flex items-start gap-2 border-l-2 border-red-500 bg-red-50 p-3 text-sm text-red-700">
            <XCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
            <span className="font-mono">{error}</span>
          </div>
        )}
      </div>

      {/* ---- Result ---- */}
      <div className="space-y-4">
        {!result && !loading && (
          <div className="flex h-full min-h-[300px] flex-col items-center justify-center border-y border-dashed border-slate-300 bg-slate-50 p-8 text-center">
            <ShieldCheck className="w-10 h-10 text-slate-300 mb-3" />
            <p className="text-sm text-slate-500 max-w-xs">
              Fill in the trade intent and run a check. Insight will aggregate cross-oracle
              consensus, deviation, freshness and depeg signals into a single safety verdict.
            </p>
          </div>
        )}

        {result && <VerdictCard result={result} isLending={isLending} />}
      </div>
    </div>
  );
}

function VerdictCard({ result, isLending }: { result: SafetyResult; isLending: boolean }) {
  const cfg = VERDICT_CONFIG[result.verdict];
  const Icon = cfg.icon;

  return (
    <div className="space-y-4">
      <div className={`border-l-2 border-y border-r p-5 ${cfg.border} ${cfg.bg}`}>
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2.5">
            <Icon className={`w-7 h-7 ${cfg.color}`} />
            <div>
              <div className={`text-xl font-bold ${cfg.color}`}>{cfg.label}</div>
              <div className="text-xs text-slate-600">{cfg.summary}</div>
            </div>
          </div>
          <div className="text-right">
            <div className="text-xs text-slate-500">Latency</div>
            <div className="text-sm font-mono text-slate-700">{result.latencyMs}ms</div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
          <Metric label="Consensus Price" value={`$${formatUsd(result.consensusPrice)}`} />
          <Metric
            label="Max Deviation"
            value={formatPct(result.maxDeviationPct)}
            warn={Math.abs(result.maxDeviationPct) >= 3}
          />
          <Metric
            label="Provider Agreement"
            value={`${(result.crossProviderAgreement * 100).toFixed(1)}%`}
            warn={result.crossProviderAgreement < 0.85}
          />
          <Metric
            label={result.mlScore !== null ? 'Combined ML Risk' : 'Rule-based Risk'}
            value={result.manipulationRiskScore.toFixed(2)}
            warn={
              result.mlRiskLevel
                ? result.mlRiskLevel !== 'low'
                : result.manipulationRiskScore >= 0.4
            }
          />
          <Metric
            label="Anomaly (24h)"
            value={result.anomalyScore.toFixed(2)}
            warn={result.anomalyScore >= 0.5}
          />
          {(result.mlScore1h !== null || result.mlScore6h !== null) && (
            <Metric
              label="ML by horizon (1h / 6h)"
              value={`${result.mlScore1h?.toFixed(2) ?? '—'} / ${result.mlScore6h?.toFixed(2) ?? '—'}`}
              warn={result.mlRiskLevel === 'medium' || result.mlRiskLevel === 'high'}
            />
          )}
          {result.mlScore !== null && (
            <p className="col-span-2 text-xs leading-relaxed text-slate-500">
              Combined ML risk is the maximum of the available 1h and 6h scores, calibrated where
              supported. It is advisory; the verdict and recommended position size remain
              rule-based.
              {result.mlModelFreshness === 'stale' &&
                ` Model review is due: trained ${result.mlModelAgeDays ?? 'an unknown number of'} days ago; the review window is ${result.mlModelReviewAfterDays ?? 'unknown'} days.`}
              {result.mlModelFreshness === 'unknown' &&
                ' Model training date is unavailable, so freshness cannot be confirmed.'}
            </p>
          )}
          <Metric
            label="Stale Data Risk"
            value={result.staleDataRisk ? 'Yes' : 'No'}
            warn={result.staleDataRisk}
          />
          <Metric
            label="Recommended Max"
            value={`$${formatUsd(result.recommendedMaxPositionUsd)}`}
          />
        </div>

        <div className="mt-3 pt-2.5 border-t border-slate-200/70 flex items-center gap-1.5 text-[11px] text-slate-500">
          <Sparkles className="w-3 h-3" />
          {result.mlModelVersion ? (
            <span>
              {result.mlModelFreshness === 'stale'
                ? 'Risk score: ML-assisted · model review due'
                : result.mlModelFreshness === 'unknown'
                  ? 'Risk score: ML-assisted · model age unknown'
                  : 'Risk score: ML-assisted · model within review window'}
            </span>
          ) : (
            <span>Risk score: rule-based engine</span>
          )}
        </div>

        {result.attestation && (
          <div className="mt-2.5 flex items-center justify-between border-l-2 border-emerald-500 bg-emerald-50/60 px-3 py-2 text-[11px]">
            <div className="flex items-center gap-1.5 text-emerald-700">
              <ShieldCheck className="w-3 h-3" />
              <span className="font-medium">Attestation issued</span>
              <span className="font-mono text-emerald-600/70">
                {result.attestation.uid.slice(0, 10)}…{result.attestation.uid.slice(-6)}
              </span>
            </div>
            <span className="text-emerald-600/70">EIP-712 · verifiable</span>
          </div>
        )}
      </div>

      {isLending && (
        <LendingSafetyPanel
          protocolSafety={result.protocolSafety}
          actions={result.recommendedActions}
          verdict={result.verdict}
          maxDeviationPct={result.maxDeviationPct}
          crossProviderAgreement={result.crossProviderAgreement}
          participantCount={result.participantCount}
          manipulationRiskScore={result.manipulationRiskScore}
          mlScore1h={result.mlScore1h}
          mlScore6h={result.mlScore6h}
          mlRiskLevel={result.mlRiskLevel}
          anomalyScore={result.anomalyScore}
        />
      )}

      {Object.keys(result.providerPrices).length > 0 && (
        <div className="overflow-hidden border-y border-slate-900/15 bg-white/55">
          <div className="px-4 py-2.5 border-b border-slate-100 bg-slate-50">
            <h4 className="text-sm font-semibold text-slate-700">
              Provider Breakdown ({result.participantCount} providers)
            </h4>
          </div>
          <div className="divide-y divide-slate-100">
            {Object.entries(result.providerPrices).map(([provider, d]) => (
              <div key={provider} className="px-4 py-2.5 flex items-center justify-between text-sm">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-slate-800">{provider}</span>
                  {d.isOutlier && (
                    <span className="px-1.5 py-0.5 text-[10px] font-medium bg-red-100 text-red-700 rounded">
                      OUTLIER
                    </span>
                  )}
                  {d.isStale && (
                    <span className="px-1.5 py-0.5 text-[10px] font-medium bg-amber-100 text-amber-700 rounded">
                      STALE
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-4 font-mono text-xs text-slate-600">
                  <span>${formatUsd(d.price)}</span>
                  <span
                    className={
                      d.deviationPct !== null && Math.abs(d.deviationPct) >= 3
                        ? 'text-red-600 font-semibold'
                        : ''
                    }
                  >
                    {d.deviationPct === null ? 'n/a' : formatPct(d.deviationPct)}
                  </span>
                  <span>{d.dataAgeSeconds === null ? 'n/a' : `${d.dataAgeSeconds}s`}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {result.contributingFactors.length > 0 && (
        <div className="border-y border-slate-900/15 bg-white/55 p-4">
          <div className="flex items-center gap-2 mb-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-500" />
            <h4 className="text-sm font-semibold text-slate-700">Triggered Risk Factors</h4>
          </div>
          <ul className="space-y-1.5">
            {result.contributingFactors.map((f, i) => (
              <li key={i} className="text-xs text-slate-600 flex items-start gap-2">
                <span
                  className={`flex-shrink-0 border-l-2 px-1.5 py-0.5 font-semibold ${
                    f.triggeredVerdict === 'BLOCK'
                      ? 'border-red-500 bg-red-100 text-red-700'
                      : f.triggeredVerdict === 'DANGER'
                        ? 'border-orange-500 bg-orange-100 text-orange-700'
                        : 'border-amber-500 bg-amber-100 text-amber-700'
                  }`}
                >
                  {f.triggeredVerdict}
                </span>
                <span>{f.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {result.depegWarnings.length > 0 && (
        <div className="border-y border-slate-900/15 bg-white/55 p-4">
          <h4 className="text-sm font-semibold text-slate-700 mb-2">Active Stablecoin Depeg</h4>
          <div className="flex flex-wrap gap-2">
            {result.depegWarnings.map((w) => (
              <span
                key={w.stablecoin}
                className="border-l-2 border-amber-500 bg-amber-50 px-2.5 py-1 font-mono text-xs text-slate-700"
              >
                {w.stablecoin}: {formatPct(w.deviationPct)}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Metric({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-slate-500">{label}</span>
      <span className={`font-mono font-medium ${warn ? 'text-red-600' : 'text-slate-800'}`}>
        {value}
      </span>
    </div>
  );
}
