import { INSIGHT_TELEGRAM_BOT_URL } from '@/lib/telegram/botLink';

import type { MarketingAction, MarketingCardItem, MarketingStepItem } from './MarketingPrimitives';

export interface MarketingCalloutContent {
  eyebrow: string;
  title: string;
  description: string;
  action?: MarketingAction;
}

export interface MarketingSectionContent {
  index: string;
  eyebrow: string;
  title: string;
  id?: string;
  description?: string;
  cards?: readonly MarketingCardItem[];
  cardColumns?: 2 | 3 | 4;
  flow?: {
    label: string;
    steps: readonly MarketingStepItem[];
  };
  callout?: MarketingCalloutContent;
}

export interface MarketingPageContent {
  index: string;
  eyebrow: string;
  title: string;
  description: string;
  actions: readonly MarketingAction[];
  sections: readonly MarketingSectionContent[];
  closing: {
    eyebrow: string;
    title: string;
    description: string;
    actions: readonly MarketingAction[];
  };
}

export const PLATFORM_PAGE: MarketingPageContent = {
  index: '01',
  eyebrow: 'Platform',
  title: 'Oracle evidence, risk assessment, and decision integrity in one system.',
  description:
    'Insight helps DeFi teams inspect the sources behind a price, assess how those inputs affect a proposed action, and preserve reviewable evidence when signing is available.',
  actions: [
    { href: '/platform/oracle-evidence', label: 'View Oracle Evidence overview' },
    { href: '/platform/decision-integrity', label: 'Understand the assessment' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Core capabilities',
      title: 'Start with the evidence. Follow it to the decision.',
      description:
        'Each capability answers a different question while sharing the same evidence and assessment foundation.',
      cardColumns: 3,
      cards: [
        {
          eyebrow: '01 / Observe',
          title: 'Oracle Evidence',
          description:
            'Inspect observed prices, source coverage, freshness, agreement, and provider context.',
          href: '/platform/oracle-evidence',
          label: 'View overview',
        },
        {
          eyebrow: '02 / Assess',
          title: 'Decision Integrity',
          description:
            'Evaluate the oracle inputs and reviewed scenario checks behind an onchain action.',
          href: '/platform/decision-integrity',
          label: 'Explore assessments',
        },
        {
          eyebrow: '03 / Investigate',
          title: 'Risk Intelligence',
          description:
            'Choose a focused analysis for source comparison, position stress, peg risk, or provider context.',
          href: '/platform/risk-intelligence',
          label: 'Explore risk analysis',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'Shared method',
      title: 'A path from observation to a reviewable record.',
      flow: {
        label: 'Insight assessment path',
        steps: [
          { title: 'Collect', description: 'Gather relevant oracle or market evidence.' },
          {
            title: 'Assess',
            description: 'Check freshness, provenance, consistency, and scenario risks.',
          },
          {
            title: 'Explain',
            description: 'Return a status, reasons, scope, and evidence context.',
          },
          {
            title: 'Verify',
            description: 'Independently inspect supported signed fields when available.',
          },
        ],
      },
      callout: {
        eyebrow: 'Responsibility boundary',
        title: 'Insight assesses. Your application decides what to do.',
        description:
          'An assessment is not principal authorization or transaction execution. A PASS does not guarantee price correctness, economic safety, or profitability.',
      },
    },
  ],
  closing: {
    eyebrow: 'Start with the evidence',
    title: 'See what sits beneath the price.',
    description:
      'Explore the source record, then follow the evidence into the risk or decision workflow that fits your use case.',
    actions: [
      { href: '/platform/oracle-evidence', label: 'View Oracle Evidence overview' },
      { href: '/solutions', label: 'Browse use cases' },
    ],
  },
};

export const ORACLE_EVIDENCE_PAGE: MarketingPageContent = {
  index: '02',
  eyebrow: 'Platform / Oracle Evidence',
  title: 'Go beneath the price to inspect the sources that produced it.',
  description:
    'A price is easier to evaluate when its source coverage, freshness, agreement, and observation context are visible together.',
  actions: [
    { href: '/price-insight?stage=observe', label: 'Open Evidence Explorer' },
    { href: '/platform/risk-intelligence', label: 'See risk intelligence' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'What becomes inspectable',
      title: 'Understand the evidence behind the number.',
      cardColumns: 3,
      cards: [
        {
          title: 'Source coverage',
          description:
            'See which reviewed sources contributed observations and where coverage is missing.',
        },
        {
          title: 'Agreement and divergence',
          description:
            'Compare observations across sources and inspect the spread instead of seeing only a single result.',
        },
        {
          title: 'Freshness and context',
          description:
            'Check observation times and provider context before relying on a reported price.',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'How to use it',
      title: 'Move from a market question to source-level evidence.',
      flow: {
        label: 'Evidence review',
        steps: [
          { title: 'Choose an asset', description: 'Open a supported symbol and chain.' },
          { title: 'Inspect sources', description: 'Review provider observations and coverage.' },
          { title: 'Compare context', description: 'Examine spread, freshness, and divergence.' },
          {
            title: 'Carry evidence forward',
            description: 'Use the evidence in a risk or decision assessment.',
          },
        ],
      },
      callout: {
        eyebrow: 'Scope',
        title: 'Coverage is specific to reviewed feeds and profiles.',
        description:
          'Provider counts and feed support depend on the selected asset and network. An observation record does not by itself establish that every source is independent or correct.',
      },
    },
  ],
  closing: {
    eyebrow: 'Oracle Evidence',
    title: 'Inspect the sources before you rely on the result.',
    description:
      'Open the live evidence experience to review supported assets, providers, and observation context.',
    actions: [
      { href: '/price-insight?stage=observe', label: 'Open Evidence Explorer' },
      { href: '/developers', label: 'Build with Insight' },
    ],
  },
};

export const DECISION_INTEGRITY_PAGE: MarketingPageContent = {
  index: '03',
  eyebrow: 'Platform / Decision Integrity',
  title: 'Check the inputs behind an onchain decision before your application acts.',
  description:
    'Insight connects a proposed action with relevant oracle evidence and reviewed scenario checks, then returns an explainable assessment for the person, application, or agent that owns the decision.',
  actions: [
    { href: '/decision-integrity#pre-trade', label: 'Run a pre-trade assessment' },
    { href: '/trust', label: 'Read the trust and scope model' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Assessment view',
      title: 'Keep the evidence, checks, and caller policy distinct.',
      cardColumns: 4,
      cards: [
        {
          title: 'Action and scope',
          description: 'Show what action and reviewed profile the assessment covers.',
        },
        {
          title: 'Evidence basis',
          description: 'Inspect relevant sources, freshness, agreement, and coverage gaps.',
        },
        {
          title: 'Scenario checks',
          description: 'Apply reviewed, domain-specific checks for supported workflows.',
        },
        {
          title: 'Caller policy',
          description:
            'Keep caller-selected limits separate from observed evidence and Insight checks.',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'Workflow',
      title: 'Return an assessment your system can inspect.',
      flow: {
        label: 'Before an action',
        steps: [
          { title: 'Propose', description: 'Provide an action intent and reviewed context.' },
          { title: 'Assess', description: 'Evaluate relevant evidence and scenario checks.' },
          { title: 'Review', description: 'Read the status, reasons, scope, and coverage.' },
          { title: 'Preserve', description: 'Use optional signed evidence when available.' },
        ],
      },
      callout: {
        eyebrow: 'What the result means',
        title: 'An assessment informs a decision; it does not make it.',
        description:
          'Insight does not authorize or submit the action. Signing depends on attestation availability, and a signature does not independently prove every underlying observation or risk-model rule.',
      },
    },
  ],
  closing: {
    eyebrow: 'Decision Integrity',
    title: 'Make the inputs behind an action easier to review.',
    description:
      'Try a supported assessment or connect the workflow to your own application and policy.',
    actions: [
      { href: '/decision-integrity#pre-trade', label: 'Run an assessment' },
      { href: '/developers', label: 'Choose an integration path' },
    ],
  },
};

export const RISK_INTELLIGENCE_PAGE: MarketingPageContent = {
  index: '04',
  eyebrow: 'Platform / Risk Intelligence',
  title: 'Choose the analysis that fits the risk question in front of you.',
  description:
    'Use focused tools to investigate oracle divergence, provider context, peg risk, or a supported position. Each tool states the evidence and scope it can assess.',
  actions: [
    { href: '/risk-intelligence', label: 'Open Risk Intelligence' },
    { href: '/solutions', label: 'Browse use cases' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Analysis paths',
      title: 'Start with a question, then choose a focused tool.',
      cardColumns: 3,
      cards: [
        {
          title: 'Compare source evidence',
          description: 'Inspect price differences, provider coverage, freshness, and context.',
          href: '/price-insight?stage=compare',
          label: 'Compare evidence',
        },
        {
          title: 'Stress-test a position',
          description:
            'Calculate position sensitivity and liquidation thresholds for supported lending profiles.',
          href: '/safety-check',
          label: 'Open position stress test',
        },
        {
          title: 'Investigate peg and provider risk',
          description: 'Review supported stablecoin, wrapped-asset, and provider context.',
          href: '/peg-risk',
          label: 'Explore peg risk',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'Use the result responsibly',
      title: 'Every risk view needs a visible scope.',
      callout: {
        eyebrow: 'Assessment boundary',
        title: 'Context helps review; it does not silently become a verdict.',
        description:
          'Product surfaces identify which signals contribute to a result, which are informational, and what the selected profile does not cover.',
      },
    },
  ],
  closing: {
    eyebrow: 'Risk Intelligence',
    title: 'Find the tool for your risk question.',
    description:
      'Open the focused analysis that matches your asset, position, or source-review workflow.',
    actions: [
      { href: '/risk-intelligence', label: 'Explore risk tools' },
      { href: '/platform/oracle-evidence', label: 'Start with oracle evidence' },
    ],
  },
};

export const SOLUTIONS_PAGE: MarketingPageContent = {
  index: '05',
  eyebrow: 'Solutions',
  title: 'Risk context for the decisions DeFi teams make.',
  description:
    'Insight brings oracle evidence and scenario-specific checks into lending, perpetual, swap, and prediction-market workflows. Each assessment explains the inputs it considered and the scope it covers.',
  actions: [
    { href: INSIGHT_TELEGRAM_BOT_URL, label: 'Open the Insight Telegram Bot' },
    { href: '/developers', label: 'Explore developer integrations' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Decision scenarios',
      title: 'Start with the action or market you need to assess.',
      cardColumns: 2,
      cards: [
        {
          title: 'Lending',
          description:
            'Review collateral and debt price inputs, supported protocol parameters, and a projected position after a proposed action.',
          href: '/solutions/lending',
          label: 'Explore lending',
        },
        {
          title: 'Perpetuals',
          description:
            'Assess supported underlying and margin inputs, caller-declared leverage, and venue-specific order details.',
          href: '/solutions/perpetuals',
          label: 'Explore perpetuals',
        },
        {
          title: 'DEX swaps',
          description:
            'Review source and destination price evidence, venue quote quality, caller thresholds, and supported route details.',
          href: '/solutions/dex-swaps',
          label: 'Explore DEX swaps',
        },
        {
          title: 'Prediction markets',
          description:
            'Inspect venue-specific market rules, lifecycle, and quote context within a limited beta scope.',
          href: '/solutions/prediction-markets',
          label: 'Explore prediction markets',
          badge: 'Limited Beta',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'How Insight fits',
      title: 'Make the evidence and assessment easier to review.',
      flow: {
        label: 'A scoped assessment',
        steps: [
          {
            title: 'Choose',
            description: 'Select a supported asset, venue, protocol, or workflow.',
          },
          {
            title: 'Assess',
            description: 'Evaluate relevant evidence and scenario-specific checks.',
          },
          { title: 'Review', description: 'Read the result, reasons, evidence, and scope.' },
          {
            title: 'Decide',
            description: 'Your person, agent, or application owns the next step.',
          },
        ],
      },
      callout: {
        eyebrow: 'Support boundary',
        title: 'Coverage follows the supported profile.',
        description:
          'Available assets, venues, chains, routes, and protocol profiles vary. Insight provides an assessment, not transaction authorization or execution; a PASS does not guarantee price correctness, economic safety, or profit.',
      },
    },
  ],
  closing: {
    eyebrow: 'Use Insight in your workflow',
    title: 'Start with a market check or build an integration.',
    description: 'Use the Telegram Bot for a guided check, or connect Insight to your own system.',
    actions: [
      { href: INSIGHT_TELEGRAM_BOT_URL, label: 'Open the Telegram Bot' },
      { href: '/developers', label: 'View developer options' },
    ],
  },
};

export const SCENARIO_PAGES: Record<string, MarketingPageContent> = {
  lending: {
    index: '05.1',
    eyebrow: 'Solutions / Lending',
    title: 'See how market inputs shape a lending position.',
    description:
      'Insight reviews oracle-dependent collateral and debt inputs alongside supported protocol parameters, then assesses a projected position for a proposed action.',
    actions: [
      { href: INSIGHT_TELEGRAM_BOT_URL, label: 'Check with the Telegram Bot' },
      { href: '/api', label: 'Build with the REST API' },
    ],
    sections: [
      {
        index: '01',
        eyebrow: 'What Insight reviews',
        title: 'Connect price evidence to the proposed position.',
        cardColumns: 3,
        cards: [
          {
            title: 'Collateral and debt prices',
            description: 'Inspect the supported oracle inputs used for collateral and debt assets.',
          },
          {
            title: 'Protocol parameters',
            description: 'Review the available risk parameters for the selected protocol profile.',
          },
          {
            title: 'Projected position',
            description: 'Assess how the proposed change affects the supported position inputs.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'How teams use it',
        title: 'Review a proposed lending action before your system proceeds.',
        flow: {
          label: 'Lending review',
          steps: [
            {
              title: 'Choose a profile',
              description: 'Select a supported protocol, market, and assets.',
            },
            {
              title: 'Describe the change',
              description: 'Provide the action and any caller-declared values.',
            },
            {
              title: 'Assess the position',
              description: 'Evaluate relevant price evidence and protocol context.',
            },
            {
              title: 'Review the result',
              description: 'Inspect the status, reasons, evidence, and scope.',
            },
          ],
        },
      },
      {
        index: '03',
        eyebrow: 'Scope and responsibility',
        title: 'Keep projected inputs distinct from observed account context.',
        callout: {
          eyebrow: 'Coverage',
          title: 'A supported position check is not a complete account-risk analysis.',
          description:
            'Caller-declared what-if values are distinguished from observed address context. Support depends on the selected protocol profile, and an address read does not claim to capture every position or risk factor.',
        },
      },
    ],
    closing: {
      eyebrow: 'Lending',
      title: 'Bring lending context into a reviewable workflow.',
      description: 'Explore supported checks through the Bot or connect them to your application.',
      actions: [
        { href: INSIGHT_TELEGRAM_BOT_URL, label: 'Open the Telegram Bot' },
        { href: '/developers', label: 'Explore developer integrations' },
      ],
    },
  },
  perpetuals: {
    index: '05.2',
    eyebrow: 'Solutions / Perpetuals',
    title: 'Review the market and margin context behind a perpetual order.',
    description:
      'Insight connects supported underlying and margin inputs with caller-declared leverage and venue-specific order details before your application decides what to do.',
    actions: [
      { href: INSIGHT_TELEGRAM_BOT_URL, label: 'Check with the Telegram Bot' },
      { href: '/sdk', label: 'Explore Guard SDK' },
    ],
    sections: [
      {
        index: '01',
        eyebrow: 'What Insight reviews',
        title: 'Keep market evidence, leverage, and order context together.',
        cardColumns: 3,
        cards: [
          {
            title: 'Underlying and margin inputs',
            description: 'Assess supported price inputs relevant to the selected market profile.',
          },
          {
            title: 'Caller-declared leverage',
            description:
              'Keep leverage values supplied by the application visible in the assessment.',
          },
          {
            title: 'Venue-specific order details',
            description: 'Check supported order context without submitting an order.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'How teams use it',
        title: 'Add a scoped check before your own order policy runs.',
        flow: {
          label: 'Perpetual order review',
          steps: [
            { title: 'Select a venue', description: 'Choose an asset and supported profile.' },
            {
              title: 'Provide order context',
              description: 'Pass the declared leverage and supported order details.',
            },
            {
              title: 'Review the assessment',
              description: 'Inspect price inputs, checks, reasons, and scope.',
            },
            { title: 'Apply your policy', description: 'Your system decides whether to continue.' },
          ],
        },
      },
      {
        index: '03',
        eyebrow: 'Scope and responsibility',
        title: 'Keep the venue’s execution model under its own authority.',
        callout: {
          eyebrow: 'Support boundary',
          title: 'Insight does not model every venue’s mark-price or liquidation engine.',
          description:
            'Venue, asset, and order support is profile-specific. Caller limits remain caller-owned; Insight does not sign or submit the order, and an assessment does not guarantee a safe or profitable outcome.',
        },
      },
    ],
    closing: {
      eyebrow: 'Perpetuals',
      title: 'Add a supported market check to your order workflow.',
      description:
        'Choose the Bot for a guided check or a developer interface for your own policy.',
      actions: [
        { href: INSIGHT_TELEGRAM_BOT_URL, label: 'Open the Telegram Bot' },
        { href: '/developers', label: 'Explore developer integrations' },
      ],
    },
  },
  'dex-swaps': {
    index: '05.3',
    eyebrow: 'Solutions / DEX swaps',
    title: 'Understand the prices and quote behind a proposed swap.',
    description:
      'For supported swap profiles, Insight reviews source and destination prices, venue quote quality, caller-set thresholds, and route details before your application decides what to do.',
    actions: [
      { href: INSIGHT_TELEGRAM_BOT_URL, label: 'Check with the Telegram Bot' },
      { href: '/api', label: 'Build with the REST API' },
    ],
    sections: [
      {
        index: '01',
        eyebrow: 'What Insight reviews',
        title: 'Bring both sides of the swap and the quote into view.',
        cardColumns: 3,
        cards: [
          {
            title: 'Source and destination prices',
            description: 'Review the supported price evidence for both assets in the proposal.',
          },
          {
            title: 'Venue quote quality',
            description: 'Inspect available quote context for a supported venue or route.',
          },
          {
            title: 'Caller thresholds and call details',
            description:
              'Compare the proposal with caller-owned limits and supported call details.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'How teams use it',
        title: 'Check a swap proposal before your application moves it forward.',
        flow: {
          label: 'Swap review',
          steps: [
            {
              title: 'Provide a proposal',
              description: 'Choose a supported route or quote context.',
            },
            {
              title: 'Inspect the evidence',
              description: 'Review both asset prices and available venue context.',
            },
            {
              title: 'Check your limits',
              description: 'Compare caller thresholds and supported call details.',
            },
            {
              title: 'Review the result',
              description: 'Use the assessment in your own execution policy.',
            },
          ],
        },
      },
      {
        index: '03',
        eyebrow: 'Scope and responsibility',
        title: 'Assessment stays separate from routing and execution.',
        callout: {
          eyebrow: 'Support boundary',
          title: 'Insight does not route, sign, or broadcast the swap.',
          description:
            'Route, asset, and call support varies by reviewed profile. Insight returns an assessment or unsigned preparation data where supported; it does not submit the swap or guarantee execution quality.',
        },
      },
    ],
    closing: {
      eyebrow: 'DEX swaps',
      title: 'Make the context behind a swap easier to review.',
      description:
        'Use a guided Bot check or connect supported swap assessments to your application.',
      actions: [
        { href: INSIGHT_TELEGRAM_BOT_URL, label: 'Open the Telegram Bot' },
        { href: '/developers', label: 'Explore developer integrations' },
      ],
    },
  },
  'prediction-markets': {
    index: '05.4',
    eyebrow: 'Solutions / Prediction markets · Limited Beta',
    title: 'Inspect market rules and quotes in a limited beta.',
    description:
      'Insight provides a limited, venue-specific review of supported prediction-market rules, lifecycle, and quote context.',
    actions: [
      { href: INSIGHT_TELEGRAM_BOT_URL, label: 'Open the Telegram Bot' },
      { href: '/trust', label: 'Read the assessment boundaries' },
    ],
    sections: [
      {
        index: '01',
        eyebrow: 'Limited beta scope',
        title: 'Review the market context available to a supported venue profile.',
        cardColumns: 3,
        cards: [
          {
            title: 'Market rules and lifecycle',
            description: 'Inspect venue-declared rules and available market lifecycle information.',
          },
          {
            title: 'Quotes and timing',
            description: 'Review available quote context and relevant market timing.',
          },
          {
            title: 'Source context',
            description: 'See the market sources and context exposed by the reviewed profile.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'How to read the result',
        title: 'Use market structure as context, not as a forecast.',
        flow: {
          label: 'Limited beta review',
          steps: [
            {
              title: 'Select a market',
              description: 'Use a venue and market supported by the beta profile.',
            },
            {
              title: 'Review the rules',
              description: 'Inspect the available resolution and lifecycle context.',
            },
            {
              title: 'Check quotes and timing',
              description: 'Read the available price and timing information.',
            },
            {
              title: 'Make your judgment',
              description: 'Interpret the evidence within its stated limits.',
            },
          ],
        },
      },
      {
        index: '03',
        eyebrow: 'What it does not claim',
        title: 'The assessment does not establish what will happen.',
        callout: {
          eyebrow: 'Assessment boundary',
          title: 'Insight does not predict event probability or determine the event outcome.',
          description:
            'This limited beta is venue-specific. It does not claim oracle consensus or independent settlement verification; it uses venue-declared rules and the market-structure evidence available to the supported profile.',
        },
      },
    ],
    closing: {
      eyebrow: 'Prediction markets / Limited Beta',
      title: 'Get a clear view of the available beta scope.',
      description: 'Ask about the supported venue profile before using a market assessment.',
      actions: [
        { href: INSIGHT_TELEGRAM_BOT_URL, label: 'Open the Telegram Bot' },
        { href: '/trust', label: 'Read the trust model' },
      ],
    },
  },
};

export const DEVELOPERS_PAGE: MarketingPageContent = {
  index: '06',
  eyebrow: 'Developers',
  title: 'Connect Insight to the way your team builds.',
  description:
    'Use the REST API, MCP, Guard SDK, or Agent Skills to work with oracle evidence and supported assessments. Keep policy, authorization, and execution in the system you control.',
  actions: [
    { href: '/docs', label: 'Read the documentation' },
    { href: '/docs/api', label: 'Open API reference' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Integration paths',
      title: 'Choose an integration surface.',
      cardColumns: 4,
      cards: [
        {
          title: 'REST API',
          description: 'Request source prices, risk context, assessments, and supported evidence.',
          href: '/api',
          label: 'Explore REST API',
        },
        {
          title: 'AI / MCP',
          description: 'Expose documented Insight tools to MCP-compatible assistants and agents.',
          href: '/ai',
          label: 'Explore AI / MCP',
        },
        {
          title: 'Guard SDK',
          description:
            'Add reviewed pre-trade gates and receipt verification to TypeScript workflows.',
          href: '/sdk',
          label: 'Explore Guard SDK',
        },
        {
          title: 'Agent Skills',
          description:
            'Give compatible agents task-specific guidance for supported lending, perps, swap, and safety checks.',
          href: '/developers#agent-skills',
          label: 'Explore Agent Skills',
        },
      ],
    },
    {
      index: '02',
      id: 'agent-skills',
      eyebrow: 'Agent Skills',
      title: 'Give agents a clearer path through supported checks.',
      description:
        'Downloadable skill packages include workflow guidance and an MCP connection configuration. They help an agent use Insight; they do not grant decision or transaction authority.',
      cardColumns: 2,
      cards: [
        {
          title: 'Pre-trade safety',
          description:
            'A general guide for supported checks, with a no-cost connection discovery example.',
          href: '/downloads/insight-pre-trade-safety-skill-v0.2.0.zip',
          label: 'Download skill package',
          download: true,
        },
        {
          title: 'Lending guard',
          description: 'A lending-focused guide for supported protocol and position workflows.',
          href: '/downloads/insight-lending-guard-skill-v0.1.0.zip',
          label: 'Download skill package',
          download: true,
        },
        {
          title: 'Perpetual guard',
          description:
            'Profile-specific packages cover supported Base, Hyperliquid, and Solana workflows.',
          href: '/downloads/insight-hyperliquid-perp-guard-skill-v0.1.0.zip',
          label: 'Download example package',
          download: true,
        },
        {
          title: 'Swap guard',
          description:
            'Profile-specific packages cover supported Base, BNB Chain, and Solana swap workflows.',
          href: '/downloads/insight-agent-swap-guard-skill-v0.1.0.zip',
          label: 'Download example package',
          download: true,
        },
      ],
      callout: {
        eyebrow: 'Package library',
        title: 'Explore all scenario-specific skill packages.',
        description:
          'Additional packages are available for the listed chain, venue, and protocol profiles. Read each package before enabling it in an agent.',
        action: {
          href: 'https://github.com/imokokok/Insight/tree/main/skills',
          label: 'Browse skills on GitHub',
        },
      },
    },
    {
      index: '03',
      eyebrow: 'Build sequence',
      title: 'Connect the evidence to your own decision owner.',
      flow: {
        label: 'Integration path',
        steps: [
          {
            title: 'Choose a workflow',
            description: 'Select the evidence or scenario assessment you need.',
          },
          {
            title: 'Review the contract',
            description: 'Read inputs, outputs, cost, and coverage constraints.',
          },
          {
            title: 'Integrate',
            description: 'Use REST, MCP, or the Guard SDK in your application.',
          },
          {
            title: 'Verify',
            description: 'Independently inspect supported evidence and signatures.',
          },
        ],
      },
      callout: {
        eyebrow: 'Integration boundary',
        title: 'Your application keeps its policy and execution authority.',
        description:
          'Insight returns assessment information and supported unsigned preparation data. Your signer, authorization policy, and transaction submission remain under your control.',
      },
    },
  ],
  closing: {
    eyebrow: 'Build with Insight',
    title: 'Start with the interface that fits your workflow.',
    description: 'Pick the workflow and interface that fit your application or agent.',
    actions: [
      { href: '/docs', label: 'Open developer docs' },
      { href: '/pricing', label: 'View Insight pricing' },
    ],
  },
};

export const TRUST_PAGE: MarketingPageContent = {
  index: '07',
  eyebrow: 'Trust',
  title: 'Know what an Insight assessment proves—and what it leaves to you.',
  description:
    'Review how evidence is assessed, how supported signed records can be checked, and which parts of the decision remain outside Insight’s claim.',
  actions: [
    { href: '/verify', label: 'Verify supported evidence' },
    { href: '/reputation', label: 'Review provider context' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Trust model',
      title: 'Separate observations, assessment, and verification.',
      cardColumns: 3,
      cards: [
        {
          title: 'Evidence and freshness',
          description: 'Inspect source observations, timestamps, coverage, and any disclosed gaps.',
          href: '/platform/oracle-evidence',
          label: 'Review Oracle Evidence',
        },
        {
          title: 'Assessment scope',
          description: 'Read the status, reasons, profile, and rules included in the result.',
          href: '/platform/decision-integrity',
          label: 'Review Decision Integrity',
        },
        {
          title: 'Independent verification',
          description: 'Check supported signed fields using independently confirmed key trust.',
          href: '/verify',
          label: 'Open verifier',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'Claim boundaries',
      title: 'A valid signature has a defined scope.',
      flow: {
        label: 'How to read evidence',
        steps: [
          {
            title: 'Identify the artifact',
            description: 'Confirm its schema and supported result family.',
          },
          { title: 'Check the signer', description: 'Establish key trust independently.' },
          {
            title: 'Verify signed fields',
            description: 'Check integrity and issuer for those fields.',
          },
          {
            title: 'Review source claims',
            description: 'Assess underlying observations and coverage separately.',
          },
        ],
      },
      callout: {
        eyebrow: 'Important boundary',
        title: 'A signature does not prove price correctness or economic safety.',
        description:
          'Signing depends on availability. An assessment signature does not reproduce every risk rule or establish independent pre-execution timestamp evidence.',
      },
    },
  ],
  closing: {
    eyebrow: 'Trust and verification',
    title: 'Inspect the artifact and its scope directly.',
    description:
      'Use the verifier for supported evidence and read the applicable verification limits.',
    actions: [
      { href: '/verify', label: 'Open evidence verifier' },
      { href: '/docs', label: 'Read technical documentation' },
    ],
  },
};
