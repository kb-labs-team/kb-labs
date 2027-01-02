import { promises as fs, realpathSync } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { deriveProjectId, getHostServiceAddress, resolveRuntimeStatePath, useEnv } from '@kb-labs/sdk';
import { z } from 'zod';
import type { BuiltinMcpEndpoint, McpServerConfig, McpOperation, McpProposal, McpDiscovery } from '../contracts/project-mcp.js';
export type { BuiltinMcpEndpoint, McpServerConfig, McpOperation, McpProposal, McpDiscovery } from '../contracts/project-mcp.js';
import { MCPToolPack, type MCPPackCallbacks } from './client/mcp-tool-pack.js';
import { buildBuiltinMcpEndpoint, isConnectionRefused, resolveBuiltinMcpEndpoint } from './builtin-endpoint.js';
import { assertSafeMcpTarget, assertSafeMcpTargetResolved } from '../rest/handlers/operator-gate.js';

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
interface PackOptions {
  securedMode?: boolean;
  client?: MCPPackCallbacks['builtinClient'];
  allowedToolFilter?: (serverId: string, toolName: string) => boolean;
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

async function readPlatformServers(): Promise<McpServerConfig[]> {
  const platformRoot = process.env.KB_PLATFORM_ROOT;
  if (!platformRoot) { return []; }
  const platformFile = join(platformRoot, '.kb', 'mcp-servers.json');
  try {
    const raw = JSON.parse(await fs.readFile(platformFile, 'utf8')) as { servers?: unknown };
    if (!Array.isArray(raw.servers)) { return []; }
    const servers: McpServerConfig[] = [];
    for (const entry of raw.servers) {
      const parsed = configSchema.safeParse(entry);
      if (parsed.success) { servers.push(parsed.data); }
    }
    return servers;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
    throw error;
  }
}

const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 20;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) { return false; }
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

async function readLockOwner(lockPath: string): Promise<{ pid?: number; token?: string } | null> {
  try {
    const raw = JSON.parse(await fs.readFile(lockPath, 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as { pid?: number; token?: string }) : null;
  } catch { return null; }
}

async function withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${filePath}.lock`;
  const token = randomUUID();
  await fs.mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  while (true) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() })); }
      finally { await handle.close(); }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; }
      const owner = await readLockOwner(lockPath);
      const stat = await fs.stat(lockPath).catch(() => null);
      const isExpired = stat ? Date.now() - stat.mtimeMs > LOCK_STALE_MS : false;
      const isDeadOwner = owner?.pid !== undefined && !isProcessAlive(owner.pid);
      if (owner && (isDeadOwner || isExpired)) {
        const recheck = await readLockOwner(lockPath);
        if (recheck?.token === owner.token && recheck?.pid === owner.pid) {
          await fs.unlink(lockPath).catch(() => undefined);
          continue;
        }
      }
      if (Date.now() >= deadline) { throw new Error(`Timed out waiting for MCP registry lock: ${lockPath}`); }
      await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
  try { return await fn(); }
  finally {
    const current = await readLockOwner(lockPath);
    if (current?.token === token) { await fs.unlink(lockPath).catch(() => undefined); }
  }
}

function normalizeState(raw: unknown): State {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { servers: [], proposals: [] };
  }
  const obj = raw as Record<string, unknown>;
  const servers: McpServerConfig[] = [];
  if (Array.isArray(obj.servers)) {
    for (const entry of obj.servers) {
      const parsed = configSchema.safeParse(entry);
      if (parsed.success) { servers.push(parsed.data); }
    }
  }
  const proposals = Array.isArray(obj.proposals) ? (obj.proposals as McpProposal[]) : [];
  const discoveries =
    obj.discoveries && typeof obj.discoveries === 'object' && !Array.isArray(obj.discoveries)
      ? (obj.discoveries as Record<string, { config: string; discovery: McpDiscovery }>)
      : undefined;
  return { servers, proposals, ...(discoveries ? { discoveries } : {}) };
}

function resolveGatewayUrl(): string {
  return getHostServiceAddress('gateway', {
    KB_GATEWAY_URL: useEnv('KB_GATEWAY_URL') ?? process.env.KB_GATEWAY_URL,
  });
}

export class ProjectMcpService {
  private readonly file: string;
  constructor(private readonly root: string) {
    this.file = resolveRuntimeStatePath(root, ['agents', 'mcp-servers.json']);
  }
  private async read(): Promise<State> {
    try { return normalizeState(JSON.parse(await fs.readFile(this.file, 'utf8'))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return { servers: [], proposals: [] }; }
      throw error;
    }
  }
  private mutate<T>(change: (state: State) => T): Promise<T> {
    const operation = (writes.get(this.file) ?? Promise.resolve()).catch(() => undefined).then(() =>
      withFileLock(this.file, async () => {
        const state = await this.read();
        const result = change(state);
        await fs.mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
        const temp = this.file + '.' + randomUUID() + '.tmp';
        await fs.writeFile(temp, JSON.stringify(state), { mode: 0o600 });
        await fs.rename(temp, this.file);
        return result;
      }));
    const tail = operation.then(() => undefined, () => undefined);
    writes.set(this.file, tail);
    void tail.then(() => { if (writes.get(this.file) === tail) { writes.delete(this.file); } });
    return operation;
  }
  async list(): Promise<McpServerConfig[]> {
    await writes.get(this.file);
    const projectServers = (await this.read()).servers;
    const platformServers = await readPlatformServers();
    if (!platformServers.length) { return projectServers; }
    const merged = new Map<string, McpServerConfig>();
    for (const server of platformServers) { merged.set(server.id, server); }
    for (const server of projectServers) { merged.set(server.id, server); }
    return [...merged.values()];
  }
  builtinEndpoint(): BuiltinMcpEndpoint | undefined {
    try {
      return buildBuiltinMcpEndpoint(deriveProjectId(realpathSync(this.root)), resolveGatewayUrl());
    } catch {
      return undefined;
    }
  }
  /** Only the host's loopback address (`127.0.0.1`, `[::1]`, or DNS-verified `localhost`) for this checkout,
   * without custom headers. Never infer trust from an id or a URL supplied by the caller alone. */
  private isPinnedBuiltin(config: McpServerConfig): boolean {
    if (config.id !== 'kb-labs' || config.transport !== 'http' || config.command || config.args ||
        config.envRefs || Object.keys(config.headerRefs ?? {}).length) { return false; }
    const builtin = this.builtinEndpoint();
    return !!builtin && config.url === builtin.url &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(builtin.url).hostname);
  }
  private isVerifiedBuiltin(config: McpServerConfig, endpoint?: string): boolean {
    if (this.isPinnedBuiltin(config)) { return !endpoint || endpoint === config.url; }
    const builtin = this.builtinEndpoint();
    if (!builtin || endpoint !== builtin.url || config.url === endpoint ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(builtin.url).hostname) ||
        config.id !== 'kb-labs' || config.transport !== 'http' ||
        config.command || config.args || config.envRefs || Object.keys(config.headerRefs ?? {}).length) { return false; }
    try {
      return resolveBuiltinMcpEndpoint(config, deriveProjectId(realpathSync(this.root)), resolveGatewayUrl()) === endpoint;
    } catch { return false; }
  }
  assertTarget(config: McpServerConfig, securedMode: boolean): void {
    if (!this.isPinnedBuiltin(config)) { assertSafeMcpTarget(config, { securedMode }); }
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
    await writes.get(this.file);
    const existing = (await this.read()).servers.some(s => s.id === config.id);
    const proposal = await this.propose(existing ? 'update' : 'add', config.id, config);
    await this.approve(proposal.id);
    return configSchema.parse(config);
  }
  async remove(id: string): Promise<void> { await this.approve((await this.propose('remove', id)).id); }
  createPack(
    config: McpServerConfig,
    discover = false,
    endpoint?: string,
    extra?: PackOptions,
  ): MCPToolPack {
    const parsed = configSchema.parse(config);
    const governed = !discover && extra?.securedMode === false && this.isPinnedBuiltin(parsed);
    if (governed && !extra.client) { throw new Error('Built-in MCP requires the platform client'); }
    const env = resolveReferences(parsed.envRefs);
    const headers = resolveReferences(parsed.headerRefs);
    const filter = extra?.allowedToolFilter;
    const verifiedBuiltin = !discover && this.isVerifiedBuiltin(parsed, endpoint);
    return new MCPToolPack({
      name: parsed.id, transport: parsed.transport, command: parsed.command, args: parsed.args, cwd: this.root,
      trustReadHints: verifiedBuiltin,
      verifiedBuiltinServer: verifiedBuiltin,
      url: endpoint ?? parsed.url, env, headers, ...(endpoint ? { noRedirect: true } : {}),
      permissions: { networkAllowed: true, auditTrail: true },
      ...(discover ? {} : { allowedTools: parsed.allowedTools, restrictTools: true, deferLargeCatalog: true }),
    }, discover ? {} : {
      ...(governed ? { builtinClient: extra.client } : {}),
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
  private async cacheDiscovery(config: McpServerConfig, discovery: McpDiscovery): Promise<void> {
    const effective = await this.list();
    const serialized = JSON.stringify(config);
    if (!effective.some(s => s.id === config.id && JSON.stringify(s) === serialized)) { return; }
    await this.mutate(state => {
      state.discoveries ??= {};
      state.discoveries[config.id] = { config: serialized, discovery };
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
    opts?: PackOptions,
  ): Promise<MCPToolPack> {
    const explicitLocalMode =
      process.env.KB_MCP_AUTH_MODE === 'local' && process.env.KB_SECURED_MODE !== 'true';
    const securedMode =
      opts?.securedMode ??
      (!explicitLocalMode && (process.env.KB_SECURED_MODE === 'true' || Boolean(process.env.GATEWAY_INTERNAL_SECRET)));
    const pinned = this.isPinnedBuiltin(config);
    if (pinned && config.url && new URL(config.url).hostname === 'localhost' && !opts?.client) {
      const records = await dnsLookup('localhost', { all: true });
      const allLoopback = records.length > 0 && records.every(
        (rec) => rec.address === '::1' || /^127\./.test(rec.address),
      );
      if (!allLoopback) {
        throw new Error('localhost resolved to a non-loopback address');
      }
    }
    if (!pinned) { await assertSafeMcpTargetResolved(config, { securedMode }); }
    let pack = this.createPack(config, discover, pinned ? config.url : undefined, { ...opts, securedMode });
    try { await pack.connect(); return pack; }
    catch (error) {
      await pack.dispose();
      if (pinned || !isConnectionRefused(error) || config.transport !== 'http') { throw error; }
      let endpoint: string | undefined;
      try {
        endpoint = resolveBuiltinMcpEndpoint(config, deriveProjectId(realpathSync(this.root)), resolveGatewayUrl());
      } catch { throw error; }
      if (!endpoint || endpoint === config.url) { throw error; }
      pack = this.createPack(config, discover, endpoint, opts);
      try { await pack.connect(); return pack; }
      catch (fallbackError) { await pack.dispose(); throw fallbackError; }
    }
  }
  async tools(id: string): Promise<McpDiscovery> {
    await writes.get(this.file);
    const [state, effective] = await Promise.all([this.read(), this.list()]);
    const config = effective.find(s => s.id === id);
    const cached = state.discoveries?.[id];
    if (!config || !cached || cached.config !== JSON.stringify(config)) { throw new Error('Test the server to discover its tools first'); }
    return cached.discovery;
  }
  async activePacks(opts?: PackOptions): Promise<MCPToolPack[]> {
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
