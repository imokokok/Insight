/**
 * pre_trade_safety_check MCP tool.
 *
 * The decision-input integrity entry point for agents: before acting on a
 * price, assess whether that price can be trusted. Oracle feeds are the first
 * assessment domain — applications and agents SHOULD call this tool before a
 * swap/borrow/lend/liquidation to assess cross-oracle deviation, freshness,
 * and other risk signals. PASS/CAUTION/DANGER/BLOCK is a policy assessment,
 * not a guarantee of price correctness or economic safety.
 *
 * Agents MUST NOT execute trades when the verdict is DANGER or BLOCK.
 */

import {
  preTradeSafetyCheck,
  type PreTradeSafetyResult,
  type PreTradeSafetyInput,
} from '@/lib/safety/preTrade';

import { formatPercent, formatPrice, buildMlModelMetadataLines } from './formatters';
import { PreTradeSafetyInputSchema } from './schemas';

import type { McpToolDefinition } from './types';

const VERDICT_EMOJI: Record<PreTradeSafetyResult['verdict'], string> = {
  PASS: '🟢',
  CAUTION: '🟡',
  DANGER: '🟠',
  BLOCK: '🔴',
};

function formatProviderBreakdown(result: PreTradeSafetyResult): string[] {
  const entries = Object.entries(result.providerPrices);
  if (entries.length === 0) return ['(no provider data)'];

  return entries.map(([provider, d]) => {
    const dev = d.deviationPct === null ? 'n/a' : formatPercent(d.deviationPct);
    const age = d.dataAgeSeconds === null ? 'n/a' : `${d.dataAgeSeconds}s`;
    const stale = d.isStale ? ' ⚠️ stale' : '';
    const outlier = d.isOutlier ? ' [OUTLIER]' : '';
    const rep = d.reputationScore === null ? 'n/a' : `${d.reputationScore.toFixed(0)}`;
    const status = d.status !== 'success' ? ` (${d.status})` : '';
    return `- ${provider}: $${formatPrice(d.price, 2)} (dev ${dev}, age ${age}${stale}, rep ${rep})${outlier}${status}`;
  });
}

function formatContributingFactors(result: PreTradeSafetyResult): string[] {
  if (result.contributingFactors.length === 0) {
    return ['None — all risk signals within normal range.'];
  }
  return result.contributingFactors.map((f) => `- [${f.triggeredVerdict}] ${f.rule}: ${f.message}`);
}

export const preTradeSafetyCheckTool: McpToolDefinition<typeof PreTradeSafetyInputSchema> = {
  name: 'pre_trade_safety_check',
  description: [
    'Pre-trade decision-input integrity checkpoint for AI agents. Call this BEFORE executing any',
    'on-chain swap/borrow/lend/liquidation/repay to verify that the price the action relies on can',
    'be trusted. First assessment domain: oracle risk — aggregates cross-oracle consensus prices,',
    'per-provider deviation, data freshness, stablecoin peg status, and reputation into a single',
    'verdict. An optional decisionInput object adds a separate Chainlink/CEX/DEX input-sufficiency',
    'assessment against the caller-supplied venue quote and explicit limits, with an independently',
    'verifiable EIP-712 signature when signing is enabled; it never changes the verdict.',
    'Verdicts are PASS / CAUTION / DANGER / BLOCK. AI agents MUST NOT execute trades when the verdict',
    'is DANGER or BLOCK. Also returns a recommended maximum position size. A PASS is not principal',
    'authorization or a guarantee of price correctness or economic safety.',
  ].join(' '),
  parameters: PreTradeSafetyInputSchema,
  handler: async (args) => {
    const input: PreTradeSafetyInput = {
      asset: args.asset,
      chainId: args.chainId,
      action: args.action,
      tradeAmountUsd: args.tradeAmountUsd,
      targetProviders: args.targetProviders,
      protocolId: args.protocolId,
      tokenAddress: args.tokenAddress,
      ...(args.decisionInput ? { decisionInput: args.decisionInput } : {}),
    };

    const result = await preTradeSafetyCheck(input);

    const lines = [
      `**Pre-Trade Safety Check: ${input.asset} ${input.action} $${input.tradeAmountUsd.toLocaleString()} on chain ${input.chainId}**`,
      '',
      `**Verdict: ${VERDICT_EMOJI[result.verdict]} ${result.verdict}**`,
      '',
      `| Metric | Value |`,
      `|--------|-------|`,
      `| Consensus Price | $${formatPrice(result.consensusPrice, 2)} |`,
      `| Max Deviation | ${formatPercent(result.maxDeviationPct)} |`,
      `| Cross-Provider Agreement | ${(result.crossProviderAgreement * 100).toFixed(1)}% |`,
      `| Manipulation Risk Score | ${result.manipulationRiskScore.toFixed(2)}${result.mlRiskLevel ? ` (${result.mlRiskLevel.toUpperCase()}, model thresholds ${result.mlMediumThreshold?.toFixed(2) ?? '—'}/${result.mlHighThreshold?.toFixed(2) ?? '—'})` : ' (rule fallback)'} |`,
      `| Anomaly Score (novel) | ${result.anomalyScore.toFixed(2)} (0=normal, 1=outlier vs 24h) |`,
      `| Data Stale Risk | ${result.staleDataRisk ? 'Yes' : 'No'} |`,
      `| Participant Providers | ${result.participantCount} |`,
      `| Recommended Max Position | $${result.recommendedMaxPositionUsd.toLocaleString()} |`,
      `| Latency | ${result.latencyMs}ms |`,
      '',
      '**Provider breakdown:**',
      ...formatProviderBreakdown(result),
    ];

    if (result.decisionInputAssessment) {
      const assessment = result.decisionInputAssessment;
      lines.push(
        '',
        '**Decision-input sufficiency (separate advisory):**',
        `- Status: ${assessment.status} (eligibleToProceed=${assessment.eligibleToProceed})`,
        `- Quote input hash: ${assessment.quoteInputHash}`,
        `- Decision price: $${formatPrice(assessment.prices.decisionPriceUsd, 4)}; venue quote: $${formatPrice(assessment.prices.quotePriceUsd, 4)}; quote age: ${assessment.prices.quoteAgeSeconds?.toFixed(1) ?? 'unknown'}s`,
        `- Reference deviation: Chainlink ${assessment.prices.chainlinkDeviationBps?.toFixed(1) ?? 'unknown'} bps; CEX ${assessment.prices.cexDeviationBps?.toFixed(1) ?? 'unknown'} bps; quote ${assessment.prices.quoteDeviationBps?.toFixed(1) ?? 'unknown'} bps`,
        `- DEX depth evidence: ${assessment.evidence.dexManipulationCost ? `${assessment.evidence.dexManipulationCost.poolCount} Ethereum pool(s); ≈$${assessment.evidence.dexManipulationCost.cheapestMove1PctUsd?.toLocaleString() ?? 'unknown'} to move the reference by 1%` : 'unavailable'}`
      );
      lines.push(
        ...assessment.reasons.map(
          (reason) => `- [${reason.severity}] ${reason.code}: ${reason.message}`
        )
      );
      lines.push(...assessment.caveats.map((caveat) => `- Scope: ${caveat}`));
      if (assessment.attestation) {
        lines.push(
          '',
          '**Decision-input integrity attestation:**',
          `- Attester: ${assessment.attestation.attester}`,
          `- UID: ${assessment.attestation.uid}`,
          `- Valid for: ${assessment.attestation.validForSeconds}s`,
          `- Verify at: POST ${assessment.attestation.verifyUrl} with body { "assessment": <full assessment object> }`,
          '- The signature binds the exact assessment JSON but does not authenticate caller-supplied quote sources.',
          '```json',
          JSON.stringify(assessment),
          '```'
        );
      } else {
        lines.push(
          '- Integrity attestation unavailable; this assessment cannot be independently verified.'
        );
      }
    }

    // ML + unsupervised anomaly signals. The anomaly layer is model-free — it
    // catches novel manipulation patterns the supervised ML has never seen, so an
    // elevated anomaly score alongside a calm ML score is itself a red flag.
    lines.push('', '**Risk signals:**');
    if (result.mlScore1h !== null) {
      lines.push(`- ML 1h (near-term): ${result.mlScore1h.toFixed(2)}`);
    }
    if (result.mlScore6h !== null) {
      lines.push(`- ML 6h (strategic): ${result.mlScore6h.toFixed(2)}`);
    }
    if (result.mlRiskLevel) {
      lines.push(`- ML severity: ${result.mlRiskLevel.toUpperCase()} (model-versioned)`);
    }
    if (result.mlScore !== null) {
      lines.push(
        '- Combined ML risk is the maximum of the available 1h/6h scores, calibrated where supported; it is advisory and does not change the rule-based verdict or recommended position size.'
      );
    }
    lines.push(...buildMlModelMetadataLines());
    lines.push(
      `- Anomaly (model-free): ${result.anomalyScore.toFixed(2)}${
        result.anomalyScore >= 0.5 ? ' ⚠️ ELEVATED' : ''
      }`
    );
    if (
      result.anomalyScore >= 0.5 &&
      (result.mlRiskLevel === null || result.mlRiskLevel === 'low')
    ) {
      lines.push(
        '- ⚠️ Novel-manipulation signal: anomaly layer flags an outlier the supervised ML does not. Treat oracle data as suspect.'
      );
    }
    if (result.manipulationCost) {
      const mc = result.manipulationCost;
      const cheap =
        mc.cheapestMove1PctUsd !== null
          ? `$${Math.round(mc.cheapestMove1PctUsd).toLocaleString()}`
          : 'n/a';
      lines.push(
        `- Manipulation cost (advisory, DEX ${mc.referenceChain} v0): min ≈ ${cheap} to move ${mc.symbol} ±1% (lower bound; advisory only — not a verdict input)`
      );
    }

    if (result.tokenSecurity && result.contextAttestation) {
      const ts = result.tokenSecurity;
      // One-line advisory render. V2 links the normalized view to the signed
      // capture statement; the statement is not a source-truth guarantee.
      lines.push(
        `- Token security (advisory, ${ts.sourcedFrom} · signed · not a verdict input):` +
          ` honeypot=${ts.isHoneypot ?? 'unreported'}` +
          ` tax=${ts.buyTaxPct ?? '?'}%/${ts.sellTaxPct ?? '?'}%` +
          ` open_source=${ts.isOpenSource ?? 'unreported'}` +
          ` trust_list=${ts.trustList ?? 'unreported'}` +
          ` raw=${ts.rawHash.slice(0, 18)}… (offline-verifiable via contextAttestation)`
      );
    }

    if (result.protocolSafety) {
      const ps = result.protocolSafety;
      lines.push('', '**Protocol safety context:**');
      lines.push(`- Protocol: ${ps.protocolName} (${ps.protocolId})`);
      lines.push(
        `- Critical deviation (max-LTV liquidation): ${formatPercent(ps.criticalDeviationPct)}`
      );
      lines.push(`- Safety buffer consumed: ${ps.bufferConsumedPct.toFixed(1)}%`);
      lines.push(`- Liquidation threshold: ${formatPercent((ps.liquidationThreshold - 1) * 100)}`);
      lines.push(`- Max LTV: ${formatPercent(ps.maxLtv * 100)}`);
    }

    if (result.depegWarnings.length > 0) {
      lines.push('', '**Active stablecoin depeg warnings:**');
      for (const w of result.depegWarnings) {
        lines.push(`- ${w.stablecoin}: ${formatPercent(w.deviationPct)} (${w.riskLevel})`);
      }
    }

    lines.push('', '**Risk factors:**', ...formatContributingFactors(result));

    lines.push('', '**Warnings:**', ...result.warnings.map((w) => `- ${w}`));

    // Agent-facing guidance.
    if (result.verdict === 'PASS') {
      lines.push(
        '',
        `Guidance: Oracle data looks healthy. Your trade of $${input.tradeAmountUsd.toLocaleString()} is within safe bounds; proceed with standard DeFi caution.`
      );
    } else if (result.verdict === 'CAUTION') {
      lines.push(
        '',
        `Guidance: Minor oracle risk signals detected. Consider reducing trade size (recommended max $${result.recommendedMaxPositionUsd.toLocaleString()}) or waiting for conditions to stabilize.`
      );
    } else if (result.verdict === 'DANGER') {
      lines.push(
        '',
        `Guidance: Significant oracle risk detected. DO NOT execute this trade without human review. Possible price manipulation or stale data.`
      );
    } else {
      lines.push(
        '',
        `Guidance: CRITICAL oracle risk detected. DO NOT execute this trade. Oracle data appears manipulated or unavailable.`
      );
    }

    // Oracle safety attestation — a portable, verifiable proof that this check
    // ran. Agents can relay `attestation` in tx memo/calldata/logs so users and
    // protocols recognize the agent consulted Insight's oracle risk assessment.
    if (result.attestation) {
      const a = result.attestation;
      lines.push('', '**Oracle safety attestation (verifiable proof):**');
      lines.push(`- Attester: ${a.attester} (${a.attesterLabel})`);
      lines.push(`- UID: ${a.uid}`);
      lines.push(
        `- Verdict: ${a.data.verdict} @ ${new Date(Number(a.data.checkedAt) * 1000).toISOString()}`
      );
      lines.push(`- Valid for: ${a.validForSeconds}s`);
      lines.push(`- Verify at: POST ${a.verifyUrl} with body { "attestation": <object> }`);
      lines.push('- Signature: ' + a.signature.slice(0, 42) + '…');
    }

    return lines.join('\n');
  },
};
