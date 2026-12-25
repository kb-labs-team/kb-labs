import { platformContext } from '@kb-labs/plugin-contracts';
import type { IMcpClient } from '@kb-labs/core-platform';

/**
 * Access the governed outbound MCP client bound to this execution (ADR-0068 / S-428).
 * Returns `undefined` when the current host/runtime does not provide `platform.mcp`.
 */
export function useMcp(): IMcpClient | undefined {
  return platformContext.getStore()?.mcp;
}
