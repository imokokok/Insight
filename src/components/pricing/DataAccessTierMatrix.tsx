'use client';

import { Check, Globe, Lock, Zap } from 'lucide-react';

import { CREDIT_PACKS, PLANS } from '@/lib/billing/plans';

/**
 * Data Access Matrix
 *
 * In the Codex-style model there are NO feature tiers and NO feature gating:
 * any paying user (subscription or topped-up credit wallet) can call every
 * endpoint and MCP tool. The only gate is the credit wallet — a call is
 * allowed iff the balance covers its metering-class cost.
 *
 * This component therefore documents two access surfaces:
 *   - Public website browsing (free, no key): prices, protocols, rankings, and reports.
 *   - Programmatic REST API / AI-MCP / Guard SDK access (paid, credit-metered): everything,
 *     priced per call (C1–C4) from the same wallet.
 *
 * The authoritative per-call pricing lives in src/lib/billing/metering.ts;
 * plan definitions (Starter / Usage Pack / Enterprise) live in src/lib/billing/plans.ts.
 */

// --- Access surface data -----------------------------------------------------

interface AccessRow {
  label: string;
  web: boolean; // free public website (no key)
  api: boolean; // REST API / MCP / Guard SDK (paid, credit-metered)
  hint?: string;
}

const accessRows: AccessRow[] = [
  {
    label: 'Prices, feed health & provider listings',
    web: true,
    api: true,
    hint: 'The website embeds these; the API serves them machine-readable.',
  },
  {
    label: 'Oracle reliability rankings & reputation',
    web: true,
    api: true,
    hint: 'Full 90-day trend on every paying key — no per-plan trend caps.',
  },
  {
    label: 'Daily reliability reports',
    web: true,
    api: true,
  },
  {
    label: 'Deviation, correlation & divergence signals',
    web: false,
    api: true,
  },
  {
    label: 'Historical snapshots (90-day archive, 30-min grain)',
    web: false,
    api: true,
  },
  {
    label: 'Protocol risk parameters & liquidation stress tests',
    web: false,
    api: true,
  },
  {
    label: 'Unified Peg Risk for stablecoins, wrapped assets & LSTs',
    web: false,
    api: true,
  },
  {
    label: 'Anomaly detection (30-day window)',
    web: false,
    api: true,
  },
  {
    label: 'Oracle exposure analysis, cross-chain spreads, incidents',
    web: false,
    api: true,
  },
  {
    label: 'Pre-trade risk verdicts & attested receipts',
    web: false,
    api: true,
  },
  {
    label: 'CSV / Excel export & batch query queue',
    web: false,
    api: true,
  },
];

// --- Cell renderer -----------------------------------------------------------

function AccessCell({ value }: { value: boolean }) {
  if (value) {
    return (
      <span className="inline-flex items-center justify-center">
        <Check className="w-4 h-4 text-success-500" />
      </span>
    );
  }
  return (
    <span className="inline-flex items-center justify-center">
      <Lock className="w-3.5 h-3.5 text-slate-300" />
    </span>
  );
}

// --- Component ---------------------------------------------------------------

export function DataAccessTierMatrix({ className = '' }: { className?: string }) {
  return (
    <section className={`pricing-access-matrix bg-white/35 py-16 sm:py-20 ${className}`}>
      <div className="editorial-frame mx-auto max-w-[1440px] px-5 sm:px-8 lg:px-12">
        {/* Section header */}
        <div className="mb-12 grid gap-4 border-b border-slate-900/15 pb-5 lg:grid-cols-[0.8fr_1.7fr]">
          <p className="editorial-index">04 — Inspect access</p>
          <div>
            <h2 className="text-3xl sm:text-4xl font-bold text-slate-900 tracking-tight mb-4">
              One platform, no feature gates
            </h2>
            <p className="max-w-2xl text-lg text-slate-600">
              Public website browsing is free. REST API, AI/MCP, and Guard SDK calls share one
              credit wallet — every endpoint and tool is open to any paying user, priced per call by
              data class.
            </p>
          </div>
        </div>

        {/* Desktop table (hidden on mobile) */}
        <div className="pricing-access-table hidden overflow-x-auto border-y border-slate-900/15 bg-white/50 md:block">
          <table className="w-full border-collapse">
            <thead>
              <tr className="border-b border-slate-100 bg-slate-50/70">
                <th className="text-left py-4 px-4 text-sm font-semibold text-slate-900 w-2/5">
                  Data category
                </th>
                <th className="text-center py-4 px-4 text-sm font-semibold text-slate-700">
                  <span className="inline-flex items-center gap-1.5">
                    <Globe className="w-4 h-4" />
                    Website browsing
                  </span>
                  <span className="block text-xs font-normal text-slate-400 mt-0.5">
                    free, no key
                  </span>
                </th>
                <th className="text-center py-4 px-4 text-sm font-semibold text-blue-700">
                  <span className="inline-flex items-center gap-1.5">
                    <Zap className="w-4 h-4" />
                    Programmatic access
                  </span>
                  <span className="block text-xs font-normal text-slate-400 mt-0.5">
                    REST API, MCP &amp; SDK · credit-metered
                  </span>
                </th>
              </tr>
            </thead>
            <tbody>
              {accessRows.map((row) => (
                <tr
                  key={row.label}
                  className="border-b border-slate-100 hover:bg-slate-50/50 transition-colors"
                >
                  <td className="py-3 px-4">
                    <div>
                      <span className="text-sm text-slate-700">{row.label}</span>
                      {row.hint && <p className="text-xs text-slate-400 mt-0.5">{row.hint}</p>}
                    </div>
                  </td>
                  <td className="text-center py-3 px-4">
                    <AccessCell value={row.web} />
                  </td>
                  <td className="text-center py-3 px-4">
                    <AccessCell value={row.api} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Mobile card layout (hidden on desktop) */}
        <div className="md:hidden space-y-4">
          {accessRows.map((row) => (
            <div
              key={row.label}
              className="pricing-access-record overflow-hidden border-y border-slate-900/15 bg-white/50"
            >
              <div className="p-4 bg-white">
                <div className="flex items-start justify-between gap-3 mb-2">
                  <span className="text-sm text-slate-700 flex-1">{row.label}</span>
                </div>
                {row.hint && <p className="text-xs text-slate-400 mb-2">{row.hint}</p>}
                <div className="flex items-center gap-4 text-xs">
                  <span className="flex items-center gap-1">
                    <Globe className="w-3.5 h-3.5 text-slate-400" />
                    <span className="text-slate-400">Website:</span>
                    <AccessCell value={row.web} />
                  </span>
                  <span className="flex items-center gap-1">
                    <Zap className="w-3.5 h-3.5 text-blue-400" />
                    <span className="text-slate-400">API / MCP / SDK:</span>
                    <AccessCell value={row.api} />
                  </span>
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* Footnote */}
        <p className="text-xs text-slate-400 text-center mt-8 max-w-2xl mx-auto">
          {`New users get 400 free trial credits after email verification. API, MCP, and SDK access starts at a $${PLANS.developer.priceMonthly} ${PLANS.developer.name} subscription (${PLANS.developer.monthlyQuota.toLocaleString()} credits/mo) or a $${CREDIT_PACKS.starter.priceUsd} prepaid Starter pack. Public website browsing remains free.`}
        </p>
      </div>
    </section>
  );
}
