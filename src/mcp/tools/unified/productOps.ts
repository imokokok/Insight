export type ProductToolName = 'trade_guard' | 'trade_proof' | 'position_lifecycle';

export const TRADE_GUARD_OPS = [
  'oracle_price',
  'price_analytics',
  'oracle_health',
  'search_registry',
  'market_quote',
  'check_safety',
  'prepare_swap',
  'prepare_perp_order',
] as const;

export const TRADE_PROOF_OPS = ['begin_evidence', 'issue_receipt', 'verify_evidence'] as const;

export const POSITION_LIFECYCLE_OPS = ['begin', 'monitor', 'guard', 'receipt', 'close'] as const;

export const PRODUCT_TOOL_OPS: Readonly<Record<ProductToolName, readonly string[]>> = {
  trade_guard: TRADE_GUARD_OPS,
  trade_proof: TRADE_PROOF_OPS,
  position_lifecycle: POSITION_LIFECYCLE_OPS,
};
