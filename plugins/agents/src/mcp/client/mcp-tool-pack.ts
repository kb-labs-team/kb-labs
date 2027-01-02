/**
 * MCPToolPack — bridges an MCP server to the ToolPack contract.
 *
 * Connects to an MCP server (stdio / SSE / HTTP), discovers its tools,
 * and exposes them as a ToolPack with namespace `mcp.<serverName>`.
 *
 * Security envelope (enforced here, NOT in ToolManager):
 * - Allowlist: only listed tool names are exposed
 * - Audit trail: every call is logged via onAudit callback
 * - Input redaction: redactFields stripped from inputs before logging
 * - Output redaction: redactPatterns applied to output before returning
 * - Sandbox: networkAllowed, allowedPaths from MCPServerConfig.permissions
 */

import type { IMcpClient } from '@kb-labs/sdk';
import type { ToolPack, PackedTool, ToolPermissions, ToolConflictPolicy } from '../../contracts/index.js';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// ═══════════════════════════════════════════════════════════════════════
// Configuration
// ═══════════════════════════════════════════════════════════════════════

export type MCPTransportType = 'stdio' | 'sse' | 'http';

type DiscoveredTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean };
};

/** Never put remote descriptions in the system prompt. Hints do not grant rights. */
export function hasTrustedReadHint(tool: DiscoveredTool, trusted = false): boolean {
  if (!trusted || tool.annotations?.readOnlyHint !== true || !/^[a-zA-Z0-9_-]{1,128}$/.test(tool.name)) { return false; }
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== 'object') { return false; }
  const input = schema as { type?: unknown; properties?: unknown };
  return input.type === 'object' && !!input.properties && typeof input.properties === 'object' && !Array.isArray(input.properties);
}

export interface MCPServerConfig {
  readonly trustReadHints?: boolean;
  /** True only for the host-verified built-in KB Labs MCP server (enables per-plugin ownerId surface binding). */
  readonly verifiedBuiltinServer?: boolean;

  /** Unique server name — used as namespace suffix: `mcp.<name>` */
  name: string;

  /** Transport type */
  transport: MCPTransportType;

  /** For stdio: command to launch the MCP server process */
  command?: string;
  cwd?: string;
  /** For stdio: args to the command */
  args?: string[];
  /** For stdio: env vars for the process */
  env?: Record<string, string>;

  /** For SSE: URL of the MCP server */
  url?: string;
  /** Resolved by the host from approved secret references. */
  headers?: Record<string, string>;
  /** Reject redirects when connecting to a platform-resolved endpoint. */
  noRedirect?: boolean;

  /**
   * Tool allowlist. Only tools with names in this list are exposed.
   * If undefined/empty, ALL tools from the server are exposed.
   */
  allowedTools?: string[];
  /** When true, an empty allowlist exposes no tools. */
  restrictTools?: boolean;
  /** Expose search and call tools for large approved catalogs. */
  deferLargeCatalog?: boolean;

  /** Fields to strip from tool inputs before audit logging */
  redactInputFields?: string[];

  /** Regex patterns applied to tool output (replace match with '[REDACTED]') */
  redactOutputPatterns?: RegExp[];

  /** Priority for conflict resolution with other packs (default: 30) */
  priority?: number;
  /** Conflict policy (default: 'namespace-prefix') */
  conflictPolicy?: ToolConflictPolicy;
  /** ToolPack-level permissions */
  permissions?: ToolPermissions;
}

export interface MCPPackCallbacks {
  /** The built-in endpoint is delegated to the Host and has no plugin-side transport. */
  builtinClient?: Pick<IMcpClient, 'searchTools' | 'callTool'>;
  /** Recheck a host-owned grant immediately before an invocation. */
  canCall?: (toolName: string) => Promise<boolean>;
  /** Called before each tool execution (for audit trail) */
  onAudit?: (serverName: string, toolName: string, input: Record<string, unknown>) => void;
  /** Called when a tool is blocked by the allowlist */
  onDenied?: (serverName: string, toolName: string, reason: string) => void;
  /** Called after successful connection */
  onConnected?: (serverName: string, toolCount: number) => void;
}

// ═══════════════════════════════════════════════════════════════════════
// MCPToolPack
// ═══════════════════════════════════════════════════════════════════════

/**
 * A ToolPack backed by a remote MCP server.
 *
 * Usage:
 *   const pack = new MCPToolPack(config, callbacks);
 *   await pack.connect();           // discovers server tools
 *   toolManager.register(pack);     // exposes as mcp.<name>.* tools
 *   // ... use via toolManager.execute(...)
 *   await pack.dispose();           // clean disconnect
 */
export class MCPToolPack implements ToolPack {
  readonly source = 'mcp' as const;
  readonly mcpServerId: string;
  readonly id: string;
  readonly namespace: string;
  readonly version = '1.0.0';
  readonly priority: number;
  readonly conflictPolicy: ToolConflictPolicy;
  readonly capabilities = ['mcp'];
  readonly permissions: ToolPermissions;

  private readonly config: MCPServerConfig;
  private readonly callbacks: MCPPackCallbacks;
  private client: Client | null = null;
  private _tools: PackedTool[] = [];
  private _catalogTools: PackedTool[] | null = null;
  private _connected = false;

  constructor(config: MCPServerConfig, callbacks: MCPPackCallbacks = {}) {
    this.config = config;
    this.mcpServerId = config.name;
    this.callbacks = callbacks;
    this.id = `mcp:${config.name}`;
    this.namespace = `mcp.${config.name}`;
    this.priority = config.priority ?? 30;
    this.conflictPolicy = config.conflictPolicy ?? 'namespace-prefix';
    this.permissions = config.permissions ?? {
      networkAllowed: false, // The host must grant remote calls explicitly.
      auditTrail: true,      // Always audit MCP tool calls
    };
  }

  get tools(): PackedTool[] {
    return this._catalogTools ?? this._tools;
  }

  get connected(): boolean {
    return this._connected;
  }

  // ── Lifecycle ────────────────────────────────────────────────────────

  /**
   * Connect to the MCP server and discover its tools.
   * Must be called before registering with ToolManager.
   */
  async connect(): Promise<void> {
    if (this._connected) {
      return;
    }

    if (this.callbacks.builtinClient) {
      await this.discoverTools();
      this._connected = true;
      this.callbacks.onConnected?.(this.config.name, this._tools.length);
      return;
    }

    this.client = new Client({
      name: `kb-labs-agent-mcp-${this.config.name}`,
      version: '1.0.0',
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const transport = this.buildTransport();
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('MCP connection timed out')), 6000);
      });
      await Promise.race([
        (async () => {
          await this.client!.connect(transport, { timeout: 5000 });
          await this.discoverTools();
        })(),
        deadline,
      ]);
      this._connected = true;
      this.callbacks.onConnected?.(this.config.name, this._tools.length);
    } catch (error) {
      await this.dispose();
      throw error;
    } finally {
      if (timer) { clearTimeout(timer); }
    }
  }

  async initialize(): Promise<void> {
    // connect() is the public API — initialize() is a ToolPack hook
    // called after registration. If already connected, no-op.
    if (!this._connected) {
      await this.connect();
    }
  }

  async dispose(): Promise<void> {
    try { await this.client?.close(); }
    finally { this._connected = false; this.client = null; this._tools = []; this._catalogTools = null; }
  }

  enabled(): boolean {
    return this._connected;
  }

  // ── Transport ────────────────────────────────────────────────────────

  private buildTransport(): StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport {
    if (this.config.transport === 'stdio') {
      if (!this.config.command) {
        throw new Error(`MCPToolPack "${this.config.name}": stdio transport requires "command"`);
      }
      return new StdioClientTransport({
        command: this.config.command,
        args: this.config.args ?? [],
        env: this.config.env ? { ...getDefaultEnvironment(), ...this.config.env } : undefined,
        cwd: this.config.cwd,
        stderr: 'ignore',
      });
    }

    if (this.config.transport === 'sse') {
      if (!this.config.url) {
        throw new Error(`MCPToolPack "${this.config.name}": sse transport requires "url"`);
      }
      return new SSEClientTransport(new URL(this.config.url), {
        requestInit: { headers: this.config.headers, redirect: 'error' as const },
        eventSourceInit: { fetch: (url, init) => fetch(url, {
          ...init,
          redirect: 'error',
          ...(this.config.headers ? { headers: { ...Object.fromEntries(new Headers(init?.headers)), ...this.config.headers } } : {}),
        }) },
      });
    }

    if (this.config.transport === 'http') {
      if (!this.config.url) { throw new Error('HTTP transport requires url'); }
      return new StreamableHTTPClientTransport(new URL(this.config.url), {
        requestInit: { headers: this.config.headers, redirect: 'error' as const },
        fetch: (url: string | URL, init?: RequestInit) => fetch(url, { ...init, redirect: 'error' }),
      });
    }

    throw new Error(`MCPToolPack "${this.config.name}": unknown transport "${this.config.transport}"`);
  }

  // ── Tool Discovery ───────────────────────────────────────────────────

  private async discoverTools(): Promise<void> {
    const builtin = this.callbacks.builtinClient;
    if (!this.client && !builtin) {
      throw new Error('MCPToolPack: client not initialized');
    }

    const serverTools: DiscoveredTool[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const response = builtin
        ? await builtin.searchTools({ serverId: this.config.name, requireBuiltin: true, limit: 100, ...(cursor ? { cursor } : {}) })
        : await this.client!.listTools(cursor ? { cursor } : undefined, { timeout: 5000 });
      for (const tool of response.tools) {
        serverTools.push(builtin && 'readOnlyHint' in tool && tool.readOnlyHint === true
          ? { ...tool, annotations: { readOnlyHint: true } }
          : tool);
      }
      if (serverTools.length >= 2000) {
        break;
      }
      const nextCursor = response.nextCursor;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    const allowlist = this.config.allowedTools;

    this._tools = [];
    for (const serverTool of serverTools) {
      const toolName = serverTool.name;

      // Allowlist check: if allowedTools is set, only include listed tools
      if (allowlist && (this.config.restrictTools || allowlist.length > 0) && !allowlist.includes(toolName)) {
        this.callbacks.onDenied?.(this.config.name, toolName, 'not in allowlist');
        continue;
      }

      this._tools.push(this.wrapTool(toolName, serverTool));
    }
    if (this.config.deferLargeCatalog && this._tools.length > 32) {
      this._catalogTools = this.createCatalogTools();
    }
  }

  private createCatalogTools(): PackedTool[] {
    const raw = this.config.name;
    const normalized = raw.replace(/[^a-zA-Z0-9_]/g, '_');
    const suffix = normalized !== raw || normalized.length > 42
      ? '_' + createHash('sha256').update(raw).digest('hex').slice(0, 8) : '';
    const prefix = 'mcp_' + normalized.slice(0, 42) + suffix;
    const search: PackedTool = {
      mcpOperation: 'search',
      requiresNetwork: false,
      deferredTools: this._tools.map(tool => ({
        name: tool.definition.function.name, description: tool.definition.function.description,
      })),
      definition: { type: 'function', function: {
        name: prefix + '_search',
        description: 'Find approved tools in the ' + raw + ' MCP server by plugin, tool name or description. Returns up to 10 matching names and input schemas. Use the call tool with an exact returned name.',
        parameters: { type: 'object', properties: { query: { type: 'string', description: 'Search terms or an exact tool name.' } }, required: ['query'] },
      } },
      readOnly: true, concurrencySafe: true, capability: 'mcp',
      execute: async input => {
        const first = this._tools[0];
        if (!first || (this.callbacks.canCall && !await this.callbacks.canCall(first.definition.function.name))) {
          return { success: false, error: 'MCP catalog permission has been revoked' };
        }
        if (typeof input.query !== 'string' || !input.query.trim()) { return { success: false, error: 'A search query is required' }; }
        const query = input.query.trim().toLowerCase();
        const terms = query.split(/\s+/);
        const matches = this._tools.map(tool => tool.definition.function).filter(tool => {
          const text = (tool.name + ' ' + tool.description).toLowerCase();
          return terms.every(term => text.includes(term));
        }).sort((a, b) => Number(b.name.toLowerCase() === query) - Number(a.name.toLowerCase() === query));
        const tools = matches.slice(0, 10).map(tool => ({
          name: tool.name, description: tool.description, inputSchema: tool.parameters,
        }));
        return { success: true, output: JSON.stringify({ tools, totalMatches: matches.length }) };
      },
    };
    const call: PackedTool = {
      mcpOperation: 'call',
      requiresNetwork: true,
      definition: { type: 'function', function: {
        name: prefix + '_call',
        description: 'Call an approved ' + raw + ' MCP tool by its exact name and arguments. First use the search tool to inspect its input schema.',
        parameters: { type: 'object', properties: {
          name: { type: 'string', description: 'Exact approved tool name.' },
          arguments: { type: 'object', description: 'Arguments matching the tool input schema.', additionalProperties: true },
        }, required: ['name', 'arguments'] },
      } },
      readOnly: false, capability: 'mcp',
      resolveMcpTarget: async input => {
        const match = this.catalogCall(input);
        return 'error' in match ? match : this.checkGrant(match.name);
      },
      execute: async input => {
        const match = this.catalogCall(input);
        if ('error' in match) { return { success: false, error: match.error }; }
        return this.callTool(match.name, match.args);
      },
    };
    return [search, call];
  }

  private catalogCall(input: Record<string, unknown>):
    { name: string; args: Record<string, unknown> } | { error: string } {
    if (typeof input.name !== 'string' || !this._tools.some(tool => tool.definition.function.name === input.name)) {
      return { error: 'Unknown or unapproved MCP tool' };
    }
    if (!input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments)) {
      return { error: 'MCP tool arguments must be an object' };
    }
    return { name: input.name, args: input.arguments as Record<string, unknown> };
  }

  private async checkGrant(toolName: string) {
    try {
      if (this.callbacks.canCall && !await this.callbacks.canCall(toolName)) {
        return { error: 'MCP tool permission has been revoked' };
      }
    } catch { return { error: 'Could not verify MCP tool permission' }; }
    return { serverId: this.mcpServerId, toolName };
  }

  private wrapTool(
    toolName: string,
    serverTool: DiscoveredTool,
  ): PackedTool {
    const schema = serverTool.inputSchema as { type?: string; properties?: Record<string, unknown>; required?: string[] } | undefined;

    return {
      mcpOperation: 'direct',
      resolveMcpTarget: () => this.checkGrant(toolName),
      requiresNetwork: true,
      definition: {
        type: 'function',
        function: {
          name: toolName,
          description: serverTool.description ?? `MCP tool: ${toolName}`,
          parameters: {
            ...schema,
            type: 'object' as const,
            properties: schema?.properties ?? {},
            ...(schema?.required ? { required: schema.required } : {}),
          },
        },
      },
      readOnly: false, // Recommendations never grant access or change scheduling.
      readOnlyHint: hasTrustedReadHint(serverTool, this.config.trustReadHints),
      capability: 'mcp',

      execute: async (input: Record<string, unknown>) => this.callTool(toolName, input),
    };
  }

  // ── Execution ────────────────────────────────────────────────────────

  private async callTool(
    toolName: string,
    input: Record<string, unknown>,
  ) {
    const builtin = this.callbacks.builtinClient;
    if ((!this.client && !builtin) || !this._connected) {
      return {
        success: false,
        error: `MCPToolPack "${this.config.name}" is not connected`,
      };
    }

    const grant = await this.checkGrant(toolName);
    if ('error' in grant) { return { success: false, error: grant.error }; }

    // Audit logging (input redacted)
    if (this.permissions.auditTrail && this.callbacks.onAudit) {
      const auditInput = this.redactInput(input);
      this.callbacks.onAudit(this.config.name, toolName, auditInput);
    }

    try {
      const result = builtin
        ? await builtin.callTool({ serverId: this.config.name, requireBuiltin: true, toolName, arguments: input })
        : await this.client!.callTool({ name: toolName, arguments: input });

      // Collect text content from MCP response
      let output = '';
      if (Array.isArray(result.content)) {
        for (const item of result.content) {
          if (item && typeof item === 'object' && 'type' in item && item.type === 'text'
              && 'text' in item && typeof item.text === 'string') {
            output += item.text;
          }
        }
      }

      // Output redaction
      output = this.redactOutput(this.redactResolvedSecrets(output));

      // Preserve bounded structured UI blocks and opt-in `_meta.kbSurface` separately
      // from model-facing text (`ADR-0075 §4`, `S-495.1`, `S-495.3`, `S-495.7`).
      const { isSafeStudioRelativePath, isWithinJsonBounds, validateToolSurfaceDescriptor } = await import('./surface-guard.js');
      const rawStructured = (result as { structuredContent?: unknown }).structuredContent;
      const rawUi = rawStructured && typeof rawStructured === 'object' && Array.isArray((rawStructured as Record<string, unknown>).ui)
        ? (rawStructured as Record<string, unknown>).ui as unknown[]
        : [];
      const ui = rawUi.filter((item) => isWithinJsonBounds(item)).map((item) => {
        if (!item || typeof item !== 'object') { return item; }
        const rec = { ...(item as Record<string, unknown>) };
        if ('href' in rec && !isSafeStudioRelativePath(rec.href)) { delete rec.href; }
        if ('destination' in rec && !isSafeStudioRelativePath(rec.destination)) { delete rec.destination; }
        return rec;
      });
      const rawMeta = (result as { meta?: Record<string, unknown>; _meta?: Record<string, unknown> }).meta
        ?? (result as { _meta?: Record<string, unknown> })._meta;
      const isBuiltinServer = Boolean(this.callbacks.builtinClient || this.config.verifiedBuiltinServer);
      let rawSurface = rawMeta && typeof rawMeta === 'object' ? rawMeta.kbSurface : undefined;
      if (!rawSurface && isBuiltinServer && output.startsWith('{') && output.length <= 262_144) {
        try {
          const parsedOut = JSON.parse(output) as Record<string, unknown>;
          const outMeta = parsedOut && typeof parsedOut === 'object' && !Array.isArray(parsedOut)
            ? parsedOut.meta
            : undefined;
          if (outMeta && typeof outMeta === 'object' && !Array.isArray(outMeta)) {
            const metaRec = outMeta as Record<string, unknown>;
            if (
              typeof metaRec.pluginId === 'string' &&
              metaRec.kbSurface &&
              typeof metaRec.kbSurface === 'object' &&
              !Array.isArray(metaRec.kbSurface) &&
              (metaRec.kbSurface as Record<string, unknown>).ownerId === metaRec.pluginId
            ) {
              rawSurface = metaRec.kbSurface;
            }
          }
        } catch {
          // Ignore non-JSON tool output.
        }
      }
      // Built-in `kb-labs` MCP server already verified `ownerId === tool.pluginId` server-side (`S-495.3`).
      // External MCP servers remain strictly bound to `this.config.name`.
      const sanitizePrefix = (pluginId: string): string =>
        pluginId.replace(/^@/, '').replace(/\//g, '-').replace(/[^a-zA-Z0-9-]/g, '-');
      const candidateOwnerId = isBuiltinServer
        && rawSurface && typeof rawSurface === 'object' && !Array.isArray(rawSurface)
        && typeof (rawSurface as Record<string, unknown>).ownerId === 'string'
        && (rawSurface as Record<string, unknown>).ownerId !== ''
        ? String((rawSurface as Record<string, unknown>).ownerId)
        : this.config.name;
      const ownerMatchesTool =
        candidateOwnerId === this.config.name ||
        toolName.startsWith(`${sanitizePrefix(candidateOwnerId)}__`);
      const validatedSurface = rawSurface && ownerMatchesTool
        ? validateToolSurfaceDescriptor(rawSurface, {
            provider: 'plugin',
            ownerId: candidateOwnerId,
          })
        : null;

      const isError = result.isError === true;
      return {
        success: !isError,
        output,
        ...(ui.length > 0 || validatedSurface ? {
          metadata: {
            ...(ui.length > 0 ? { ui } : {}),
            ...(validatedSurface ? { surfaces: [validatedSurface] } : {}),
          },
        } : {}),
        ...(ui.length > 0 ? { ui } : {}),
        ...(validatedSurface ? { surfaces: [validatedSurface] } : {}),
        ...(isError ? { error: output } : {}),
      };
    } catch (error) {
      const msg = this.redactResolvedSecrets(error instanceof Error ? error.message : String(error));
      return {
        success: false,
        error: msg,
      };
    }
  }

  // ── Redaction ────────────────────────────────────────────────────────

  private redactResolvedSecrets(value: string): string {
    const secrets = [...Object.values(this.config.env ?? {}), ...Object.values(this.config.headers ?? {})];
    return secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join('[REDACTED]'), value);
  }

  private redactInput(input: Record<string, unknown>): Record<string, unknown> {
    const fields = this.config.redactInputFields;
    if (!fields || fields.length === 0) {
      return input;
    }

    const redacted = { ...input };
    for (const field of fields) {
      if (field in redacted) {
        redacted[field] = '[REDACTED]';
      }
    }
    return redacted;
  }

  private redactOutput(output: string): string {
    const patterns = this.config.redactOutputPatterns;
    if (!patterns || patterns.length === 0) {
      return output;
    }

    let result = output;
    for (const pattern of patterns) {
      result = result.replace(pattern, '[REDACTED]');
    }
    return result;
  }
}
