/**
 * Product-priced endpoint billing tests.
 *
 * Product endpoints charge their configured price; ordinary paths retain
 * their per-call class price.
 */

import { X402_ORACLE_CONFIG_SNAPSHOT_ROUTE } from '@/lib/api/x402/config';

import { getMcpToolCreditCharge } from '../channelCostPolicy';
import { CREDIT_COST, getCreditCost, getToolCreditCost } from '../metering';
import {
  ORACLE_CONFIG_SNAPSHOT_CREDIT_COST,
  ORACLE_CONFIG_SNAPSHOT_PATH,
  ORACLE_CONFIG_SNAPSHOT_PLAN,
} from '../oracleConfigSnapshot';
import { USD_PER_CREDIT, usdToCredits } from '../plans';
import {
  POSITION_LIFECYCLE_BEGIN_PATH,
  POSITION_LIFECYCLE_CREDIT_COST,
  POSITION_LIFECYCLE_PLAN,
} from '../positionLifecycle';
import {
  getEndpointCreditCost,
  getMcpToolCreditCost,
  isEntitlementCoveredMcpTool,
  PRODUCT_ENDPOINT_CREDIT_COSTS,
  PRODUCT_MCP_TOOL_CREDIT_COSTS,
} from '../productPricing';

describe('getEndpointCreditCost', () => {
  it('charges the lifecycle purchase its product price as well', () => {
    expect(getEndpointCreditCost(POSITION_LIFECYCLE_BEGIN_PATH)).toBe(100);
    expect(getCreditCost(POSITION_LIFECYCLE_BEGIN_PATH)).toBe(CREDIT_COST.C3);
    expect(PRODUCT_ENDPOINT_CREDIT_COSTS[POSITION_LIFECYCLE_BEGIN_PATH]).toBeDefined();
  });

  it('leaves every other endpoint on its per-call class price', () => {
    expect(getEndpointCreditCost('/api/v1/safety/pre-trade')).toBe(CREDIT_COST.C3);
    expect(getEndpointCreditCost('/api/v1/deviation')).toBe(CREDIT_COST.C2);
    expect(getEndpointCreditCost('/api/v1/protocols')).toBe(CREDIT_COST.C1);
  });
});

describe('position lifecycle plan', () => {
  it('converts its USD list price at the canonical credit rate', () => {
    expect(usdToCredits(POSITION_LIFECYCLE_PLAN.priceUsd)).toBe(100);
    expect(POSITION_LIFECYCLE_CREDIT_COST).toBe(100);
  });
});

describe('oracle config snapshot plan', () => {
  it('charges API-key callers the same $0.50 the x402 route quotes', () => {
    // Regression: the snapshot was sold through the x402 resource server at
    // $0.50 while the credits rail fell through to the C1 default (2 credits),
    // a 250x divergence for the same endpoint and the same signed record.
    expect(ORACLE_CONFIG_SNAPSHOT_PLAN.priceUsd).toBe(0.5);
    expect(ORACLE_CONFIG_SNAPSHOT_CREDIT_COST).toBe(500);
    expect(getEndpointCreditCost(ORACLE_CONFIG_SNAPSHOT_PATH)).toBe(500);
    // The route literal in the billing registry and the x402 registry must not
    // drift apart, otherwise the credit fix silently stops applying.
    expect(ORACLE_CONFIG_SNAPSHOT_PATH).toBe(X402_ORACLE_CONFIG_SNAPSHOT_ROUTE);
  });
});

describe('getMcpToolCreditCost', () => {
  it('charges the begin tools their product price, not a class price', () => {
    expect(getMcpToolCreditCost('position_lifecycle_begin')).toBe(100);
    expect(PRODUCT_MCP_TOOL_CREDIT_COSTS['position_lifecycle_begin']).toBeDefined();
  });

  it('covers lifecycle monitor polling in the purchase entitlement', () => {
    expect(getMcpToolCreditCost('position_lifecycle', { op: 'monitor' })).toBe(0);
    expect(getMcpToolCreditCharge('position_lifecycle', { op: 'monitor' })).toBe(0);
    expect(isEntitlementCoveredMcpTool('position_lifecycle', { op: 'monitor' })).toBe(true);
  });

  it('marks every in-window tool as covered by the purchase (0 credits)', () => {
    for (const tool of [
      'position_lifecycle_guard',
      'position_lifecycle_receipt',
      'position_lifecycle_close',
    ]) {
      expect(getMcpToolCreditCost(tool)).toBe(0);
      expect(isEntitlementCoveredMcpTool(tool)).toBe(true);
    }
    // The begin tools themselves are paid purchases, not entitlement-covered.
    expect(isEntitlementCoveredMcpTool('position_lifecycle_begin')).toBe(false);
  });

  it('leaves every other tool on its per-call class price', () => {
    expect(getMcpToolCreditCost('get_symbols')).toBe(CREDIT_COST.C1);
    expect(getMcpToolCreditCost('execution_receipt')).toBe(CREDIT_COST.C4);
  });

  it('keeps direct prices for legacy tools in the rollback profile', () => {
    // Legacy profile tools retain their direct metering class.
    expect(getMcpToolCreditCost('get_oracle_price', {})).toBe(CREDIT_COST.C1);
    // C2 comes from the broad get_(feed|oracle)_(health|freshness|uptime|
    // prices_batch) rule, not from a missing explicit rule.
    expect(getMcpToolCreditCost('get_oracle_health', {})).toBe(CREDIT_COST.C2);
    expect(getMcpToolCreditCost('search_oracle_registry', {})).toBe(CREDIT_COST.C1);
    expect(getMcpToolCreditCost('get_price_analytics', {})).toBe(CREDIT_COST.C2);
    // Canonical product calls with the same op land on the same tier.
    expect(getMcpToolCreditCost('trade_guard', { op: 'oracle_health' })).toBe(CREDIT_COST.C2);
    expect(getMcpToolCreditCost('trade_guard', { op: 'price_analytics' })).toBe(CREDIT_COST.C2);
  });

  it('prices trade-safety operations on the consolidated product', () => {
    for (const op of ['check_safety', 'prepare_swap', 'prepare_perp_order']) {
      expect(getMcpToolCreditCost('trade_guard', { op })).toBe(CREDIT_COST.C4);
      expect(getMcpToolCreditCharge('trade_guard', { op })).toBe(CREDIT_COST.C4);
    }
  });
});
