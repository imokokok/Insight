import Link from 'next/link';

import {
  ArrowRight,
  Award,
  FileText,
  GitCompare,
  Gauge,
  Layers,
  Search,
  Shield,
  ShieldCheck,
} from 'lucide-react';

interface Feature {
  icon: React.ReactNode;
  title: string;
  description: string;
  href: string;
  highlights: string[];
  accent: 'blue' | 'emerald' | 'amber' | 'red';
}

const features: Feature[] = [
  {
    icon: <ShieldCheck className="w-6 h-6" />,
    title: 'Decision Input Assessment',
    description:
      'Assess supported action inputs through the API and retain optional verifiable assessment records.',
    href: '/solutions/lending',
    highlights: [
      'Pre-trade assessment of decision inputs with machine-readable factors',
      'Clear boundary: your policy, signer, and execution remain yours',
    ],
    accent: 'blue',
  },
  {
    icon: <ShieldCheck className="w-6 h-6" />,
    title: 'Position Stress Test',
    description:
      'Evaluate supported lending positions with position and oracle context from Insight APIs or the Telegram Bot.',
    href: '/solutions/lending',
    highlights: [
      'Multi-asset collateral and borrow support',
      'Health factor gauge and safety buffer analysis',
      'Protocol-derived liquidation thresholds',
      'Pre-trade borrow check: buffer-consumption bar + freeze / wait / add-collateral actions',
    ],
    accent: 'emerald',
  },
  {
    icon: <Gauge className="w-6 h-6" />,
    title: 'Peg Risk',
    description:
      'Request supported stablecoin, wrapped-asset, and liquid-staking context through the API.',
    href: '/api',
    highlights: [
      'All-assets, stablecoin, and wrapped/LST risk channels',
      'Multi-oracle and market-source deviation evidence',
      'On-chain LST exchange-rate integration',
      'Affected protocol mapping for collateral and borrow roles',
      'Risk level classification with duration tracking',
    ],
    accent: 'amber',
  },
  {
    icon: <Search className="w-6 h-6" />,
    title: 'Oracle Evidence',
    description:
      'Query current prices from supported providers with source metadata and freshness context.',
    href: '/api',
    highlights: [
      'Provider and network context in machine-readable responses',
      'On-chain data and confidence intervals where supported',
      'Use REST API, MCP-compatible clients, or the Telegram Bot',
    ],
    accent: 'blue',
  },
  {
    icon: <GitCompare className="w-6 h-6" />,
    title: 'Cross-Provider Comparisons',
    description:
      'Build cross-provider views of prices and divergence signals from machine-readable API responses.',
    href: '/docs/api-reference',
    highlights: [
      'Provider-aware price and consensus data',
      'Supported chain and asset coverage',
      'Risk context and source health where available',
    ],
    accent: 'blue',
  },
  {
    icon: <Award className="w-6 h-6" />,
    title: 'Provider Reputation Data',
    description:
      'Use provider-performance data in monitoring and application workflows through public API endpoints.',
    href: '/docs/api-reference',
    highlights: [
      '7-day rolling aggregated scores',
      '5-metric evaluation framework',
      'Provider-level history and performance context',
    ],
    accent: 'red',
  },
  {
    icon: <FileText className="w-6 h-6" />,
    title: 'Historical Risk Reports',
    description:
      'Access generated market snapshots and anomaly data through machine-readable endpoints.',
    href: '/docs/api-reference',
    highlights: [
      'Daily consensus price and deviation summaries',
      'Unified Peg Risk summaries across stablecoins and wrapped/LST assets',
      'Provider rankings and risk highlights',
    ],
    accent: 'blue',
  },
];

const accentStyles = {
  blue: {
    bg: 'bg-blue-50',
    text: 'text-blue-600',
    border: 'group-hover:border-blue-200',
    dot: 'bg-blue-500',
  },
  emerald: {
    bg: 'bg-emerald-50',
    text: 'text-emerald-600',
    border: 'group-hover:border-emerald-200',
    dot: 'bg-emerald-500',
  },
  amber: {
    bg: 'bg-amber-50',
    text: 'text-amber-600',
    border: 'group-hover:border-amber-200',
    dot: 'bg-amber-500',
  },
  red: {
    bg: 'bg-red-50',
    text: 'text-red-600',
    border: 'group-hover:border-red-200',
    dot: 'bg-red-500',
  },
};

const quickCards = [
  {
    icon: Search,
    title: 'REST API and MCP',
    description: 'Request prices, risk context, and assessments',
    tone: 'blue',
  },
  {
    icon: Shield,
    title: 'Telegram Bot',
    description: 'Run supported read-only scenario checks in chat',
    tone: 'emerald',
  },
  {
    icon: Gauge,
    title: 'Scenario Coverage',
    description: 'Lending, perpetuals, DEX swaps, and prediction markets',
    tone: 'amber',
  },
  {
    icon: FileText,
    title: 'Verifiable Receipts',
    description: 'Check supported signed evidence in your browser',
    tone: 'blue',
  },
];

const quickCardStyles: Record<string, string> = {
  blue: 'bg-blue-50/60 border-blue-100 hover:border-blue-200',
  emerald: 'bg-emerald-50/60 border-emerald-100 hover:border-emerald-200',
  amber: 'bg-amber-50/60 border-amber-100 hover:border-amber-200',
};

const quickIconStyles: Record<string, string> = {
  blue: 'text-blue-600',
  emerald: 'text-emerald-600',
  amber: 'text-amber-600',
};

export default function FeaturesGuideSection() {
  return (
    <section id="features" className="py-16 scroll-mt-20 border-t border-slate-100">
      <div className="mb-10">
        <div className="flex items-center gap-3 mb-4">
          <div className="border border-blue-200 bg-blue-50 p-2">
            <Layers className="w-5 h-5 text-blue-700" />
          </div>
          <h2 className="text-2xl font-bold text-slate-900">Capabilities and Integration Paths</h2>
        </div>
        <p className="text-slate-600 leading-relaxed">
          Access Insight through the REST API, MCP-compatible clients, the Guard SDK, and Telegram
          Bot.
        </p>
      </div>

      <div className="grid grid-cols-1 border-l border-t border-slate-900/15 lg:grid-cols-2">
        {features.map((feature, index) => {
          const accent = accentStyles[feature.accent];
          return (
            <Link
              key={index}
              href={feature.href}
              className={`group block border-b border-r bg-white p-6 transition-colors hover:bg-blue-50/30 ${accent.border}`}
            >
              <div className="flex items-start gap-4 mb-4">
                <div
                  className={`flex h-12 w-12 flex-shrink-0 items-center justify-center border border-slate-900/10 ${accent.bg} ${accent.text}`}
                >
                  {feature.icon}
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-lg font-semibold text-slate-900 mb-2 group-hover:text-blue-600 transition-colors">
                    {feature.title}
                  </h3>
                  <p className="text-sm text-slate-600 leading-relaxed">{feature.description}</p>
                </div>
              </div>

              <div className="space-y-2 mb-5">
                {feature.highlights.map((highlight, idx) => (
                  <div key={idx} className="flex items-center gap-2 text-sm text-slate-700">
                    <span className={`w-1.5 h-1.5 rounded-full ${accent.dot} flex-shrink-0`} />
                    <span>{highlight}</span>
                  </div>
                ))}
              </div>

              <div className="inline-flex items-center gap-2 text-sm font-medium text-blue-600 group-hover:text-blue-700 transition-colors">
                Learn More
                <ArrowRight className="w-4 h-4 group-hover:translate-x-0.5 transition-transform" />
              </div>
            </Link>
          );
        })}
      </div>

      <div className="mt-8 grid grid-cols-1 border-l border-t border-slate-900/15 sm:grid-cols-2 lg:grid-cols-4">
        {quickCards.map((card, index) => {
          const Icon = card.icon;
          return (
            <div
              key={index}
              className={`flex items-center gap-3 border-b border-r p-4 transition-colors ${quickCardStyles[card.tone]}`}
            >
              <Icon className={`w-5 h-5 ${quickIconStyles[card.tone]} flex-shrink-0`} />
              <div>
                <p className="text-sm font-semibold text-slate-900">{card.title}</p>
                <p className="text-xs text-slate-600">{card.description}</p>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
