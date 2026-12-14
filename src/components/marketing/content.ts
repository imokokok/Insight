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

export const SOLUTIONS_PAGE: MarketingPageContent = {
  index: '01',
  eyebrow: 'Solutions',
  title: 'See the evidence behind four kinds of DeFi decisions.',
  description:
    'Insight connects oracle observations, protocol and market context, and proposed-action details to scoped assessments for lending, perpetuals, DEX swaps, and prediction markets. Results show which inputs were available and where each check stops.',
  actions: [
    { href: '/solutions', label: 'Explore the four scenarios' },
    { href: '/developers', label: 'Explore developer integrations' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Decision scenarios',
      title: 'Start with the decision you need to review.',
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
      title: 'Follow a consistent review path with scenario-specific checks.',
      flow: {
        label: 'Evidence to assessment',
        steps: [
          {
            title: 'Define context',
            description: 'Select a supported market, venue, protocol, and proposed action.',
          },
          {
            title: 'Inspect evidence',
            description: 'Review available sources, observations, and relevant market inputs.',
          },
          {
            title: 'Run scoped checks',
            description: 'Evaluate only the checks supported by the selected profile.',
          },
          {
            title: 'Review and decide',
            description:
              'Read status, reasons, evidence, and scope; your system owns the next step.',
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
    title: 'Bring reviewable evidence into your decision flow.',
    description:
      'Choose a supported scenario, then connect its evidence and assessment through REST, MCP, or the Guard SDK.',
    actions: [
      { href: '/developers', label: 'Explore developer integrations' },
      { href: '/docs/api', label: 'Read the API reference' },
    ],
  },
};

export const SCENARIO_PAGES: Record<string, MarketingPageContent> = {
  lending: {
    index: '01.1',
    eyebrow: 'Solutions / Lending',
    title: 'See how a lending action changes the position.',
    description:
      'Insight evaluates supported collateral and debt price evidence with the selected market’s available risk parameters, then checks a proposed position change. Results distinguish observed source data from values supplied by the calling application.',
    actions: [
      { href: '/developers', label: 'Integrate lending checks' },
      { href: '/docs/api', label: 'Read the API reference' },
    ],
    sections: [
      {
        index: '01',
        eyebrow: 'Inputs and evidence',
        title: 'Put prices, market rules, and the proposed change in one view.',
        cardColumns: 3,
        cards: [
          {
            title: 'Collateral and debt observations',
            description:
              'Review supported oracle inputs for each asset, including available source coverage and observation freshness.',
          },
          {
            title: 'Lending-market parameters',
            description:
              'Inspect the protocol values available for the selected reviewed profile. Support varies by chain, market, and direct-call profile.',
          },
          {
            title: 'Position after the action',
            description:
              'Assess the proposed change with caller-declared values such as post-action LTV, distinct from supported address context when available.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'Review path',
        title: 'Trace the relevant risk inputs before your policy acts.',
        flow: {
          label: 'Lending assessment',
          steps: [
            {
              title: 'Select a market',
              description:
                'Choose a supported protocol profile, market, and collateral or debt assets.',
            },
            {
              title: 'Describe the change',
              description:
                'Provide the proposed action and the position values your application wants assessed.',
            },
            {
              title: 'Check the inputs',
              description: 'Evaluate available price evidence and selected-market context.',
            },
            {
              title: 'Review the result',
              description: 'Read the status, reasons, evidence coverage, and support boundary.',
            },
          ],
        },
      },
      {
        index: '03',
        eyebrow: 'Assessment output',
        title: 'See what supports the result and what remains yours to decide.',
        cardColumns: 3,
        cards: [
          {
            title: 'Status and reasons',
            description: 'Review the returned assessment status and the checks that shaped it.',
          },
          {
            title: 'Evidence and freshness',
            description: 'Inspect available source observations and the coverage behind the check.',
          },
          {
            title: 'Caller-owned policy',
            description:
              'Use the result inside your own decision process; Insight does not control the position.',
          },
        ],
      },
      {
        index: '04',
        eyebrow: 'Scope and responsibility',
        title: 'Treat a position check as one input to account risk.',
        callout: {
          eyebrow: 'Support boundary',
          title: 'A supported check is not a complete lending-risk model.',
          description:
            'Support depends on the selected protocol profile. Caller-declared what-if values are not chain-observed facts, and an address read may not capture every position or risk factor. Insight does not authorize or execute a lending action.',
        },
      },
    ],
    closing: {
      eyebrow: 'Lending',
      title: 'Make lending decisions easier to review.',
      description:
        'Connect supported market evidence and position checks to the policy your application owns.',
      actions: [
        { href: '/developers', label: 'Explore developer integrations' },
        { href: '/trust', label: 'Read the assessment boundaries' },
      ],
    },
  },
  perpetuals: {
    index: '01.2',
    eyebrow: 'Solutions / Perpetuals',
    title: 'Review the market and margin context before a perpetual order.',
    description:
      'For reviewed venue and market profiles, Insight checks underlying and margin price inputs alongside caller-declared leverage and supported order details. It returns a scoped assessment for the order policy your application owns.',
    actions: [
      { href: '/developers', label: 'Integrate perpetual checks' },
      { href: '/sdk', label: 'Explore Guard SDK' },
    ],
    sections: [
      {
        index: '01',
        eyebrow: 'Inputs and evidence',
        title: 'Bring price sources, leverage, and order identity together.',
        cardColumns: 3,
        cards: [
          {
            title: 'Underlying and margin prices',
            description:
              'Review supported price inputs for the selected market and margin assets, with the available source and freshness context.',
          },
          {
            title: 'Declared leverage',
            description:
              'Keep the leverage supplied by your application visible as caller-provided context.',
          },
          {
            title: 'Supported order details',
            description:
              'Check the venue and order bindings admitted by the selected profile without submitting an order.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'Review path',
        title: 'Add a scoped check before your order policy runs.',
        flow: {
          label: 'Perpetual assessment',
          steps: [
            {
              title: 'Select a profile',
              description: 'Choose a supported venue, market, and asset profile.',
            },
            {
              title: 'Provide order context',
              description: 'Pass caller-declared leverage and supported order details.',
            },
            {
              title: 'Review the checks',
              description: 'Inspect the price inputs, status, reasons, and coverage.',
            },
            { title: 'Apply your policy', description: 'Your system decides whether to continue.' },
          ],
        },
      },
      {
        index: '03',
        eyebrow: 'Assessment output',
        title: 'Separate observed market evidence from order assumptions.',
        cardColumns: 3,
        cards: [
          {
            title: 'Status and reasons',
            description: 'See the result and the supported checks behind it.',
          },
          {
            title: 'Price and order context',
            description: 'Review the available inputs used for the selected venue profile.',
          },
          {
            title: 'Policy handoff',
            description:
              'Your application keeps control of limits, authorization, and order submission.',
          },
        ],
      },
      {
        index: '04',
        eyebrow: 'Scope and responsibility',
        title: 'Keep the venue’s execution model under its own authority.',
        callout: {
          eyebrow: 'Support boundary',
          title: 'Insight does not model every venue’s mark-price or liquidation engine.',
          description:
            'Venue, asset, and order support is profile-specific. Caller limits remain caller-owned. Insight does not sign or submit orders, and an assessment does not guarantee a safe or profitable outcome.',
        },
      },
    ],
    closing: {
      eyebrow: 'Perpetuals',
      title: 'Make the inputs behind an order easier to inspect.',
      description:
        'Connect supported market evidence to the application that owns your order policy.',
      actions: [
        { href: '/developers', label: 'Explore developer integrations' },
        { href: '/trust', label: 'Read the assessment boundaries' },
      ],
    },
  },
  'dex-swaps': {
    index: '01.3',
    eyebrow: 'Solutions / DEX swaps',
    title: 'See the prices and quote behind a proposed swap.',
    description:
      'For reviewed swap profiles, Insight compares source and destination price evidence with venue quote context, caller-set thresholds, and supported call details before your application decides what to do.',
    actions: [
      { href: '/developers', label: 'Integrate swap checks' },
      { href: '/api', label: 'Explore the REST API' },
    ],
    sections: [
      {
        index: '01',
        eyebrow: 'Inputs and evidence',
        title: 'Bring both token prices and the proposed route into view.',
        cardColumns: 3,
        cards: [
          {
            title: 'Source and destination prices',
            description:
              'Review supported price observations for both assets and the source context available for each.',
          },
          {
            title: 'Venue quote and route identity',
            description:
              'Inspect the quote and route details admitted by the selected venue profile.',
          },
          {
            title: 'Caller thresholds and call shape',
            description:
              'Compare the proposal with caller-owned execution thresholds and supported call details.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'Review path',
        title: 'Check a swap proposal before your application submits a call.',
        flow: {
          label: 'Swap assessment',
          steps: [
            {
              title: 'Select a profile',
              description: 'Choose a reviewed venue and supported token or route profile.',
            },
            {
              title: 'Provide the quote',
              description: 'Pass the quote and supported call details for the proposed swap.',
            },
            {
              title: 'Compare evidence and limits',
              description: 'Review both asset prices, venue context, and caller-set thresholds.',
            },
            {
              title: 'Review the result',
              description: 'Use the status, reasons, and evidence in your execution policy.',
            },
          ],
        },
      },
      {
        index: '03',
        eyebrow: 'Assessment output',
        title: 'Understand what the check compared.',
        cardColumns: 3,
        cards: [
          {
            title: 'Price context',
            description: 'See the available source and destination observations for the proposal.',
          },
          {
            title: 'Quote and threshold checks',
            description: 'Review supported quote details and the caller limits evaluated.',
          },
          {
            title: 'Result for your policy',
            description:
              'Use the assessment as an input; your application owns routing and execution.',
          },
        ],
      },
      {
        index: '04',
        eyebrow: 'Scope and responsibility',
        title: 'The assessment stops before routing and execution.',
        callout: {
          eyebrow: 'Support boundary',
          title: 'Insight does not route, sign, or broadcast the swap.',
          description:
            'Guarded swaps admit reviewed exact-call profiles, not arbitrary routes. Insight returns an assessment or unsigned preparation data where supported; your application signs and submits, and the assessment does not guarantee execution quality.',
        },
      },
    ],
    closing: {
      eyebrow: 'DEX swaps',
      title: 'Make the context behind a swap easier to review.',
      description:
        'Connect supported quote and price checks to the application that owns your execution policy.',
      actions: [
        { href: '/developers', label: 'Explore developer integrations' },
        { href: '/trust', label: 'Read the assessment boundaries' },
      ],
    },
  },
  'prediction-markets': {
    index: '01.4',
    eyebrow: 'Solutions / Prediction markets · Limited Beta',
    title: 'Check what market rules and quotes actually say.',
    description:
      'In limited beta, Insight reviews supported Polymarket, Kalshi, and Hyperliquid HIP-4 market structure, venue-published rules, and available quote context. Coverage varies by venue and market profile.',
    actions: [
      { href: '/developers', label: 'Explore developer integrations' },
      { href: '/trust', label: 'Read the assessment boundaries' },
    ],
    sections: [
      {
        index: '01',
        eyebrow: 'Inputs and evidence',
        title: 'Review the structure, rules, and quotes exposed by each venue.',
        cardColumns: 3,
        cards: [
          {
            title: 'Market identity and rules',
            description:
              'Inspect supported market identifiers, venue-published rules, and available lifecycle details.',
          },
          {
            title: 'Selected outcome and quote',
            description:
              'Review the selected outcome, available quote, and observation time for a supported market.',
          },
          {
            title: 'Coverage by venue',
            description:
              'See which market and source fields the profile provides; unavailable information is not inferred.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'Review path',
        title: 'Evaluate the market record without turning it into a forecast.',
        flow: {
          label: 'Market assessment · Limited Beta',
          steps: [
            {
              title: 'Choose a venue',
              description: 'Select a supported Polymarket, Kalshi, or HIP-4 market profile.',
            },
            {
              title: 'Bind the market',
              description: 'Check the market identifier, outcome, and venue-published rules.',
            },
            {
              title: 'Inspect quote context',
              description: 'Review the quote and observation time available to that profile.',
            },
            {
              title: 'Read the boundary',
              description: 'Use only the fields and scope stated in the assessment.',
            },
          ],
        },
      },
      {
        index: '03',
        eyebrow: 'Assessment output',
        title: 'Keep venue facts, quotes, and unknowns distinct.',
        cardColumns: 3,
        cards: [
          {
            title: 'Venue-published facts',
            description: 'Review the rules and lifecycle information supplied by the market venue.',
          },
          {
            title: 'Quote with timing',
            description:
              'See the available quote context and source time for the selected outcome.',
          },
          {
            title: 'Explicit scope',
            description:
              'Use the result only for the market profile and evidence fields it covers.',
          },
        ],
      },
      {
        index: '04',
        eyebrow: 'What it does not claim',
        title: 'Market structure does not establish what will happen.',
        callout: {
          eyebrow: 'Assessment boundary',
          title: 'Insight does not predict event probability or determine settlement.',
          description:
            'This limited beta is venue-specific. It does not assess event truth, establish oracle consensus, or independently determine final settlement. Kalshi support is read-only; use the venue’s own published record for its final outcome.',
        },
      },
    ],
    closing: {
      eyebrow: 'Prediction markets / Limited Beta',
      title: 'Make the beta scope clear before you integrate.',
      description:
        'Review the supported venue profile, required evidence, and boundaries before relying on a market assessment.',
      actions: [
        { href: '/developers', label: 'Explore developer integrations' },
        { href: '/trust', label: 'Read the trust model' },
      ],
    },
  },
};

export const DEVELOPERS_PAGE: MarketingPageContent = {
  index: '02',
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
  index: '03',
  eyebrow: 'Trust',
  title: 'Know what an Insight assessment proves—and what it leaves to you.',
  description:
    'Review how evidence is assessed, how supported signed records can be checked, and which parts of the decision remain outside Insight’s claim.',
  actions: [
    { href: '/verify', label: 'Verify supported evidence' },
    { href: '/docs#methodology', label: 'Read the methodology' },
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
        },
        {
          title: 'Assessment scope',
          description: 'Read the status, reasons, profile, and rules included in the result.',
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
