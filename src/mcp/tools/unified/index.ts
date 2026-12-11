import { CORE_MCP_TOOLS } from './coreTools';
import { LEGACY_PRODUCT_MCP_TOOLS, PRODUCT_MCP_TOOLS } from './productTools';
import { LEGACY_MCP_TOOLS, LEGACY_TOOL_REMOVAL_DATE } from './runtime';

import type { McpToolDefinition } from '../types';

/** Only the three consolidated product tools are resolvable in the default profile. */
export const UNIFIED_MCP_TOOLS: McpToolDefinition[] = [...PRODUCT_MCP_TOOLS];

export const UNIFIED_TOOL_BY_NAME: ReadonlyMap<string, McpToolDefinition> = new Map(
  UNIFIED_MCP_TOOLS.map((tool) => [tool.name, tool])
);

export {
  CORE_MCP_TOOLS,
  LEGACY_PRODUCT_MCP_TOOLS,
  PRODUCT_MCP_TOOLS,
  LEGACY_MCP_TOOLS,
  LEGACY_TOOL_REMOVAL_DATE,
};
