import { promises as fs, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { deriveProjectId, getHostServiceAddress, resolveRuntimeStatePath } from '@kb-labs/sdk';
import { z } from 'zod';
import type { BuiltinMcpEndpoint, McpServerConfig, McpOperation, McpProposal, McpDiscovery } from '../contracts/project-mcp.js';
export type { BuiltinMcpEndpoint, McpServerConfig, McpOperation, McpProposal, McpDiscovery } from '../contracts/project-mcp.js';
import { MCPToolPack } from './client/mcp-tool-pack.js';
import { buildBuiltinMcpEndpoint, isConnectionRefused, resolveBuiltinMcpEndpoint } from './builtin-endpoint.js';
import { assertSafeMcpTargetResolved } from '../rest/handlers/operator-gate.js';

const reference = z.string().regex(/^\$\{KB_MCP_[A-Z0-9_]+\}$/);
const refs = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/), reference);
const configSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  name: z.string().min(1).max(100),
  transport: z.enum(['stdio', 'sse', 'http']),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  url: z.string().optional(),
  envRefs: refs.optional(),
  headerRefs: refs.optional(),
  enabled: z.boolean(),
  allowedTools: z.array(z.string().min(1)),
}).strict().superRefine((config, ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (config.transport === 'stdio') {
    if (!config.command || config.url || config.headerRefs) { invalid('Stdio requires a command and cannot use URL or headers'); }
  } else {
    if (config.command || config.args || config.envRefs) { invalid('Remote transports cannot use command, args or environment'); }
    try {
      const url = new URL(config.url ?? '');
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        invalid('Use an HTTP(S) URL without credentials, query or fragment');
      }
    } catch { invalid('Invalid MCP URL'); }
  }
  if (config.args?.some(arg => /(?:token|password|secret|api[-_]?key)(?:=|$)/i.test(arg) ||
      /^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[A-Z0-9]{16})/.test(arg))) {
    invalid('Use a platform secret reference for credentials');
  }
});
interface State {
  servers: McpServerConfig[];
  proposals: McpProposal[];
  discoveries?: Record<string, { config: string; discovery: McpDiscovery }>;
}
const writes = new Map<string, Promise<void>>();

function resolveReferences(values?: Record<string, string>): Record<string, string> | undefined {
  if (!values) { return undefined; }
  const resolved: Record<string, string> = {};
  for (const [key, ref] of Object.entries(values)) {
    const name = ref.slice(2, -1);
    const value = process.env[name];
    if (!value) { throw new Error('An MCP secret reference is unavailable'); }
    resolved[key] = value;
  }
  return resolved;
}

export class ProjectMcpService {
  private readonly file: string;
  constructor(private readonly root: string) {
    this.file = resolveRuntimeStatePath(root, ['agents', 'mcp-servers.json']);
  }
  private async read(): Promise<State> {
    try { return JSON.parse(await fs.readFile(this.file, 'utf8')) as State; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return { servers: [], proposals: [] }; }
      throw error;
    }
  }
  private mutate<T>(change: (state: State) => T): Promise<T> {
    const operation = (writes.get(this.file) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const state = await this.read();
      const result = change(state);
      await fs.mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = this.file + '.' + randomUUID() + '.tmp';
      await fs.writeFile(temp, JSON.stringify(state), { mode: 0o600 });
      await fs.rename(temp, this.file);
      return result;
    });
    const tail = operation.then(() => undefined, () => undefined);
    writes.set(this.file, tail);
    void tail.then(() => { if (writes.get(this.file) === tail) { writes.delete(this.file); } });
    return operation;
  }
  async list(): Promise<McpServerConfig[]> { await writes.get(this.file); return (await this.read()).servers; }
  builtinEndpoint(): BuiltinMcpEndpoint | undefined {
    try {
      return buildBuiltinMcpEndpoint(deriveProjectId(realpathSync(this.root)), getHostServiceAddress('gateway'));
    } catch {
      return undefined;
    }
  }
  async proposals(): Promise<McpProposal[]> { await writes.get(this.file); return (await this.read()).proposals; }
  propose(operation: McpOperation, serverId: string, config?: McpServerConfig, sessionId?: string): Promise<McpProposal> {
    if (!['add', 'update', 'remove'].includes(operation)) { return Promise.reject(new Error('Invalid operation')); }
    const parsed = operation === 'remove' ? undefined : configSchema.parse(config);
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(serverId) || (parsed && parsed.id !== serverId)) {
      return Promise.reject(new Error('Invalid server ID'));
    }
    return this.mutate(state => {
      const exists = state.servers.some(s => s.id === serverId);
      if ((operation === 'add' && exists) || (operation !== 'add' && !exists)) { throw new Error('Server state changed'); }
      const proposal: McpProposal = { id: randomUUID(), operation, serverId, ...(parsed ? { config: parsed } : {}),
        status: 'pending', createdAt: new Date().toISOString(), ...(sessionId ? { sessionId } : {}) };
      state.proposals.push(proposal);
      return proposal;
    });
  }
  approve(id: string): Promise<McpProposal> {
    return this.mutate(state => {
      const p = state.proposals.find(item => item.id === id);
      if (!p || p.status !== 'pending') { throw new Error('Pending proposal not found'); }
      const index = state.servers.findIndex(s => s.id === p.serverId);
      if ((p.operation === 'add' && index !== -1) || (p.operation !== 'add' && index === -1)) { throw new Error('Server state changed'); }
      if (p.operation === 'remove') { state.servers.splice(index, 1); }
      else if (p.config) {
        if (p.operation === 'add') { state.servers.push(p.config); } else { state.servers[index] = p.config; }
      } else { throw new Error('Missing configuration'); }
      p.status = 'approved';
      return p;
    });
  }
  decline(id: string): Promise<McpProposal> {
    return this.mutate(state => {
      const p = state.proposals.find(item => item.id === id);
      if (!p || p.status !== 'pending') { throw new Error('Pending proposal not found'); }
      p.status = 'declined';
      return p;
    });
  }
  async save(config: McpServerConfig): Promise<McpServerConfig> {
    const existing = (await this.list()).some(s => s.id === config.id);
    const proposal = await this.propose(existing ? 'update' : 'add', config.id, config);
    await this.approve(proposal.id);
    return configSchema.parse(config);
  }
  async remove(id: string): Promise<void> { await this.approve((await this.propose('remove', id)).id); }
  createPack(
    config: McpServerConfig,
    discover = false,
    endpoint?: string,
    extra?: { allowedToolFilter?: (serverId: string, toolName: string) => boolean },
  ): MCPToolPack {
    const parsed = configSchema.parse(config);
    const env = resolveReferences(parsed.envRefs);
    const headers = resolveReferences(parsed.headerRefs);
    const filter = extra?.allowedToolFilter;
    return new MCPToolPack({
      name: parsed.id, transport: parsed.transport, command: parsed.command, args: parsed.args, cwd: this.root,
      url: endpoint ?? parsed.url, env, headers, ...(endpoint ? { noRedirect: true } : {}),
      permissions: { networkAllowed: true, auditTrail: true },
      ...(discover ? {} : { allowedTools: parsed.allowedTools, restrictTools: true, deferLargeCatalog: true }),
    }, discover ? {} : {
      canCall: async toolName => {
        if (filter && !filter(parsed.id, toolName)) { return false; }
        return (await this.list()).some(server =>
          server.id === parsed.id && server.enabled && server.allowedTools.includes(toolName) &&
          JSON.stringify(server) === JSON.stringify(parsed));
      },
    });
  }
  async test(id: string, opts?: { securedMode?: boolean }): Promise<McpDiscovery> {
    const config = (await this.list()).find(s => s.id === id);
    if (!config) { throw new Error('Approved server not found'); }
    const discovery = await this.testConfig(config, opts);
    await this.cacheDiscovery(config, discovery);
    return discovery;
  }
  private discovery(config: McpServerConfig, pack: MCPToolPack): McpDiscovery {
    const tools = pack.tools.map(tool => {
      const def = tool.definition.function;
      return { name: def.name, description: def.description, inputSchema: def.parameters,
        definitionTokens: Math.ceil(JSON.stringify(def).length / 4) };
    });
    return { serverId: config.id, tools, definitionTokens: tools.reduce((total, tool) => total + tool.definitionTokens, 0) };
  }
  private cacheDiscovery(config: McpServerConfig, discovery: McpDiscovery): Promise<void> {
    return this.mutate(state => {
      if (!state.servers.some(s => s.id === config.id && JSON.stringify(s) === JSON.stringify(config))) { return; }
      state.discoveries ??= {};
      state.discoveries[config.id] = { config: JSON.stringify(config), discovery };
    });
  }
  async testConfig(config: McpServerConfig, opts?: { securedMode?: boolean }): Promise<McpDiscovery> {
    let pack: MCPToolPack | undefined;
    try {
      pack = await this.connectPack(config, true, opts);
      return this.discovery(config, pack);
    } catch { throw new Error('MCP connection failed'); }
    finally { await pack?.dispose(); }
  }

  private async connectPack(
    config: McpServerConfig,
    discover = false,
    opts?: { securedMode?: boolean; allowedToolFilter?: (serverId: string, toolName: string) => boolean },
  ): Promise<MCPToolPack> {
    const explicitLocalMode =
      process.env.KB_MCP_AUTH_MODE === 'local' && process.env.KB_SECURED_MODE !== 'true';
    const securedMode =
      opts?.securedMode ??
      (!explicitLocalMode && (process.env.KB_SECURED_MODE === 'true' || Boolean(process.env.GATEWAY_INTERNAL_SECRET)));
    await assertSafeMcpTargetResolved(config, { securedMode });
    let pack = this.createPack(config, discover, undefined, opts);
    try { await pack.connect(); return pack; }
    catch (error) {
      await pack.dispose();
      if (!isConnectionRefused(error) || config.transport !== 'http') { throw error; }
      let endpoint: string | undefined;
      try {
        endpoint = resolveBuiltinMcpEndpoint(config, deriveProjectId(realpathSync(this.root)), getHostServiceAddress('gateway'));
      } catch { throw error; }
      if (!endpoint || endpoint === config.url) { throw error; }
      pack = this.createPack(config, discover, endpoint, opts);
      try { await pack.connect(); return pack; }
      catch (fallbackError) { await pack.dispose(); throw fallbackError; }
    }
  }
  async tools(id: string): Promise<McpDiscovery> {
    await writes.get(this.file);
    const state = await this.read();
    const config = state.servers.find(s => s.id === id);
    const cached = state.discoveries?.[id];
    if (!config || !cached || cached.config !== JSON.stringify(config)) { throw new Error('Test the server to discover its tools first'); }
    return cached.discovery;
  }
  async activePacks(opts?: {
    securedMode?: boolean;
    allowedToolFilter?: (serverId: string, toolName: string) => boolean;
  }): Promise<MCPToolPack[]> {
    const results = await Promise.all((await this.list()).filter(config => config.enabled).map(async config => {
      let pack: MCPToolPack | undefined;
      try {
        pack = await this.connectPack(config, false, opts);
        // A connected pack contains only allowed tools. Discovery for the
        // settings view is recorded by an explicit test.
        return pack;
      } catch {
        await pack?.dispose();
        return undefined;
      }
    }));
    return results.filter((pack): pack is MCPToolPack => !!pack);
  }
}
