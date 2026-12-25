import { realpathSync } from 'node:fs';
import { deriveProjectId, getHostServiceAddress, useMcp } from '@kb-labs/sdk';
import type { Tool } from '../tools/types.js';
import type { McpDiscovery, McpProposal, McpServerConfig, ProjectMcpService } from './project-service.js';

const catalogHint = 'Use the server scoped search tool to find allowed tools and their schemas.';
function summarizeConfig(config: McpServerConfig) {
  if (config.allowedTools.length <= 32) { return config; }
  return { id: config.id, name: config.name, enabled: config.enabled,
    allowedToolCount: config.allowedTools.length, hint: catalogHint };
}
function summarizeProposal(proposal: McpProposal) {
  return { ...proposal, ...(proposal.config ? { config: summarizeConfig(proposal.config) } : {}) };
}
function summarizeDiscovery(discovery: McpDiscovery, config: McpServerConfig) {
  if (discovery.tools.length <= 32 && config.allowedTools.length <= 32) { return discovery; }
  return { serverId: discovery.serverId, name: config.name, status: 'connected',
    toolCount: discovery.tools.length, allowedToolCount: config.allowedTools.length,
    definitionTokens: discovery.definitionTokens, hint: catalogHint };
}

export interface McpAgentToolsOptions {
  securedMode?: boolean;
  workingDir?: string;
  gatewayUrl?: string;
  projectId?: string;
  headers?: Readonly<Record<string, string>>;
  fetchImpl?: typeof fetch;
  /** Test-only opt-in to write into the retired local JSON proposal list. */
  allowLegacyLocalProposals?: boolean;
}

async function submitHostMcpProposal(
  input: {
    operation: 'add' | 'update' | 'remove';
    serverId: string;
    config?: McpServerConfig;
    sessionId: string;
  },
  opts?: McpAgentToolsOptions,
) {
  const origin = normalizePluginGatewayOrigin(
    opts?.gatewayUrl ?? getHostServiceAddress('gateway') ?? process.env.KB_GATEWAY_URL,
  );
  if (!origin) {
    throw new Error(
      'Platform MCP proposal endpoint is unavailable: governed useMcp() capability is absent and no Gateway URL is configured.',
    );
  }
  const fetchFn = opts?.fetchImpl ?? fetch;
  let projectId = opts?.projectId;
  if (!projectId && opts?.workingDir) {
    try {
      projectId = deriveProjectId(realpathSync(opts.workingDir));
    } catch {
      // Leave undefined if workingDir cannot be resolved.
    }
  }
  const res = await fetchFn(`${origin}/api/v1/platform/mcp/proposals`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...safeForwardHeaders(opts?.headers),
    },
    body: JSON.stringify({
      scope: projectId ? 'project' : 'platform',
      ...(projectId ? { projectId } : {}),
      operation: input.operation,
      serverId: input.serverId,
      ...(input.config ? { config: input.config } : {}),
      sessionId: input.sessionId,
    }),
  });
  const payload = (await res.json().catch(() => null)) as {
    data?: { proposal?: { proposalId: string; operation: string; serverId: string; status: string; createdAt: string } };
    error?: { message?: string };
  } | null;
  if (!res.ok || !payload?.data?.proposal) {
    throw new Error(payload?.error?.message ?? `MCP proposal request failed (HTTP ${res.status}).`);
  }
  const receipt = payload.data.proposal;
  return {
    id: receipt.proposalId,
    action: receipt.operation,
    serverId: receipt.serverId,
    status: receipt.status,
    createdAt: receipt.createdAt,
    sessionId: input.sessionId,
    ...(input.config ? { config: summarizeConfig(input.config) } : {}),
  };
}

export function createMcpAgentTools(
  service: ProjectMcpService,
  sessionId: string,
  opts?: McpAgentToolsOptions,
): Tool[] {
  const configSchema = {
    type: 'object',
    description: 'Complete server configuration. Secret values must be references such as ${KB_MCP_TOKEN}.',
    properties: {
      id: { type: 'string' }, name: { type: 'string' },
      transport: { type: 'string', enum: ['stdio', 'sse', 'http'] },
      command: { type: 'string' }, args: { type: 'array', items: { type: 'string' } },
      url: { type: 'string' }, enabled: { type: 'boolean' },
      allowedTools: { type: 'array', items: { type: 'string' } },
      envRefs: { type: 'object', additionalProperties: { type: 'string' } },
      headerRefs: { type: 'object', additionalProperties: { type: 'string' } },
    },
    required: ['id', 'name', 'transport', 'enabled', 'allowedTools'],
  };
  const id = { type: 'string', description: 'Approved project MCP server ID.' };
  const define = (name: string, description: string, properties: Record<string, unknown>, required: string[],
    execute: (input: Record<string, unknown>) => Promise<unknown>): Tool => ({
    definition: { type: 'function', function: { name, description,
      parameters: { type: 'object', properties: structuredClone(properties), required } } },
    executor: async input => {
      try { return { success: true, output: JSON.stringify(await execute(input)) }; }
      catch { return { success: false, error: 'MCP operation failed. Check the server configuration and approval status.' }; }
    },
  });
  const approved = async (input: Record<string, unknown>) => {
    const server = (await service.list()).find(item => item.id === input.id && item.enabled);
    if (!server) { throw new Error('Enabled approved server not found'); }
    return server;
  };
  return [
    define('mcp_list', 'List approved project MCP servers.', {}, [], async () => (await service.list()).map(summarizeConfig)),
    define('mcp_add', 'Propose adding an MCP server. A person must approve the proposal in Studio before it takes effect.',
      { config: configSchema }, ['config'], async input => {
        const config = input.config as McpServerConfig;
        const governed = useMcp();
        if (governed) {
          const receipt = await governed.proposeChange({
            scope: 'project',
            operation: 'add',
            serverId: config.id,
            config,
            sessionId,
          });
          return {
            id: receipt.proposalId,
            action: receipt.operation,
            serverId: receipt.serverId,
            status: receipt.status,
            createdAt: receipt.createdAt,
            sessionId,
            config: summarizeConfig(config),
          };
        }
        if (opts?.allowLegacyLocalProposals) {
          return summarizeProposal(await service.propose('add', config.id, config, sessionId));
        }
        return submitHostMcpProposal({ operation: 'add', serverId: config.id, config, sessionId }, opts);
      }),
    define('mcp_test', 'Test an enabled approved MCP server.', { id }, ['id'], async input => {
      const server = await approved(input);
      return summarizeDiscovery(await service.test(server.id, opts), server);
    }),
    define('mcp_tools', 'Inspect tools and estimated definition tokens for an enabled approved MCP server.',
      { id }, ['id'], async input => {
        const server = await approved(input);
        return summarizeDiscovery(await service.tools(server.id), server);
      }),
    define('mcp_update', 'Propose a complete replacement configuration. A person must approve the change in Studio.',
      { config: configSchema }, ['config'], async input => {
        const config = input.config as McpServerConfig;
        const governed = useMcp();
        if (governed) {
          const receipt = await governed.proposeChange({
            scope: 'project',
            operation: 'update',
            serverId: config.id,
            config,
            sessionId,
          });
          return {
            id: receipt.proposalId,
            action: receipt.operation,
            serverId: receipt.serverId,
            status: receipt.status,
            createdAt: receipt.createdAt,
            sessionId,
            config: summarizeConfig(config),
          };
        }
        if (opts?.allowLegacyLocalProposals) {
          return summarizeProposal(await service.propose('update', config.id, config, sessionId));
        }
        return submitHostMcpProposal({ operation: 'update', serverId: config.id, config, sessionId }, opts);
      }),
    define('mcp_remove', 'Propose removing a server. A person must approve the change in Studio.',
      { id }, ['id'], async input => {
        const serverId = String(input.id);
        const governed = useMcp();
        if (governed) {
          const receipt = await governed.proposeChange({
            scope: 'project',
            operation: 'remove',
            serverId,
            sessionId,
          });
          return {
            id: receipt.proposalId,
            action: receipt.operation,
            serverId: receipt.serverId,
            status: receipt.status,
            createdAt: receipt.createdAt,
            sessionId,
          };
        }
        if (opts?.allowLegacyLocalProposals) {
          return service.propose('remove', serverId, undefined, sessionId);
        }
        return submitHostMcpProposal({ operation: 'remove', serverId, sessionId }, opts);
      }),
  ];
}

export interface PluginProposeEnableToolOptions {
  workingDir: string;
  projectId?: string;
  gatewayUrl?: string;
  headers?: Readonly<Record<string, string>>;
  fetchImpl?: typeof fetch;
  propose?: (input: { projectId: string; packageId: string; reason?: string }) => Promise<unknown>;
}

const ALLOWED_PLUGIN_PROPOSE_KEYS = new Set(['packageId', 'reason', 'projectId']);

function normalizePluginGatewayOrigin(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function safeForwardHeaders(headers?: Readonly<Record<string, string>>): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) {
    return result;
  }
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'cookie' || lower === 'x-csrf-token') {
      result[lower] = value;
    }
  }
  return result;
}

/**
 * Proposal-only agent tool targeting Host `POST /api/v1/plugins/propose-enable`.
 * Never enables a plugin directly and rejects spoofed permission/summary arguments.
 */
export function createPluginProposeEnableTool(options: PluginProposeEnableToolOptions): Tool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'plugin_propose_enable',
        description:
          'Propose enabling an installed plugin for the project. Host reads the real plugin manifest and opens an operator-only approval request in Studio Activity Center.',
        parameters: {
          type: 'object',
          properties: {
            packageId: {
              type: 'string',
              description: 'Installed plugin package ID (e.g. @kb-labs/commit).',
            },
            reason: {
              type: 'string',
              description: 'Optional brief note explaining why enabling this plugin helps.',
            },
            projectId: {
              type: 'string',
              description: 'Optional registered project ID override.',
            },
          },
          required: ['packageId'],
        },
      },
    },
    executor: async (input) => {
      const unexpected = Object.keys(input).filter((key) => !ALLOWED_PLUGIN_PROPOSE_KEYS.has(key));
      if (unexpected.length > 0) {
        return {
          success: false,
          error: `Unsupported arguments: ${unexpected.join(', ')}. Only packageId, reason, and projectId are accepted.`,
        };
      }
      const packageId = typeof input.packageId === 'string' ? input.packageId.trim() : '';
      if (!packageId) {
        return { success: false, error: 'packageId must be a non-empty string.' };
      }
      const rawReason = input.reason;
      if (rawReason !== undefined && typeof rawReason !== 'string') {
        return { success: false, error: 'reason must be a string.' };
      }
      const reason = typeof rawReason === 'string' && rawReason.trim().length > 0
        ? rawReason.trim()
        : undefined;

      let projectId = typeof input.projectId === 'string' && input.projectId.trim().length > 0
        ? input.projectId.trim()
        : (options.projectId?.trim() || '');
      if (!projectId) {
        try {
          projectId = deriveProjectId(realpathSync(options.workingDir));
        } catch {
          return { success: false, error: 'Could not determine projectId for plugin-enable proposal.' };
        }
      }

      const payload = {
        projectId,
        packageId,
        ...(reason !== undefined ? { reason } : {}),
      };

      if (options.propose) {
        try {
          return { success: true, output: JSON.stringify(await options.propose(payload)) };
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : 'Plugin-enable proposal failed.',
          };
        }
      }

      const gatewayOrigin = normalizePluginGatewayOrigin(
        options.gatewayUrl ?? process.env.KB_GATEWAY_URL ?? getHostServiceAddress('gateway'),
      );
      if (!gatewayOrigin) {
        return { success: false, error: 'Gateway URL is not configured for plugin-enable proposals.' };
      }

      const fetchImpl = options.fetchImpl ?? fetch;
      const headers = safeForwardHeaders(options.headers);
      headers['content-type'] = 'application/json';

      try {
        const response = await fetchImpl(new URL('/api/v1/plugins/propose-enable', gatewayOrigin).toString(), {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });
        const text = await response.text();
        let parsed: unknown = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }
        if (!response.ok) {
          const message =
            typeof parsed === 'object' &&
            parsed !== null &&
            'error' in parsed &&
            typeof parsed.error === 'object' &&
            parsed.error !== null &&
            'message' in parsed.error &&
            typeof parsed.error.message === 'string'
              ? parsed.error.message
              : `Plugin-enable proposal failed (HTTP ${response.status}).`;
          return { success: false, error: message };
        }
        const data =
          typeof parsed === 'object' &&
          parsed !== null &&
          'ok' in parsed &&
          parsed.ok === true &&
          'data' in parsed
            ? parsed.data
            : parsed;
        return { success: true, output: JSON.stringify(data) };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Plugin-enable proposal failed.',
        };
      }
    },
  };
}
