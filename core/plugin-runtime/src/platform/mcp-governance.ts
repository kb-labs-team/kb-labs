/**
 * @module @kb-labs/core-plugin-runtime/platform/mcp-governance
 *
 * Enforces `manifest.permissions.platform.mcp` around `IMcpClient` for both
 * in-process and out-of-process IPC plugin executions (ADR-0068 / S-428).
 */

import type {
  IMcpClient,
  McpChangeProposalInput,
  McpProposalReceipt,
  McpRunnerLeaseInput,
  McpRunnerLeaseReceipt,
  McpServerSummary,
  McpToolCallInput,
  McpToolCallResult,
  McpToolPage,
  McpToolSearchInput,
} from '@kb-labs/core-platform';
import { PermissionError, type PermissionSpec, type PluginContextDescriptor } from '@kb-labs/plugin-contracts';

export interface McpAutomationContext {
  readonly projectId: string;
  readonly assignedNodeId: string;
  readonly leaseEpoch: number;
  readonly grantId: string;
  readonly grantAllowedTools: readonly string[];
}

export interface McpClientFactoryInput {
  readonly tenantId?: string;
  readonly projectId?: string;
  readonly userId?: string;
  readonly pluginId: string;
  readonly securedMode?: boolean;
  readonly allowPersonalServers?: boolean;
  readonly isAutomation?: boolean;
  readonly automationContext?: McpAutomationContext;
  readonly authHeaders?: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

/**
 * Returns true when an invocation originates from a non-interactive automation
 * host or credential source (`workflow`, `cron`, `webhook`, `automation`, `machine`).
 */
export function isAutomationMcpCaller(
  descriptor: PluginContextDescriptor,
  caller?: { readonly source?: string },
): boolean {
  return (
    descriptor.hostType === 'workflow' ||
    descriptor.hostType === 'cron' ||
    descriptor.hostType === 'webhook' ||
    caller?.source === 'automation' ||
    caller?.source === 'workflow' ||
    caller?.source === 'machine'
  );
}

const ALLOWED_CALLER_AUTH_HEADERS = new Set(['authorization', 'cookie', 'x-csrf-token']);

/**
 * Extract ONLY safe caller authentication headers from a host context so
 * governed `proposeChange` calls can forward the caller's own identity
 * without leaking internal `x-internal-secret` or `x-kb-auth-*` headers.
 */
export function extractSafeCallerAuthHeaders(
  hostContext: PluginContextDescriptor['hostContext'] | undefined,
): Readonly<Record<string, string>> | undefined {
  if (!hostContext || !('headers' in hostContext) || !hostContext.headers || typeof hostContext.headers !== 'object') {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(hostContext.headers)) {
    const lower = key.toLowerCase();
    if (ALLOWED_CALLER_AUTH_HEADERS.has(lower) && typeof value === 'string' && value.trim()) {
      out[lower] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Personal user-scoped MCP servers are strictly restricted to verified,
 * non-delegated human callers (never PATs, machines, automations, cron,
 * webhooks, or proxy sessions) — ADR-0068 / S-430.3.
 */
export function isEligibleForPersonalMcp(
  descriptor: PluginContextDescriptor,
  caller?: {
    readonly authenticated?: boolean;
    readonly principalType?: string;
    readonly source?: string;
    readonly assurance?: string;
    readonly userId?: string;
  },
  mode?: 'local' | 'secured',
): boolean {
  if (
    descriptor.hostType === 'cron' ||
    descriptor.hostType === 'webhook' ||
    descriptor.hostType === 'workflow'
  ) {
    return false;
  }
  if (!caller || caller.authenticated !== true) {
    return false;
  }
  const userId = (caller.userId ?? descriptor.userId)?.trim();
  if (!userId || userId === '_system') {
    return false;
  }
  if (
    caller.source === 'api-token' ||
    caller.source === 'machine' ||
    caller.source === 'automation' ||
    caller.source === 'workflow' ||
    caller.source === 'proxy-session'
  ) {
    return false;
  }
  if (mode !== 'secured' && caller.principalType === 'local') {
    return true;
  }
  if (caller.principalType !== 'user') {
    return false;
  }
  return (
    caller.assurance === 'human-session' ||
    caller.assurance === 'browser-operator' ||
    caller.assurance === 'owner-reauthenticated' ||
    caller.source === 'session' ||
    caller.source === 'jwt'
  );
}

export type McpClientFactory = (input: McpClientFactoryInput) => IMcpClient | undefined;

const MCP_CLIENT_FACTORY_KEY = Symbol.for('kb.mcpClientFactory');

type GlobalWithMcpFactory = typeof globalThis & {
  [MCP_CLIENT_FACTORY_KEY]?: McpClientFactory;
};

/** Register the host-owned production `IMcpClient` factory (mirroring `setExecutionConfigResolver`). */
export function setMcpClientFactory(factory: McpClientFactory | undefined): void {
  const g = globalThis as GlobalWithMcpFactory;
  if (factory) {
    g[MCP_CLIENT_FACTORY_KEY] = factory;
  } else {
    delete g[MCP_CLIENT_FACTORY_KEY];
  }
}

export function getMcpClientFactory(): McpClientFactory | undefined {
  return (globalThis as GlobalWithMcpFactory)[MCP_CLIENT_FACTORY_KEY];
}

function isToolCallPermitted(
  grant: NonNullable<PermissionSpec['platform']>['mcp'],
  serverId: string,
  toolName?: string,
): boolean {
  const callGrant = grant?.call;
  if (!callGrant) {
    return false;
  }
  if (callGrant === true) {
    return true;
  }
  const serverGrant = callGrant.find((entry) => entry.serverId === serverId);
  if (!serverGrant) {
    return false;
  }
  if (!toolName || !serverGrant.tools) {
    return true;
  }
  return serverGrant.tools.includes(toolName);
}

/**
 * Wraps an `IMcpClient` with fail-closed manifest capability governance.
 * Effective access is always `plugin grant ∩ server allowlist ∩ caller scope`.
 */
export function wrapMcpClient(
  raw: IMcpClient | undefined,
  permissions: PermissionSpec,
  pluginId: string,
): IMcpClient {
  const grant = permissions.platform?.mcp;

  const deny = (permission: string, reason: string): never => {
    throw new PermissionError(reason, { plugin: pluginId, permission });
  };

  return {
    async listServers(): Promise<readonly McpServerSummary[]> {
      if (!grant?.discover && !grant?.call) {
        return deny('platform.mcp.discover', `Plugin "${pluginId}" lacks permissions.platform.mcp.discover.`);
      }
      if (!raw) {
        return [];
      }
      const servers = await raw.listServers();
      if (grant.discover || grant.call === true) {
        return servers;
      }
      return servers.filter((server) => isToolCallPermitted(grant, server.id));
    },

    async searchTools(input?: McpToolSearchInput): Promise<McpToolPage> {
      if (!grant?.discover && !grant?.call) {
        return deny('platform.mcp.discover', `Plugin "${pluginId}" lacks permissions.platform.mcp.discover.`);
      }
      if (!raw) {
        return { tools: [], total: 0 };
      }
      if (input?.serverId && !grant.discover && !isToolCallPermitted(grant, input.serverId)) {
        return deny(
          `platform.mcp.call:${input.serverId}`,
          `Plugin "${pluginId}" is not permitted to inspect MCP server "${input.serverId}".`,
        );
      }
      const page = await raw.searchTools(input);
      if (grant.call === true || grant.discover) {
        return page;
      }
      const filtered = page.tools.filter((tool) => isToolCallPermitted(grant, tool.serverId, tool.name));
      return {
        tools: filtered,
        total: filtered.length,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    },

    async callTool(input: McpToolCallInput): Promise<McpToolCallResult> {
      if (!isToolCallPermitted(grant, input.serverId, input.toolName)) {
        return deny(
          `platform.mcp.call:${input.serverId}:${input.toolName}`,
          `Plugin "${pluginId}" is not permitted to call MCP tool "${input.serverId}.${input.toolName}".`,
        );
      }
      if (!raw) {
        throw new Error('Platform MCP client is not configured in this runtime.');
      }
      return raw.callTool(input);
    },

    async proposeChange(input: McpChangeProposalInput): Promise<McpProposalReceipt> {
      if (!grant?.propose) {
        return deny('platform.mcp.propose', `Plugin "${pluginId}" lacks permissions.platform.mcp.propose.`);
      }
      if (!raw) {
        throw new Error('Platform MCP client is not configured in this runtime.');
      }
      return raw.proposeChange(input);
    },

    async acquireRunnerLease(input: McpRunnerLeaseInput): Promise<McpRunnerLeaseReceipt | null> {
      if (!grant?.discover && !grant?.call) {
        return deny(
          'platform.mcp.runnerLease',
          `Plugin "${pluginId}" lacks permissions.platform.mcp.discover or call required for runner leases.`,
        );
      }
      if (!raw?.acquireRunnerLease) {
        return null;
      }
      return raw.acquireRunnerLease(input);
    },

    async revokeRunnerLease(leaseId: string, options?: { runId?: string }): Promise<void> {
      if (!grant?.discover && !grant?.call) {
        return deny(
          'platform.mcp.runnerLease',
          `Plugin "${pluginId}" lacks permissions.platform.mcp.discover or call required for runner leases.`,
        );
      }
      if (!raw?.revokeRunnerLease) {
        return;
      }
      await raw.revokeRunnerLease(leaseId, options);
    },
  };
}
