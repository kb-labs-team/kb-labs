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

export function createMcpAgentTools(
  service: ProjectMcpService,
  sessionId: string,
  opts?: { securedMode?: boolean },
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
        return summarizeProposal(await service.propose('add', config.id, config, sessionId));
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
        return summarizeProposal(await service.propose('update', config.id, config, sessionId));
      }),
    define('mcp_remove', 'Propose removing a server. A person must approve the change in Studio.',
      { id }, ['id'], input => service.propose('remove', String(input.id), undefined, sessionId)),
  ];
}
