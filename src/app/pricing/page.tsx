import Link from 'next/link';

import { ShieldCheck, Terminal } from 'lucide-react';

import {
  MarketingCallout,
  MarketingCTA,
  MarketingFlow,
  MarketingPageFrame,
  MarketingPageHeader,
  MarketingSectionHeading,
} from '@/components/marketing/MarketingPrimitives';
import { DataAccessTierMatrix, PricingSection } from '@/components/pricing';
import { METERING_CLASS_ORDER, creditCostRange } from '@/lib/billing/metering';
import { INSIGHT_TELEGRAM_BOT_URL } from '@/lib/telegram/botLink';

import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Pricing — Insight Oracle Evidence Infrastructure',
  description:
    'Choose capacity for Insight REST API, AI/MCP, and Guard SDK usage. Every paying user gets every endpoint, with transparent per-call credit metering and prepaid top-ups.',
};

// Derived from metering.ts so re-pricing a class updates this ledger too.
const CREDIT_COST_RANGE = creditCostRange();
const METERING_LADDER_LABEL = `${METERING_CLASS_ORDER[0]}–${
  METERING_CLASS_ORDER[METERING_CLASS_ORDER.length - 1]
}`;

const BILLING_FACTS = [
  {
    value: '400',
    label: 'Trial credits',
    detail: 'One-time grant after email verification, never resets',
  },
  {
    value: METERING_LADDER_LABEL,
    label: 'Metering classes',
    detail: `${CREDIT_COST_RANGE.min} to ${CREDIT_COST_RANGE.max} credits per call`,
  },
  {
    value: '100%',
    label: 'Capability access',
    detail: 'Every endpoint on every paid path',
  },
  {
    value: 'USDC',
    label: 'Plan currency',
    detail: 'Crypto checkout without auto-renewal',
  },
];

const X402_PAY_PER_CALL_FACTS = [
  {
    value: '$0.002–$0.040',
    label: 'Per MCP call',
    detail: 'Trade Guard is priced by operation; product calls use their listed rate',
  },
  {
    value: '0',
    label: 'Credentials',
    detail: 'No account, no API key: the 402 quote is the contract',
  },
  {
    value: 'HTTP 402',
    label: 'Machine-native',
    detail: 'Agents discover the price in HTTP 402 and retry with x402 or MPP',
  },
  {
    value: 'BLOCK',
    label: 'Still charged',
    detail: 'A BLOCK verdict is a complete check; the answer, not the outcome, is the product',
  },
];

const PRODUCT_PRICES = [
  {
    name: 'Trade Guard',
    price: '$0.002–$0.040',
    unit: 'per call, op-priced',
    summary: 'Read-only checks and trade-safety checks have different rates.',
    detail:
      'Read-only ops cost 2–4 credits ($0.002–$0.004). The trade-safety ops (check_safety, prepare_swap, prepare_perp_order) cost 40 credits ($0.040), which is both the per-call price and the product ceiling price_analytics batch mode is billed per asset at 2 credits each: MCP accepts at most 10 assets, so the op caps at 20 credits ($0.020). A 20-item cap applies only to get_oracle_prices_batch.queries and the REST /api/v1/prices/batch route, not to MCP price_analytics.',
    credits: '2–40 credits (40 = per trade-safety op, also the ceiling)',
  },
  {
    name: 'Trade Proof',
    price: '$0.040',
    unit: 'per call',
    summary: 'Signed trade records, execution receipts, and live evidence reads.',
    detail:
      'Signed evidence: begin the trade record, issue the execution receipt, or verify evidence offline. verify_evidence is free for the three offline kinds (execution_pair, base_agent_swap, solana_swap); live reads are 40 credits / $0.040.',
    credits: '40 credits',
  },
  {
    name: 'Position Lifecycle',
    price: '$0.100',
    unit: 'per position',
    summary: 'Four guard checks and one execution receipt for a single position.',
    detail:
      'Four bundled guard checks and one execution receipt for a single position; in-bundle calls are not charged again.',
    credits: '100 credits',
  },
];

export default function PricingPage() {
  return (
    <>
      <MarketingPageFrame className="pricing-marketing-page">
        <MarketingPageHeader
          index="05"
          eyebrow="Insight pricing"
          title="Clear pricing for oracle evidence and decision assessments."
          description="Start with a one-time credit grant, choose a monthly or annual allowance, or pay per call. REST API, AI/MCP, and Guard SDK share one Insight credit wallet and the same endpoint access."
          actions={[
            { href: '/register?redirect=/pricing', label: 'Start with 400 credits' },
            { href: '/docs/api', label: 'Read metering docs' },
          ]}
        />

        <div className="border-b border-slate-900/10 py-6">
          <MarketingCallout
            eyebrow="Telegram Bot"
            title="Review the check cost before you confirm."
            description="For eligible Bot checks, Insight shows the cost before fetching data and asks you to confirm. A charge is retained only after a trusted result is delivered. Bot checks follow this confirmation flow; the credit plans below cover REST API, AI/MCP, and Guard SDK usage."
            action={{ href: INSIGHT_TELEGRAM_BOT_URL, label: 'Open the Insight Bot' }}
          />
        </div>

        <div className="py-8 sm:py-10">
          <MarketingFlow
            label="From first call to scale"
            steps={[
              {
                title: 'Start free',
                description: 'Verify your email to receive 400 one-time credits.',
              },
              {
                title: 'Choose an interface',
                description: 'Use REST, MCP, or Guard SDK with the same wallet.',
              },
              {
                title: 'Scale usage',
                description: 'Choose a subscription or add prepaid credits.',
              },
              {
                title: 'Pay per call',
                description: 'Use x402 when agents need account-free access.',
              },
            ]}
          />
        </div>

        <div className="pricing-fact-ledger grid border-b border-slate-900/15 sm:grid-cols-2 lg:grid-cols-4">
          {BILLING_FACTS.map((fact, index) => (
            <div
              key={fact.label}
              className="pricing-fact-record border-b border-r border-slate-900/10 bg-white/30 px-0 py-6 sm:px-5 first:sm:pl-0"
            >
              <span className="font-mono text-[10px] text-blue-700">
                {String(index + 1).padStart(2, '0')}
              </span>
              <p className="mt-4 text-2xl font-semibold tracking-tight text-slate-950">
                {fact.value}
              </p>
              <p className="mt-2 text-xs font-semibold uppercase tracking-[0.1em] text-slate-600">
                {fact.label}
              </p>
              <p className="mt-2 text-xs leading-relaxed text-slate-500">{fact.detail}</p>
            </div>
          ))}
        </div>

        <section className="home-chapter border-b border-slate-900/10 py-12 sm:py-16 lg:py-20">
          <MarketingSectionHeading
            index="01"
            eyebrow="Select capacity"
            title="One evidence layer. Four operating scales."
            description="Starter and Usage Pack tiers provide monthly credits and a fixed request rate. Enterprise removes the monthly cap under a separate agreement."
          />
          <PricingSection />
        </section>

        <section className="home-chapter border-b border-slate-900/10 py-12 sm:py-16 lg:py-20">
          <MarketingSectionHeading
            index="02"
            eyebrow="Product pricing"
            title="Product tools, metered by the work they do."
            description="Trade Guard is priced by operation rather than a single flat rate. Other tools have one product price. Listed prices are available through the credit wallet or x402."
          />
          <div className="pricing-fact-ledger grid border-b border-slate-900/15 sm:grid-cols-2 lg:grid-cols-4">
            {PRODUCT_PRICES.map((product, index) => (
              <div
                key={product.name}
                className="pricing-fact-record border-b border-r border-slate-900/10 bg-white/30 px-0 py-6 sm:px-5 first:sm:pl-0"
              >
                <span className="font-mono text-[10px] text-blue-700">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <p className="mt-4 text-xs font-semibold uppercase tracking-[0.1em] text-slate-600">
                  {product.name}
                </p>
                <p className="mt-2 text-2xl font-semibold tracking-tight text-slate-950">
                  {product.price}
                </p>
                <p className="mt-1 text-xs text-slate-600">{product.unit}</p>
                <p className="mt-2 text-xs leading-relaxed text-slate-500">{product.summary}</p>
                <p className="mt-2 font-mono text-[11px] text-blue-700">{product.credits}</p>
                <details className="pricing-rate-details mt-4 border-t border-slate-900/10 pt-3">
                  <summary className="cursor-pointer text-xs font-semibold text-slate-600 hover:text-blue-700">
                    Rate details
                  </summary>
                  <p className="mt-2 text-xs leading-relaxed text-slate-500">{product.detail}</p>
                </details>
              </div>
            ))}
          </div>
          <p className="mt-5 max-w-3xl text-sm leading-relaxed text-slate-500">
            REST resources are priced per call alongside the four products. The signed oracle
            configuration snapshot —{' '}
            <code className="font-mono text-xs text-slate-700">
              POST /api/v1/oracle-config/snapshot
            </code>{' '}
            — costs <span className="font-semibold text-slate-700">$0.50 per call</span>, or an
            equivalent <span className="font-semibold text-slate-700">500 credits</span> with an API
            key.
          </p>
        </section>

        <section
          id="x402-pay-per-call"
          className="home-chapter py-12 sm:py-16 lg:py-20"
          aria-labelledby="x402-pay-per-call-title"
        >
          <MarketingSectionHeading
            index="03"
            eyebrow="For agents · pay per call"
            title="Pay per call, with no account or subscription."
            titleId="x402-pay-per-call-title"
            description="An agent gets a route-specific quote, pays for each request, and retries for its result. No API key or monthly commitment is needed. Frequent workloads can use the shared credit wallet instead."
          />
          <div className="lg:pl-[calc(35%+3rem)]">
            <details className="pricing-rate-details mt-4 max-w-3xl border-y border-slate-900/10 py-3">
              <summary className="cursor-pointer text-sm font-semibold text-slate-700 hover:text-blue-700">
                Route, protocol, and rate details
              </summary>
              <p className="mt-3 text-sm leading-relaxed text-slate-500">
                <code className="font-mono text-base">GET /api/v1/safety/pre-trade</code> speaks the
                x402 and optional MPP protocols. A request without credentials receives an HTTP 402
                quote; the agent pays the quoted USDC price on one of the rails in that
                challenge&apos;s <code className="font-mono text-base">accepts[]</code> — currently
                HyperEVM (eip155:999), Base (eip155:8453) and Solana mainnet for generic MCP calls,
                while chain-bound guard routes quote their own chain — and retries with a signed
                payment to receive the full result. The REST pre-trade risk verdict is $0.02 (C3).
                On the MCP surface, the <code className="font-mono text-base">trade_guard</code>{' '}
                trade-safety ops (<code className="font-mono text-base">check_safety</code>,{' '}
                <code className="font-mono text-base">prepare_swap</code>,{' '}
                <code className="font-mono text-base">prepare_perp_order</code>) are $0.040 each;
                read-only Trade Guard ops start at $0.002. Humans and teams with ongoing volume
                should use the credit plans above instead.
              </p>
            </details>
            <div className="mt-6 flex flex-wrap gap-3">
              <Link
                href="/docs/x402"
                className="inline-flex items-center gap-2 border border-slate-950 bg-slate-950 px-4 py-2 text-sm font-semibold text-white transition-colors hover:border-blue-700 hover:bg-blue-700"
              >
                <Terminal className="h-4 w-4" />
                Copy-paste quickstart
              </Link>
              <Link
                href="/docs/x402#verify"
                className="inline-flex items-center gap-2 border border-slate-900/20 bg-white px-4 py-2 text-sm font-semibold text-slate-700 transition-colors hover:border-blue-500 hover:text-blue-700"
              >
                <ShieldCheck className="h-4 w-4" />
                Verify a receipt
              </Link>
            </div>
          </div>
          <div className="pricing-fact-ledger grid border-b border-slate-900/15 sm:grid-cols-2 lg:grid-cols-4">
            {X402_PAY_PER_CALL_FACTS.map((fact, index) => (
              <div
                key={fact.label}
                className="pricing-fact-record border-b border-r border-slate-900/10 bg-white/30 px-0 py-6 sm:px-5 first:sm:pl-0"
              >
                <span className="font-mono text-[10px] text-blue-700">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <p className="mt-4 text-2xl font-semibold tracking-tight text-slate-950">
                  {fact.value}
                </p>
                <p className="mt-2 text-xs font-semibold uppercase tracking-[0.1em] text-slate-600">
                  {fact.label}
                </p>
                <p className="mt-2 text-xs leading-relaxed text-slate-500">{fact.detail}</p>
              </div>
            ))}
          </div>
        </section>
      </MarketingPageFrame>

      <div className="border-y border-slate-900/10">
        <DataAccessTierMatrix />
      </div>

      <MarketingPageFrame className="pricing-marketing-page">
        <MarketingCTA
          eyebrow="Use Insight in your workflow"
          title="Start with the interface that fits your team."
          description="Browse public evidence on the website, connect through REST or MCP, or use the Guard SDK for application workflows."
          actions={[
            { href: '/register?redirect=/pricing', label: 'Create an Insight account' },
            { href: '/developers', label: 'Explore developer options' },
          ]}
        />
      </MarketingPageFrame>
    </>
  );
}
