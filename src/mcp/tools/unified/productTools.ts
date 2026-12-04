import { z } from 'zod';

import { positionLifecycleMonitorTool } from '../positionLifecycleTools';

import { POSITION_LIFECYCLE_OPS, TRADE_GUARD_OPS, TRADE_PROOF_OPS } from './aliases';
import { CORE_MCP_TOOLS } from './coreTools';
import { callLegacy } from './runtime';
import { PositionLifecycleBeginInputSchema, PositionLifecycleStepInputSchema } from './schemas';
import { defineTool, jsonSchema } from './tool';

import type { McpToolCallContext, McpToolDefinition } from '../types';

/**
 * The five pre-consolidation product state-machine tools. They remain the
 * implementation behind the deprecated alias names and the new product tools;
 * they are no longer advertised as canonical names.
 */
export const LEGACY_PRODUCT_MCP_TOOLS: McpToolDefinition[] = [
  defineTool({
    name: 'position_lifecycle_begin',
    description:
      'Buy a 24h Position Lifecycle bundle for one position subject and return the one-time control token. Use it when an agent needs guard, execution-receipt and close steps inside one prepaid window. Do not use it for a single guard (use check_trade_safety) and never share the token. Returns lifecycleId, the plc_ token, the covered expiry and the credits charged.',
    parameters: PositionLifecycleBeginInputSchema,
    inputSchema: jsonSchema(PositionLifecycleBeginInputSchema),
    handler: async (args, context) =>
      callLegacy('position_lifecycle_begin', { symbol: args.symbol, chain: args.chain }, context),
  }),
  defineTool({
    name: 'position_lifecycle_step',
    description:
      'Run one step inside a purchased Position Lifecycle bundle: monitor (poll the included position signal), guard (family-specific safety assessment), receipt (signed execution receipt), or close (combined summary). These covered calls cost zero extra credits inside the bundle. Use them only with the lifecycle token returned by position_lifecycle_begin and never reuse it after close.',
    parameters: PositionLifecycleStepInputSchema,
    inputSchema: jsonSchema(PositionLifecycleStepInputSchema),
    handler: async (args, context) => {
      if (args.op === 'guard') {
        return callLegacy(
          'position_lifecycle_guard',
          {
            lifecycleId: args.lifecycle_id,
            lifecycleToken: args.lifecycle_token,
            family: args.family,
            params: args.params,
            transaction: args.transaction,
          },
          context
        );
      }
      if (args.op === 'receipt') {
        return callLegacy(
          'position_lifecycle_receipt',
          {
            lifecycleId: args.lifecycle_id,
            lifecycleToken: args.lifecycle_token,
            receipt: args.receipt,
          },
          context
        );
      }
      if (args.op === 'monitor')
        return runOp(
          'position_lifecycle_monitor',
          { lifecycleId: args.lifecycle_id, lifecycleToken: args.lifecycle_token },
          context
        );
      return callLegacy(
        'position_lifecycle_close',
        { lifecycleId: args.lifecycle_id, lifecycleToken: args.lifecycle_token },
        context
      );
    },
  }),
];

/** Every implementation the product dispatchers delegate to, by canonical name. */
const IMPLEMENTATION_BY_NAME: ReadonlyMap<string, McpToolDefinition> = new Map(
  [...CORE_MCP_TOOLS, ...LEGACY_PRODUCT_MCP_TOOLS, positionLifecycleMonitorTool].map((tool) => [
    tool.name,
    tool,
  ])
);

function implementationFor(name: string): McpToolDefinition {
  const implementation = IMPLEMENTATION_BY_NAME.get(name);
  if (!implementation) {
    throw new Error(`Product dispatch target "${name}" is not registered.`);
  }
  return implementation;
}

/**
 * Thin dispatch: run the canonical implementation for one op. The implementation
 * keeps ownership of schema validation and business logic, so the product tool
 * never carries a second copy of either.
 */
async function runOp(
  implementationName: string,
  args: unknown,
  context?: McpToolCallContext
): Promise<string> {
  const implementation = implementationFor(implementationName);
  const validated = implementation.parameters.parse(args);
  return implementation.handler(validated, context);
}

/** One audit/availability note per op, so a product tool behaves like its op. */
function jsonShapeKey(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const { description: _description, ...rest } = value as Record<string, unknown>;
  return JSON.stringify(rest);
}

/**
 * Advertise every branch field once. Fields shared by several ops collapse to
 * one definition; fields whose constraints genuinely differ (e.g. `mode` in
 * price analytics vs the safety gate) become an `anyOf` so a client-side
 * validator never rejects a valid op.
 */
function mergeJsonProperty(existing: unknown, next: unknown): unknown {
  if (existing === undefined) return next;
  const previous = Array.isArray((existing as { anyOf?: unknown }).anyOf)
    ? ((existing as { anyOf: unknown[] }).anyOf as unknown[])
    : [existing];
  const incoming = Array.isArray((next as { anyOf?: unknown }).anyOf)
    ? ((next as { anyOf: unknown[] }).anyOf as unknown[])
    : [next];
  const merged = [...previous];
  for (const candidate of incoming) {
    if (!merged.some((value) => jsonShapeKey(value) === jsonShapeKey(candidate))) {
      merged.push(candidate);
    }
  }
  return merged.length === 1 ? merged[0] : { anyOf: merged };
}

function productInputSchema(
  ops: readonly string[],
  branchNames: readonly string[]
): NonNullable<McpToolDefinition['inputSchema']> {
  const properties: Record<string, unknown> = {
    op: { type: 'string', enum: [...ops] },
  };
  for (const name of branchNames) {
    const branch = implementationFor(name).inputSchema;
    for (const [field, definition] of Object.entries(branch?.properties ?? {})) {
      if (field === 'op') continue;
      properties[field] = mergeJsonProperty(properties[field], definition);
    }
  }
  return { type: 'object', properties, required: ['op'] };
}

/** Runtime validator: the op selector is authoritative; each branch is parsed
 *  by its own implementation, which owns the domain constraints. */
function productParameters(ops: readonly string[]) {
  return z.looseObject({ op: z.enum(ops as [string, ...string[]]) });
}

const TRADE_GUARD_IMPLEMENTATION: Readonly<Record<string, string>> = {
  oracle_price: 'get_oracle_price',
  price_analytics: 'get_price_analytics',
  oracle_health: 'get_oracle_health',
  search_registry: 'search_oracle_registry',
  market_quote: 'get_market_quote',
  check_safety: 'check_trade_safety',
  prepare_swap: 'prepare_swap',
  prepare_perp_order: 'prepare_perp_order',
};

const TRADE_PROOF_IMPLEMENTATION: Readonly<Record<string, string>> = {
  begin_evidence: 'begin_trade_evidence',
  issue_receipt: 'issue_execution_receipt',
  verify_evidence: 'verify_evidence',
};

const POSITION_LIFECYCLE_IMPLEMENTATION: Readonly<Record<string, string>> = {
  begin: 'position_lifecycle_begin',
  monitor: 'position_lifecycle_step',
  guard: 'position_lifecycle_step',
  receipt: 'position_lifecycle_step',
  close: 'position_lifecycle_step',
};

async function dispatchByOp(
  productName: string,
  routes: Readonly<Record<string, string>>,
  args: { op: string } & Record<string, unknown>,
  context?: McpToolCallContext
): Promise<string> {
  const implementation = routes[args.op];
  if (implementation === undefined) {
    throw new Error(`${productName}: unsupported op "${args.op}".`);
  }
  return runOp(implementation, args, context);
}

/**
 * The three consolidated product tools. Each one is a thin op dispatcher over
 * the implementations above — no business logic is duplicated here.
 */
export const PRODUCT_MCP_TOOLS: McpToolDefinition[] = [
  defineTool({
    name: 'trade_guard',
    pricing: { credits: 40, usd: '0.040', minCredits: 2, minUsd: '0.002' },
    description:
      'Use it for every pre-execution trust decision: one oracle price, price analytics, oracle health, oracle registry search, a venue market quote, or the pre-trade safety gate including prepare_swap and prepare_perp_order. Each call selects the branch with "op". Do not use it to prove execution after the fact (use trade_proof) or to manage a position bundle (use position_lifecycle). Returns the op payload: price and analytics rows for read ops, a venue quote for market_quote, a PASS/CAUTION/DANGER/BLOCK verdict with reasons for check_safety, and an unsigned prepared transaction, Solana message, venue order or instruction for prepare_* ops. Absorbs the deprecated names get_oracle_price, get_price_analytics, get_oracle_health, search_oracle_registry, get_market_quote, check_trade_safety, prepare_swap and prepare_perp_order. Metering: oracle_price, market_quote and search_registry are 2 credits ($0.002); price_analytics and oracle_health are 4 credits ($0.004); check_safety, prepare_swap and prepare_perp_order are 40 credits ($0.040), which is both the per-call price and the product ceiling. Deprecated alias spellings are callable at the same price until 2027-01-06.',
    parameters: productParameters(TRADE_GUARD_OPS),
    inputSchema: productInputSchema(TRADE_GUARD_OPS, Object.values(TRADE_GUARD_IMPLEMENTATION)),
    handler: async (args, context) =>
      dispatchByOp('trade_guard', TRADE_GUARD_IMPLEMENTATION, args, context),
  }),
  defineTool({
    name: 'trade_proof',
    pricing: { credits: 40, usd: '0.040' },
    description:
      'Use it to open a trade-evidence session, issue an execution receipt, or verify an evidence artifact after a trade. Each call selects the branch with "op": begin_evidence, issue_receipt or verify_evidence. Do not use it to decide whether a trade is safe before signing (use trade_guard) and do not use it to settle a swap guard (use the venue guard tools). Returns the evidence session handle, the signed receipt, or the verification verdict, digest and matched evidence. Absorbs the deprecated names begin_trade_evidence, issue_execution_receipt and verify_evidence. Metering: begin_evidence and issue_receipt are C4 (40 credits / $0.040); verify_evidence is free for the three offline kinds (execution_pair, base_agent_swap, solana_swap) and C4 for live reads.',
    parameters: productParameters(TRADE_PROOF_OPS),
    inputSchema: productInputSchema(TRADE_PROOF_OPS, Object.values(TRADE_PROOF_IMPLEMENTATION)),
    handler: async (args, context) =>
      dispatchByOp('trade_proof', TRADE_PROOF_IMPLEMENTATION, args, context),
  }),
  defineTool({
    name: 'position_lifecycle',
    pricing: { credits: 100, usd: '0.100' },
    description:
      'Use it to buy a 24h Position Lifecycle bundle, monitor the position, run guard and receipt steps, or close the lifecycle. Each call selects the branch with "op": begin, monitor, guard, receipt or close. Monitoring is included in the bundle and uses the same one-time lifecycle token. Returns the lifecycle token and selected operation result. It absorbs the deprecated position_lifecycle_begin and position_lifecycle_step tools. Do not use it for a single pre-trade guard, for unrelated positions, or with a token after close.',
    parameters: productParameters(POSITION_LIFECYCLE_OPS),
    inputSchema: productInputSchema(
      POSITION_LIFECYCLE_OPS,
      Object.values(POSITION_LIFECYCLE_IMPLEMENTATION)
    ),
    handler: async (args, context) =>
      dispatchByOp('position_lifecycle', POSITION_LIFECYCLE_IMPLEMENTATION, args, context),
  }),
];
