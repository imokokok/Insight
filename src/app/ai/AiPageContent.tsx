'use client';

import { useEffect, useMemo, useState } from 'react';

import Link from 'next/link';
import { useRouter } from 'next/navigation';

import { Bot, Brain, Code2, ExternalLink, Key, ShieldCheck, Terminal, Zap } from 'lucide-react';
import { z } from 'zod';

import { ApiKeyManager } from '@/components/api-keys';
import { DeveloperPathSwitch } from '@/components/developer/DeveloperPathSwitch';
import { EditorialWorkspaceHeader, EvidenceProcessRail } from '@/components/editorial';
import { PricingCtaSection } from '@/components/pricing';
import { Button } from '@/components/ui/Button';
import { parseApiEnvelope, requireApiData } from '@/lib/api/client/responseValidation';
import { PLANS } from '@/lib/billing/plans';
import { announceNavigationStart } from '@/lib/navigation/progress';
import { createLogger } from '@/lib/utils/logger';
import { useSession, useUser } from '@/stores/authStore';

import { McpConfigGenerator } from '../mcp/components/McpConfigGenerator';
import { McpPlayground } from '../mcp/components/McpPlayground';

import { CodeSnippetGenerator } from './components/CodeSnippetGenerator';
import { PreTradeSafetyDemo } from './components/PreTradeSafetyDemo';

const logger = createLogger('ai-page');

interface ApiKeyItem {
  id: string;
  name: string;
  prefix: string;
  plainKey?: string;
}
const ApiKeyListSchema = z.object({
  keys: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      prefix: z.string(),
      plainKey: z.string().optional(),
    })
  ),
});

const CAPABILITIES = [
  {
    icon: ShieldCheck,
    title: 'Pre-Trade Safety Check',
    description:
      'Before any swap/borrow/lend, agents call one tool to assess cross-oracle consensus, deviation, freshness and depeg — getting a PASS / CAUTION / DANGER / BLOCK verdict.',
    accent: 'text-emerald-600 bg-emerald-50',
  },
  {
    icon: Brain,
    title: 'Manipulation Risk Score',
    description:
      'An advisory 0–1 score based on oracle signals. When ML is active, the composite is the maximum of the available 1h and 6h scores, calibrated where supported; those horizon scores are shown separately. It does not change the rule-based verdict or position limit.',
    accent: 'text-blue-700 bg-blue-50',
  },
  {
    icon: Terminal,
    title: 'Three MCP Product Tools',
    description:
      'trade_guard, trade_proof and position_lifecycle cover prices, consensus, risk summaries, position stress tests, Peg Risk, RWA diagnostics, reputation rankings and feed health — all callable by any MCP-compatible client. The 13 pre-consolidation names remain as deprecated aliases until 2027-01-06.',
    accent: 'text-blue-600 bg-blue-50',
  },
  {
    icon: Zap,
    title: 'Agent-Native Verdicts',
    description:
      'Every verdict ships with machine-readable factors AND a plain-English guidance line, so agents can both gate execution and explain decisions to humans.',
    accent: 'text-amber-600 bg-amber-50',
  },
];

function AgentDecisionCanvas() {
  return (
    <div className="agent-decision-canvas" aria-label="Illustrative agent decision path">
      <div className="agent-decision-topline">
        <span>Decision architecture / illustrative</span>
        <span>Before an on-chain action</span>
      </div>
      <div className="agent-decision-flow">
        <div className="agent-decision-cell">
          <span>01 / Agent intent</span>
          <strong>What is about to happen?</strong>
          <p>Declare the asset, chain, action, and trade size.</p>
        </div>
        <div className="agent-decision-cell agent-decision-core">
          <span>02 / Insight evidence</span>
          <strong>Inspect the oracle record.</strong>
          <div className="agent-decision-signals">
            <i>Consensus</i>
            <i>Freshness</i>
            <i>Deviation</i>
            <i>Peg risk</i>
          </div>
        </div>
        <div className="agent-decision-cell">
          <span>03 / Your policy</span>
          <strong>Act, ask, or halt.</strong>
          <p>Use the returned verdict and reason codes in your own execution policy.</p>
        </div>
      </div>
      <div className="agent-decision-footer">
        <span>Machine-readable factors</span>
        <span>Human-readable explanation</span>
        <span>Verifiable receipt path</span>
      </div>
    </div>
  );
}

export function AiPageContent() {
  const router = useRouter();
  const user = useUser();
  const session = useSession();
  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [configuredApiKey, setConfiguredApiKey] = useState('');

  useEffect(() => {
    if (!session?.access_token) return;

    let cancelled = false;

    fetch('/api/user/api-keys', {
      headers: { Authorization: `Bearer ${session.access_token}` },
    })
      .then((res) => res.json())
      .then((payload: unknown) => {
        if (cancelled) return;
        const result = parseApiEnvelope(payload, 'API key list response');
        if (result.success) {
          setKeys(requireApiData(result, ApiKeyListSchema, 'API key list response').keys);
        }
      })
      .catch((err) => {
        logger.error(
          'Failed to load API keys',
          err instanceof Error ? err : new Error(String(err))
        );
      });

    return () => {
      cancelled = true;
    };
  }, [session?.access_token]);

  const defaultApiKey = useMemo(() => {
    const keyWithPlain = keys.find((k) => k.plainKey);
    return keyWithPlain?.plainKey;
  }, [keys]);

  return (
    <div className="editorial-workspace evidence-workbench developer-workbench agent-workbench min-h-screen">
      {/* ============================ HERO ============================ */}
      <section className="editorial-frame mx-auto max-w-[1440px] px-5 pt-4 sm:px-8 lg:px-12">
        <EditorialWorkspaceHeader
          index="10"
          stage="Automate"
          eyebrow="AI agents · Oracle transparency and risk intelligence"
          title="Give agents oracle evidence before they act."
          description="Insight turns cross-oracle consensus, manipulation risk, freshness, and depeg exposure into machine-readable verdicts an agent can use to gate execution and explain its decision."
          evidence={['Pre-trade verdict', 'Continuous watch', 'Signed receipt']}
          action={
            <div className="flex flex-wrap items-center gap-2">
              <a
                href="#pre-trade"
                className="inline-flex items-center gap-2 border border-slate-950 bg-slate-950 px-4 py-2 text-sm font-medium text-white transition-colors hover:border-blue-700 hover:bg-blue-700"
              >
                <ShieldCheck className="w-4 h-4" />
                Try the Safety Check
              </a>
              <a
                href="#config"
                className="inline-flex items-center gap-2 border border-slate-900/20 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:border-blue-400 hover:text-blue-700"
              >
                <Bot className="w-4 h-4" />
                Connect an Agent
              </a>
            </div>
          }
        />

        <EvidenceProcessRail
          label="Agent decision loop"
          items={[
            { label: 'Declare intent', detail: 'Asset · chain · action' },
            { label: 'Evaluate evidence', detail: 'Consensus · freshness · risk' },
            { label: 'Act or halt', detail: 'Verdict · explanation · proof' },
          ]}
        />

        <DeveloperPathSwitch current="ai" />

        <AgentDecisionCanvas />

        <nav
          className="agent-transport-strip flex flex-wrap gap-x-6 gap-y-2 border-b border-slate-900/15 py-4 text-xs text-slate-500"
          aria-label="On this page"
        >
          <span>Jump to</span>
          <a href="#pre-trade">Pre-trade assessment</a>
          <a href="#config">MCP config</a>
          <a href="#playground">Playground</a>
          <Link href="/pricing">Pricing</Link>
          <Link href="/verify">Verify a receipt</Link>
          <a
            href="https://modelcontextprotocol.io"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-blue-700 hover:underline"
          >
            MCP specification <ExternalLink className="h-3 w-3" />
          </a>
        </nav>
      </section>

      {/* ======================= CAPABILITIES ======================= */}
      <section className="py-14 sm:py-20">
        <div className="editorial-frame mx-auto max-w-[1440px] px-5 sm:px-8 lg:px-12">
          <div className="mb-10 grid gap-4 border-b border-slate-900/15 pb-5 lg:grid-cols-[0.8fr_1.7fr]">
            <p className="editorial-index">01 — Decision surface</p>
            <div>
              <h2 className="text-3xl font-bold text-slate-900 mb-4">Built for the AI agent era</h2>
              <p className="max-w-2xl text-lg text-slate-600">
                Cross-oracle observations become explainable assessments, monitoring signals, and
                signed evidence that an agent can incorporate into its own decision policy.
              </p>
            </div>
          </div>

          <div className="agent-capability-ledger grid grid-cols-1 border-y border-slate-900/15 sm:grid-cols-2 lg:grid-cols-4">
            {CAPABILITIES.map((cap, capIndex) => (
              <div
                key={cap.title}
                className="agent-capability-card border-b border-r border-slate-900/10 bg-white/35 p-6 transition-colors hover:bg-blue-50/35"
              >
                <span className="developer-record-index">
                  A—{String(capIndex + 1).padStart(2, '0')}
                </span>
                <div
                  className={`mb-4 flex h-9 w-9 items-center justify-center border border-blue-200 ${cap.accent}`}
                >
                  <cap.icon className="w-5 h-5" />
                </div>
                <h3 className="text-base font-semibold text-slate-900 mb-2">{cap.title}</h3>
                <p className="text-sm text-slate-600 leading-relaxed">{cap.description}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ===================== SAFETY CHECK DEMO ===================== */}
      <span id="safety-check" className="block scroll-mt-20" aria-hidden="true" />
      <section id="pre-trade" className="border-y border-slate-900/10 bg-white/45 py-14 sm:py-20">
        <div className="editorial-frame mx-auto max-w-[1240px] px-5 sm:px-8">
          <div className="mb-10 border-b border-slate-900/15 pb-5">
            <p className="editorial-index mb-4">02 — Gate the action</p>
            <div className="mb-4 inline-flex items-center gap-2 border-l-2 border-emerald-500 bg-emerald-50 px-3 py-1 text-xs font-medium text-emerald-700">
              <ShieldCheck className="w-3.5 h-3.5" />
              Flagship · Direction 1
            </div>
            <h2 className="text-3xl font-bold text-slate-900 mb-4">
              Pre-Trade Oracle Safety Check
            </h2>
            <p className="max-w-3xl text-lg text-slate-600">
              Try it live. Tell Insight what you&apos;re about to trade, and it aggregates
              cross-oracle consensus, deviation, freshness and depeg signals into one verdict an
              agent can act on.
            </p>
          </div>

          <div className="agent-demo-instrument border-y border-slate-900/15 bg-white/50 p-6 md:p-8">
            <PreTradeSafetyDemo apiKey={defaultApiKey} />
          </div>

          <p className="text-center text-xs text-slate-500 mt-4">
            Same logic powers the{' '}
            <code className="px-1.5 py-0.5 bg-slate-100 rounded font-mono text-slate-700">
              pre_trade_safety_check
            </code>{' '}
            MCP tool and the{' '}
            <code className="px-1.5 py-0.5 bg-slate-100 rounded font-mono text-slate-700">
              GET /api/v1/safety/pre-trade
            </code>{' '}
            REST endpoint.
          </p>
        </div>
      </section>

      {/* ===================== MCP CONFIG GENERATOR ===================== */}
      <section id="config" className="border-b border-slate-900/10 py-14 sm:py-20">
        <div className="editorial-frame mx-auto max-w-[1240px] px-5 sm:px-8">
          <div className="mb-10 grid gap-4 border-b border-slate-900/15 pb-5 lg:grid-cols-[0.8fr_1.7fr]">
            <p className="editorial-index">06 — Generate the connection</p>
            <div>
              <h2 className="text-3xl font-bold text-slate-900 mb-4">Generate your MCP config</h2>
              <p className="max-w-2xl text-lg text-slate-600">
                Pick your client, paste your API Key, and copy. Every request goes through the same
                authentication, rate limiting, and quota enforcement as the REST API.
              </p>
            </div>
          </div>

          <McpConfigGenerator defaultApiKey={defaultApiKey} onApiKeyChange={setConfiguredApiKey} />
        </div>
      </section>

      {/* ===================== REST CODE SNIPPET GENERATOR ===================== */}
      <section id="code" className="border-b border-slate-900/10 bg-white/45 py-14 sm:py-20">
        <div className="editorial-frame mx-auto max-w-[1240px] px-5 sm:px-8">
          <div className="mb-10 grid gap-4 border-b border-slate-900/15 pb-5 lg:grid-cols-[0.8fr_1.7fr]">
            <div>
              <p className="editorial-index mb-3">07 — Keep the gate in code</p>
              <div className="inline-flex items-center gap-2 border-l-2 border-blue-600 bg-blue-50 px-3 py-1 text-xs font-medium text-blue-700">
                <Code2 className="w-3.5 h-3.5" />
                REST integration
              </div>
            </div>
            <div>
              <h2 className="text-3xl font-bold text-slate-900 mb-4">Generate integration code</h2>
              <p className="max-w-2xl text-lg text-slate-600">
                Building a bot or script without MCP? Pick your language, fill in the trade intent,
                and copy a runnable snippet. Each one already embeds the oracle risk gate — the
                trade aborts when the verdict is DANGER or BLOCK.
              </p>
            </div>
          </div>

          <div className="agent-demo-instrument border-y border-slate-900/15 bg-white/50 p-6 md:p-8">
            <CodeSnippetGenerator defaultApiKey={defaultApiKey} />
          </div>
        </div>
      </section>

      {/* ===================== API KEY MANAGEMENT ===================== */}
      {user && session?.access_token ? (
        <section id="keys" className="py-16 sm:py-20 bg-white">
          <div className="editorial-frame mx-auto max-w-[1240px] px-5 sm:px-8">
            <div className="mb-10 grid gap-4 border-b border-slate-900/15 pb-5 lg:grid-cols-[0.8fr_1.7fr]">
              <p className="editorial-index">08 — Control access</p>
              <div>
                <h2 className="text-3xl font-bold text-slate-900 mb-4">Manage API Keys</h2>
                <p className="max-w-2xl text-lg text-slate-600">
                  Create a new key for your agent, or review quotas and usage for existing keys.
                </p>
              </div>
            </div>
            <div className="developer-access-vault border-y border-slate-900/15 bg-white/50 p-6 md:p-8">
              <ApiKeyManager accessToken={session.access_token} />
            </div>
          </div>
        </section>
      ) : (
        <section id="keys" className="py-16 sm:py-20 bg-white">
          <div className="editorial-frame mx-auto max-w-[1240px] px-5 sm:px-8">
            <div className="developer-access-vault grid gap-6 border-y border-slate-900/15 bg-white/50 p-8 md:grid-cols-[0.8fr_1.7fr]">
              <div>
                <p className="editorial-index mb-4">08 — Control access</p>
                <div className="flex h-12 w-12 items-center justify-center bg-blue-50 text-blue-700">
                  <Key className="w-6 h-6" />
                </div>
              </div>
              <div>
                <h3 className="text-lg font-semibold text-slate-900 mb-2">
                  Sign in to manage API Keys
                </h3>
                <p className="text-sm text-slate-600 mb-6">
                  Sign in to create an API Key and have it auto-filled in the config generator and
                  safety check demo.
                </p>
                <Button
                  onClick={() => {
                    announceNavigationStart();
                    router.push('/login?redirect=/ai');
                  }}
                >
                  Sign in / Sign up
                </Button>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* ===================== MCP PLAYGROUND ===================== */}
      <section id="playground" className="border-y border-slate-900/10 py-14 sm:py-20">
        <div className="editorial-frame mx-auto max-w-[1240px] px-5 sm:px-8">
          <div className="mb-10 grid gap-4 border-b border-slate-900/15 pb-5 lg:grid-cols-[0.8fr_1.7fr]">
            <p className="editorial-index">09 — Test the tools</p>
            <div>
              <h2 className="text-3xl font-bold text-slate-900 mb-4">MCP Tool Playground</h2>
              <p className="max-w-2xl text-lg text-slate-600">
                Test any of the three product tools — for example{' '}
                <code className="px-1.5 py-0.5 bg-white border border-slate-200 rounded font-mono text-sm text-slate-700">
                  trade_guard
                </code>{' '}
                with op check_safety, or{' '}
                <code className="px-1.5 py-0.5 bg-white border border-slate-200 rounded font-mono text-sm text-slate-700">
                  position_lifecycle
                </code>{' '}
                — without leaving the browser.
              </p>
            </div>
          </div>

          <div className="agent-demo-instrument border-y border-slate-900/15 bg-white/50 p-6 md:p-8">
            <McpPlayground apiKey={configuredApiKey.trim() || defaultApiKey} />
          </div>
        </div>
      </section>

      <PricingCtaSection
        title="AI Agent Pricing"
        subtitle={`MCP and safety-check calls share the same credit meter and billing as the REST API. New users get 400 free trial credits after email verification — ${PLANS.developer.name} from ${PLANS.developer.priceMonthly} USDC/mo (${PLANS.developer.monthlyQuota.toLocaleString()} credits) or pay-as-you-go top-up packs.`}
        buttonText="View Pricing"
      />
    </div>
  );
}
