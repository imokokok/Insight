import {
  Activity,
  BarChart3,
  BookOpen,
  Bot,
  Code,
  Gauge,
  Key,
  ShieldCheck,
  Wallet,
} from 'lucide-react';

import { type NavStructure } from './types';

export const navigationConfig: NavStructure = [
  {
    href: '/',
    label: 'Home',
  },
  {
    id: 'solutions',
    label: 'Solutions',
    icon: Activity,
    href: '/solutions',
    footerHref: '/solutions',
    footerLabel: 'Explore all solutions',
    megaMenu: true,
    items: [
      {
        href: '/solutions/lending',
        label: 'Lending',
        icon: Wallet,
        description: 'Review oracle-dependent collateral, debt, and position inputs',
      },
      {
        href: '/solutions/perpetuals',
        label: 'Perpetuals',
        icon: BarChart3,
        description: 'Assess supported price, margin, leverage, and order context',
      },
      {
        href: '/solutions/dex-swaps',
        label: 'DEX Swaps',
        icon: Activity,
        description: 'Review supported quote, route, price, and execution context',
      },
      {
        href: '/solutions/prediction-markets',
        label: 'Prediction Markets',
        icon: Gauge,
        badge: 'Limited Beta',
        description: 'Inspect supported venue-specific market and quote context',
      },
    ],
  },
  {
    id: 'coverage-evidence',
    href: '/coverage',
    label: 'Coverage & Evidence',
    icon: ShieldCheck,
    items: [
      {
        href: '/coverage',
        label: 'Coverage overview',
        icon: ShieldCheck,
        description: 'Search the public feed registry and review supported scope',
      },
      {
        href: '/coverage#feed-coverage',
        label: 'Feed coverage',
        icon: Activity,
        description: 'Check a registered asset and evidence-chain combination',
      },
      {
        href: '/coverage#scenario-coverage',
        label: 'Scenario support',
        icon: Gauge,
        description: 'Compare supported protocols, checks, and boundaries',
      },
      {
        href: '/evidence',
        label: 'Evidence walkthrough',
        icon: BookOpen,
        description: 'Inspect assessment inputs, checks, and receipt evidence',
      },
      {
        href: '/verify',
        label: 'Verify a receipt',
        icon: Key,
        description: 'Check a signed receipt in your browser',
      },
      {
        href: '/trust',
        label: 'Trust and methodology',
        icon: ShieldCheck,
        description: 'Read the verification and assessment boundaries',
      },
    ],
  },
  {
    id: 'developers',
    label: 'Developers',
    icon: Code,
    href: '/developers',
    footerHref: '/developers',
    footerLabel: 'Developer overview',
    megaMenu: true,
    items: [
      {
        href: '/api',
        label: 'REST API',
        icon: Key,
        description: 'Request prices, risk context, assessments, and supported evidence',
      },
      {
        href: '/ai',
        label: 'AI / MCP',
        icon: Bot,
        description: 'Connect MCP-compatible assistants and agents to Insight tools',
      },
      {
        href: '/sdk',
        label: 'Guard SDK',
        icon: Code,
        description: 'Add reviewed checks and supported receipt verification to TypeScript',
      },
      {
        href: '/developers#agent-skills',
        label: 'Agent Skills',
        icon: Bot,
        description: 'Add scenario-specific guidance to compatible AI agents',
      },
      {
        href: '/docs',
        label: 'Documentation',
        icon: BookOpen,
        description: 'Read quickstarts, API references, and integration guides',
      },
    ],
  },
  {
    href: '/pricing',
    label: 'Pricing',
    icon: Wallet,
  },
];
