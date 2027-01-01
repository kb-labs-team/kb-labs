import { isToolPermittedByAccessProfile } from './access-profile.js';
import { capabilityFilter, CORE_CAPABILITIES, type ToolLimits } from '../../tools/capabilities.js';
import type { McpTarget, ToolRunScope } from '../../contracts/tool-pack.js';
/**
 * ToolManager — single enforcement layer for tool registration and execution.
 *
 * Responsibilities:
 * 1. Register ToolPacks with namespace assignment and conflict resolution
 * 2. Resolve tool names (short or qualified) to the correct packed tool
 * 3. Enforce permissions (allowedPaths, deniedCommands, networkAllowed)
 * 4. Audit trail logging (when auditTrail: true)
 * 5. Delegate execution to the packed tool
 *
 * Tools and packs do NOT check permissions themselves — ToolManager does.
 */

import type {
  ToolPack,
  PackedTool,
  ResolvedTool,
  ToolFilter,
  ToolDefinition,
  ToolResult,
} from '../../contracts/index.js';

/**
 * audit: F-PL-02 — Canonical Tier-2 RBAC permissions matching `ManifestV3.rbac.permissions`
 * in `plugins/agents/src/manifest.ts`.
 */
export const AGENTS_PLUGIN_RBAC_PERMISSIONS = {
  SHELL_EXEC: 'plugin:@kb-labs/agents:shell-exec',
  FS_WRITE: 'plugin:@kb-labs/agents:fs-write',
  MCP_MANAGE: 'plugin:@kb-labs/agents:mcp-manage',
} as const;

export const TOOL_REQUIRED_RBAC_PERMISSIONS: Readonly<Record<string, string>> = {
  shell_exec: AGENTS_PLUGIN_RBAC_PERMISSIONS.SHELL_EXEC,
  fs_write: AGENTS_PLUGIN_RBAC_PERMISSIONS.FS_WRITE,
  fs_patch: AGENTS_PLUGIN_RBAC_PERMISSIONS.FS_WRITE,
  fs_replace: AGENTS_PLUGIN_RBAC_PERMISSIONS.FS_WRITE,
  mass_replace: AGENTS_PLUGIN_RBAC_PERMISSIONS.FS_WRITE,
  mcp_add: AGENTS_PLUGIN_RBAC_PERMISSIONS.MCP_MANAGE,
  mcp_update: AGENTS_PLUGIN_RBAC_PERMISSIONS.MCP_MANAGE,
  mcp_remove: AGENTS_PLUGIN_RBAC_PERMISSIONS.MCP_MANAGE,
  plugin_propose_enable: AGENTS_PLUGIN_RBAC_PERMISSIONS.MCP_MANAGE,
};

export function resolveRequiredToolRbacPermission(
  tool: Pick<ResolvedTool, 'shortName' | 'capability' | 'readOnly'>,
): string | undefined {
  const direct = TOOL_REQUIRED_RBAC_PERMISSIONS[tool.shortName];
  if (direct) {
    return direct;
  }
  if (tool.readOnly) {
    return undefined;
  }
  if (tool.capability === 'shell') {
    return AGENTS_PLUGIN_RBAC_PERMISSIONS.SHELL_EXEC;
  }
  if (tool.capability === 'mcp_settings') {
    return AGENTS_PLUGIN_RBAC_PERMISSIONS.MCP_MANAGE;
  }
  return undefined;
}

export interface ToolRbacContext {
  readonly permissions: ReadonlySet<string> | readonly string[];
}

export interface ToolManagerOptions {
  /** Called before each tool execution when pack has auditTrail: true */
  onAudit?: (toolName: string, packId: string, input: Record<string, unknown>) => void;
  /** Enforce execution authority after pack restrictions and before the tool runs. */
  authorize?: (tool: ResolvedTool, input: Record<string, unknown>, mcpTarget?: McpTarget) => Promise<{
    allowed: boolean;
    reason: string;
    directExec?: readonly import('./safe-commands.js').DirectCommandSegment[];
  }>;
  /** Invoked after a successful built-in tool execution (used for manifest invalidation). */
  onToolExecuted?: (tool: ResolvedTool, input: Record<string, unknown>, result: ToolResult) => Promise<void> | void;
  /**
   * Active caller RBAC permission context (`ManifestV3.rbac`).
   * When provided, privileged tools require the matching declared Tier-2 permission
   * (or wildcard `*`). When omitted, non-RBAC local/CLI behavior is preserved.
   */
  rbac?: ToolRbacContext;
  /** Called on registration errors (for logging) */
  onError?: (message: string) => void;
}

export class ToolManager {
  private readonly packs = new Map<string, ToolPack>();
  private readonly resolvedTools = new Map<string, ResolvedTool>();
  private readonly options: ToolManagerOptions;

  constructor(options: ToolManagerOptions = {}) {
    this.options = options;
  }

  // ── Registration ───────────────────────────────────────────────

  /**
   * Register a ToolPack. Handles namespace assignment and conflict resolution.
   * @throws If conflictPolicy is 'error' and a name collision occurs
   */
  register(pack: ToolPack): void {
    if (pack.enabled && !pack.enabled()) {
      return; // Pack is disabled, skip
    }

    if (this.packs.has(pack.id)) {
      throw new Error(`ToolPack "${pack.id}" is already registered`);
    }

    this.packs.set(pack.id, pack);
    this.registerTools(pack);
  }

  private registerTools(pack: ToolPack): void {
    for (const tool of pack.tools) {
      const shortName = tool.definition.function.name;
      if ([...this.resolvedTools.values()].some(existing => existing.packId === pack.id && existing.shortName === shortName)) {
        continue;
      }
      const qualifiedName = `${pack.namespace}.${shortName}`;

      const existing = this.resolvedTools.get(shortName);

      if (existing) {
        this.resolveConflict(pack, tool, shortName, qualifiedName, existing);
      } else {
        // No conflict — register with short name
        this.resolvedTools.set(shortName, this.createResolved(pack, tool, shortName));
      }
    }
  }

  private resolveConflict(
    pack: ToolPack,
    tool: PackedTool,
    shortName: string,
    qualifiedName: string,
    existing: ResolvedTool,
  ): void {
    const existingPack = this.packs.get(existing.packId)!;

    // Both packs must agree on conflict policy (use the stricter one)
    const effectivePolicy =
      pack.conflictPolicy === 'error' || existingPack.conflictPolicy === 'error'
        ? 'error'
        : pack.conflictPolicy === 'namespace-prefix' || existingPack.conflictPolicy === 'namespace-prefix'
          ? 'namespace-prefix'
          : 'override';

    switch (effectivePolicy) {
      case 'error':
        throw new Error(
          `Tool name conflict: "${shortName}" exists in pack "${existing.packId}" ` +
          `and pack "${pack.id}". Both use conflictPolicy 'error'.`,
        );

      case 'namespace-prefix': {
        // Move existing to qualified name if not already
        if (existing.qualifiedName === shortName) {
          this.resolvedTools.delete(shortName);
          const existingQualified = `${existing.namespace}.${shortName}`;
          this.resolvedTools.set(
            existingQualified,
            this.createResolved(existingPack, this.findPackedTool(existingPack, shortName)!, existingQualified),
          );
        }
        // Register new with qualified name
        this.resolvedTools.set(qualifiedName, this.createResolved(pack, tool, qualifiedName));
        break;
      }

      case 'override': {
        // Higher priority wins
        const existingPackPriority = this.packs.get(existing.packId)?.priority ?? 0;
        if (pack.priority > existingPackPriority) {
          this.resolvedTools.set(shortName, this.createResolved(pack, tool, shortName));
        }
        // else: existing stays
        break;
      }
    }
  }

  private findPackedTool(pack: ToolPack, shortName: string): PackedTool | undefined {
    return pack.tools.find((t) => t.definition.function.name === shortName);
  }

  private createResolved(pack: ToolPack, tool: PackedTool, qualifiedName: string): ResolvedTool {
    const shortName = tool.definition.function.name;

    // Create a definition with the qualified name
    const definition: ToolDefinition = qualifiedName === shortName
      ? tool.definition
      : {
          ...tool.definition,
          function: {
            ...tool.definition.function,
            name: qualifiedName,
          },
        };

    return {
      qualifiedName,
      shortName,
      packId: pack.id,
      source: pack.source,
      ...(pack.source === 'mcp' && pack.mcpServerId ? {
        mcpServerId: pack.mcpServerId,
        mcpOperation: tool.mcpOperation,
        resolveMcpTarget: tool.resolveMcpTarget,
      } : {}),
      namespace: pack.namespace,
      definition,
      readOnly: tool.readOnly ?? false,
      concurrencySafe: tool.concurrencySafe ?? false,
      requiresNetwork: tool.requiresNetwork,
      capability: tool.capability,
      verification: tool.verification,
      readOnlyHint: tool.readOnlyHint,
      deferredTools: tool.deferredTools,
      execute: (input, scope) => scope ? tool.execute(input, scope) : tool.execute(input),
    };
  }

  // ── Queries ────────────────────────────────────────────────────

  /**
   * Get all tool definitions matching the filter. Used to build the LLM tool list.
   */
  getDefinitions(filter?: ToolFilter): ToolDefinition[] {
    return this.getTools(filter).map((t) => t.definition);
  }

  /**
   * Get resolved tools matching the filter.
   */
  getTools(filter?: ToolFilter): ResolvedTool[] {
    let tools = [...this.resolvedTools.values()];

    if (filter?.readOnly) {
      tools = tools.filter((t) => t.readOnly);
    }
    if (filter?.capability) {
      tools = tools.filter((t) => t.capability === filter.capability);
    }
    if (filter?.namespace) {
      tools = tools.filter((t) => t.namespace === filter.namespace);
    }

    return tools;
  }

  /**
   * Get a single tool by name (short or qualified).
   */
  getTool(name: string): ResolvedTool | undefined {
    return this.resolvedTools.get(name);
  }

  /**
   * Get sorted list of tool names.
   */
  getToolNames(): string[] {
    return [...this.resolvedTools.keys()].sort();
  }

  /**
   * Check if a tool exists.
   */
  hasTool(name: string): boolean {
    return this.resolvedTools.has(name);
  }

  /**
   * Get all registered pack IDs.
   */
  getPackIds(): string[] {
    return [...this.packs.keys()];
  }

  /** Only the registered pack can identify a direct and a catalog route
   * as the same operation. Arguments supplied to an unrelated tool carry
   * no authority, even when they have the shape of an MCP request. */
  operationIdentity(name: string, input: Record<string, unknown>): readonly unknown[] {
    const tool = this.resolvedTools.get(name);
    if (tool?.source === 'mcp' && tool.mcpServerId) {
      const server = ['mcp', tool.packId, tool.mcpServerId];
      if (tool.mcpOperation === 'direct') { return [...server, tool.shortName, input]; }
      if (tool.mcpOperation === 'call' && typeof input.name === 'string' &&
          input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)) {
        return [...server, input.name, input.arguments];
      }
    }
    return ['tool', name, input];
  }

  // ── Execution ──────────────────────────────────────────────────

  /**
   * Execute a tool by name. This is the SINGLE enforcement layer:
   * 1. Resolve name → find tool
   * 2. Permission check (allowedPaths, deniedCommands, networkAllowed)
   * 3. Audit trail (if enabled)
   * 4. Delegate to pack executor
   */
  async execute(name: string, input: Record<string, unknown>, scope?: ToolRunScope): Promise<ToolResult> {
    const tool = this.resolvedTools.get(name);
    if (!tool) {
      return {
        success: false,
        error: `Tool "${name}" not found. Available: ${this.getToolNames().join(', ')}`,
      };
    }

    const pack = this.packs.get(tool.packId);
    if (!pack) {
      return {
        success: false,
        error: `Pack "${tool.packId}" not found for tool "${name}"`,
      };
    }

    // Permission check
    const permissionError = this.checkPermissions(pack, tool, input);
    if (permissionError) {
      return { ...permissionError, metadata: { policyDenied: true } };
    }

    // audit: F-PL-02 — enforce declared Tier-2 RBAC permissions when RBAC context is active.
    const rbacError = this.checkRbacPermissions(tool);
    if (rbacError) {
      return rbacError;
    }

    let directExec: readonly import('./safe-commands.js').DirectCommandSegment[] | undefined;
    if (this.options.authorize) {
      const target = await tool.resolveMcpTarget?.(input);
      if (target && 'error' in target) {
        return { success: false, error: target.error, metadata: { policyDenied: true } };
      }
      const decision = await this.options.authorize(tool, input, target);
      if (!decision.allowed) {
        return { success: false, error: 'Tool policy: ' + decision.reason, metadata: { policyDenied: true } };
      }
      directExec = decision.directExec;
      const recheck = this.checkPermissions(pack, tool, input);
      if (recheck) { return { ...recheck, metadata: { policyDenied: true } }; }
      const rbacRecheck = this.checkRbacPermissions(tool);
      if (rbacRecheck) { return rbacRecheck; }
    }

    // Audit trail
    if (pack.permissions?.auditTrail) {
      this.options.onAudit?.(name, pack.id, input);
    }

    // Delegate
    const effectiveScope: ToolRunScope | undefined = directExec && tool.packId === 'core' && tool.source !== 'mcp'
      ? { task: scope?.task ?? '', writeRevisions: scope?.writeRevisions ?? new Map(), directExec }
      : scope;
    const result = effectiveScope && tool.packId === 'core' && tool.source !== 'mcp'
      ? await tool.execute(input, effectiveScope)
      : await tool.execute(input);
    let postHookFailed = false;
    if (this.options.onToolExecuted) {
      try {
        await this.options.onToolExecuted(tool, input, result);
      } catch {
        postHookFailed = true;
      }
    }
    const finalResult = postHookFailed
      ? { ...result, metadata: { ...result.metadata, postHookFailed: true } }
      : result;
    if (!finalResult.success && tool.source === 'mcp' && tool.mcpOperation !== 'search') {
      return { ...finalResult, metadata: { ...finalResult.metadata, mcpFailed: true } };
    }
    return tool.mcpOperation === 'search'
      ? { ...finalResult, metadata: { ...finalResult.metadata, discoveryOnly: true } }
      : finalResult;
  }

  /** Use the same caller policy before advertising a schema and at dispatch. */
  discoveryDenial(tool: ResolvedTool): string | undefined {
    const pack = this.packs.get(tool.packId);
    if (!pack) { return 'Tool pack unavailable'; }
    return this.checkPermissions(pack, tool, {})?.error ?? this.checkRbacPermissions(tool)?.error;
  }

  private checkRbacPermissions(tool: ResolvedTool): ToolResult | null {
    const rbac = this.options.rbac;
    if (!rbac) {
      return null;
    }
    const required = resolveRequiredToolRbacPermission(tool);
    if (!required) {
      return null;
    }
    const permissionSet = new Set(rbac.permissions);
    const hasPermission = permissionSet.has('*') || permissionSet.has(required);
    if (hasPermission) {
      return null;
    }
    return {
      success: false,
      error: `Permission denied: tool "${tool.shortName}" requires RBAC permission "${required}"`,
      errorDetails: {
        code: 'RBAC_DENIED',
        message: `Missing required RBAC permission "${required}"`,
        retryable: false,
      },
    };
  }

  private checkPermissions(
    pack: ToolPack,
    tool: ResolvedTool,
    input: Record<string, unknown>,
  ): ToolResult | null {
    const perms = pack.permissions;
    if (!perms) {return null;}

    // Check denied commands (for shell tools)
    if (perms.deniedCommands && perms.deniedCommands.length > 0) {
      const command = typeof input.command === 'string' ? input.command : '';
      for (const denied of perms.deniedCommands) {
        if (command.startsWith(denied)) {
          return {
            success: false,
            error: `Permission denied: command "${denied}" is blocked for pack "${pack.id}"`,
            errorDetails: {
              code: 'PERMISSION_DENIED',
              message: `Command "${denied}" is in the deny list`,
              retryable: false,
            },
          };
        }
      }
    }

    // Check allowed paths (for filesystem tools)
    if (perms.allowedPaths && perms.allowedPaths.length > 0) {
      const path = typeof input.path === 'string' ? input.path : undefined;
      if (path) {
        const allowed = perms.allowedPaths.some((pattern) =>
          path.startsWith(pattern) || pattern === '*',
        );
        if (!allowed) {
          return {
            success: false,
            error: `Permission denied: path "${path}" is not in allowed paths for pack "${pack.id}"`,
            errorDetails: {
              code: 'PATH_DENIED',
              message: `Path "${path}" outside allowed paths`,
              retryable: false,
            },
          };
        }
      }
    }

    if (perms.networkAllowed === false && tool.requiresNetwork !== false) {
      return {
        success: false,
        error: `Permission denied: pack "${pack.id}" permits only declared local operations`,
        errorDetails: {
          code: 'NETWORK_DENIED',
          message: 'Network access is not allowed',
          retryable: false,
        },
      };
    }

    return null;
  }

  // ── Filtering ─────────────────────────────────────────────────

  /** Filter actual registrations, including late packs and qualified names. */
  applyAllowlist(allowedTools?: string[], policy?: ToolLimits): void {
    const names = allowedTools && new Set(allowedTools);
    const permits = capabilityFilter(policy);
    for (const [name, tool] of this.resolvedTools) {
      const capability = tool.source === 'mcp' ? 'mcp' : tool.packId === 'core'
        ? CORE_CAPABILITIES[tool.shortName] ?? tool.capability : tool.capability;
      const readOnlyDenied = policy?.access === 'read-only' && !isToolPermittedByAccessProfile('read-only', {
        name: tool.shortName, capability: tool.capability, readOnly: tool.readOnly, isMcp: tool.source === 'mcp',
      }).allowed;
      if (readOnlyDenied || (names && !names.has(tool.shortName)) || !permits(capability)) {
        this.resolvedTools.delete(name);
      }
    }
  }

  // ── Lifecycle ──────────────────────────────────────────────────

  /**
   * Initialize all registered packs.
   */
  async initializeAll(): Promise<void> {
    for (const pack of this.packs.values()) {
      if (pack.initialize) {
        await pack.initialize();
        // MCP and other dynamic packs discover their tools during initialization.
        this.registerTools(pack);
      }
    }
  }

  /**
   * Dispose all registered packs.
   */
  async disposeAll(): Promise<void> {
    for (const pack of this.packs.values()) {
      if (pack.dispose) {
        await pack.dispose();
      }
    }
  }
}
