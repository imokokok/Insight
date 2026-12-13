import {
  Activity,
  Award,
  BadgeCheck,
  BarChart3,
  BookOpen,
  Bot,
  Code,
  FileText,
  Gauge,
  Key,
  Search,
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

export const workspaceNavigationConfig: NavStructure = [
  {
    href: '/price-insight?stage=observe',
    label: 'Evidence Explorer',
    icon: Search,
  },
  {
    id: 'workspace-assess',
    label: 'Assess',
    icon: ShieldCheck,
    href: '/decision-integrity',
    footerHref: '/platform/decision-integrity',
    footerLabel: 'About Decision Integrity',
    megaMenu: true,
    items: [
      {
        href: '/decision-integrity',
        label: 'Decision Integrity',
        icon: ShieldCheck,
        description: 'Assess supported action inputs before your application acts',
      },
      {
        href: '/safety-check',
        label: 'Position Stress Test',
        icon: Gauge,
        description: 'Stress-test a supported lending position',
      },
      {
        href: '/risk-intelligence',
        label: 'Risk Intelligence',
        icon: BarChart3,
        description: 'Open focused asset and source risk tools',
      },
      {
        href: '/peg-risk',
        label: 'Peg Risk',
        icon: Activity,
        description: 'Review supported peg and wrapped-asset context',
      },
    ],
  },
  {
    id: 'workspace-research',
    label: 'Research',
    icon: Search,
    href: '/reports',
    footerHref: '/trust',
    footerLabel: 'Read about methodology',
    megaMenu: true,
    items: [
      {
        href: '/reports',
        label: 'Reports',
        icon: FileText,
        description: 'Review dated risk and source observations',
      },
      {
        href: '/reputation',
        label: 'Oracle Directory',
        icon: Award,
        description: 'Explore provider context and historical performance data',
      },
      {
        href: '/polymarket',
        label: 'Prediction Markets',
        icon: Wallet,
        badge: 'Limited Beta',
        description: 'Review supported venue-specific market context',
      },
      {
        href: '/verify',
        label: 'Verify evidence',
        icon: BadgeCheck,
        description: 'Inspect supported signed evidence',
      },
    ],
  },
];
