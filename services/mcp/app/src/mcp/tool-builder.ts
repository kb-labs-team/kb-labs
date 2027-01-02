/**
 * Tool builder — turns plugin manifests into MCP tool descriptors with ZERO
 * hardcoding. Every CLI command declared in a plugin manifest becomes a callable
 * MCP tool, gated by the authorization predicate (Permits) and canonical
 * Tier-1 + Tier-2 Plugin RBAC (`plugin:<id>:access` + `requiredPermissions`).
 */

import { createHash } from 'node:crypto';
import { generateCommandSchema } from '@kb-labs/cli-commands';
import {
  permissionSetAllows,
  pluginAccessPermissionId,
  resolvePluginPermissionId,
} from '@kb-labs/core-contracts';
import {
  getHandlerPermissions,
  getSurfaceRequiredPermissions,
} from '@kb-labs/plugin-contracts';
import type {
  RegistrySnapshot,
  RegistrySnapshotManifestEntry,
  CliCommandDecl,
  PermissionSpec,
  ServiceManifest,
  ServiceCommandRouteDeclaration,
  ServiceCommandInvocationDeclaration,
  RegisteredServiceCommandOperation,
} from '@kb-labs/plugin-contracts';
import type { CommandManifest } from '@kb-labs/cli-commands';
import type { Permits } from './authz.js';
import { workflowRunPage } from './workflow-run-projection.js';

/** A single plugin command exposed as an MCP tool, with everything needed to execute it. */
export interface McpTool {
  /** Namespaced, MCP-safe name: `${pluginId}__${command_path_with_underscores}`. */
  name: string;
  description: string;
  inputSchema: object;
  pluginId: string;
  pluginRoot: string;
  handlerPath: string;
  /** Original whitespace-delimited manifest CLI path for execution context. */
  commandPath: string;
  version: string;
  operationType: string | undefined;
  /** Handler governance permissions (Axis A), propagated to executeCommandV3. */
  permissions: PermissionSpec;
  /** Canonical caller RBAC permissions (Axis B): `[plugin:<id>:access, ...requiredPermissions]`. */
  requiredPermissions?: readonly string[];
}

/** A command that failed to become an MCP tool — malformed manifest, never a fatal error. */
export interface ToolBuildDiagnostic {
  pluginId: string;
  /** decl.id when present, else the raw (possibly missing) path — whatever identifies the command in the manifest. */
  commandId: string;
  error: string;
}

export interface McpToolOrigin {
  readonly ownerId: string;
  readonly commandPath: string;
}

/** Thrown deterministically when two distinct declarations normalize to the same MCP tool name (`S-403.8`). */
export class McpToolCollisionError extends Error {
  readonly code = 'KB_PLUGIN_CONTRACT_VIOLATION' as const;
  readonly toolName: string;
  readonly first: McpToolOrigin;
  readonly second: McpToolOrigin;

  constructor(toolName: string, first: McpToolOrigin, second: McpToolOrigin) {
    super(
      `MCP tool name collision on "${toolName}": (${first.ownerId}, "${first.commandPath}") conflicts with (${second.ownerId}, "${second.commandPath}").`,
    );
    this.name = 'McpToolCollisionError';
    this.toolName = toolName;
    this.first = first;
    this.second = second;
  }
}

/**
 * Hard character budget for emitted MCP tool names so external runners that
 * prepend `mcp_<slot>_` or `mcp__<slot>__` with a compact `kb-<hash6>` slot
 * remain strictly within the 64-character LLM tool-name API ceiling.
 */
export const MAX_MCP_TOOL_NAME_LENGTH = 48;

/**
 * Make a plugin ID safe for use in MCP tool names.
 * Strips the leading `@` from scoped npm packages and replaces `/` with `-`.
 * Example: "@kb-labs/commit" → "kb-labs-commit", "my-plugin" → "my-plugin".
 * Case is preserved because plugin IDs like "pluginA" are valid non-scoped names.
 */
function sanitizePluginId(pluginId: string): string {
  return pluginId
    .replace(/^@/, '')              // strip leading @
    .replace(/\//g, '-')            // replace / with -
    .replace(/[^a-zA-Z0-9-]/g, '-'); // replace any other unsafe chars
}

function sanitizeCommandSegment(commandPath: string): string {
  return commandPath
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Build a collision-safe, budget-bounded MCP tool name (`^[a-zA-Z0-9_-]{1,48}$`).
 * Preserves `{sanitizedPluginId}__{sanitizedCommandPath}` whenever it fits
 * within `MAX_MCP_TOOL_NAME_LENGTH`; otherwise compacts deterministically:
 *  1. Strip leading `kb-labs-` scope prefix.
 *  2. Strip duplicate leading command segment matching the plugin's trailing segment.
 *  3. Truncate to 41 chars (trimming trailing `_-`) + `_` + 6-hex SHA-256 of canonical name.
 */
export function mcpToolName(pluginId: string, commandPath: string): string {
  const sanitizedPlugin = sanitizePluginId(pluginId);
  const sanitizedCommand = sanitizeCommandSegment(commandPath);
  const fullName = `${sanitizedPlugin}__${sanitizedCommand}`;
  if (fullName.length <= MAX_MCP_TOOL_NAME_LENGTH) {
    return fullName;
  }

  const shortPlugin = sanitizedPlugin.replace(/^kb-labs-/, '');
  let candidate = `${shortPlugin}__${sanitizedCommand}`;
  if (candidate.length <= MAX_MCP_TOOL_NAME_LENGTH) {
    return candidate;
  }

  const lastSegment = shortPlugin.split('-').at(-1);
  if (lastSegment && sanitizedCommand.startsWith(`${lastSegment}_`)) {
    const dedupedCommand = sanitizedCommand.slice(lastSegment.length + 1);
    if (dedupedCommand.length > 0) {
      candidate = `${shortPlugin}__${dedupedCommand}`;
      if (candidate.length <= MAX_MCP_TOOL_NAME_LENGTH) {
        return candidate;
      }
    }
  }

  const hash6 = createHash('sha256').update(fullName, 'utf8').digest('hex').slice(0, 6);
  const prefix = candidate.slice(0, MAX_MCP_TOOL_NAME_LENGTH - 7).replace(/[_-]+$/, '');
  return `${prefix}_${hash6}`;
}

/**
 * Adapt a manifest CLI command declaration into the CommandManifest shape that
 * generateCommandSchema consumes. Only the fields the schema generator reads are
 * meaningful here; loader is intentionally absent (schema generation never runs it).
 */
function toCommandManifest(
  decl: CliCommandDecl,
  entry: RegistrySnapshotManifestEntry,
): CommandManifest {
  const segments = decl.path.trim().split(/\s+/).filter(Boolean);
  return {
    manifestVersion: '1.0',
    segments,
    id: segments[segments.length - 1] ?? '',
    group: segments[0] ?? '',
    subgroup: segments.length >= 3 ? segments[1] : undefined,
    describe: decl.describe ?? '',
    longDescription: decl.longDescription,
    aliases: decl.aliases,
    category: decl.category,
    flags: decl.flags,
    examples: decl.examples,
    operationType: decl.operationType,
    package: entry.pluginId,
    v3Manifest: entry.manifest,
    pkgRoot: entry.pluginRoot,
  };
}

function buildCanonicalRequiredPermissions(pluginId: string, decl: CliCommandDecl): readonly string[] {
  const required: string[] = [pluginAccessPermissionId(pluginId)];
  for (const rawPerm of getSurfaceRequiredPermissions(decl)) {
    const canonical = resolvePluginPermissionId(pluginId, rawPerm);
    if (!required.includes(canonical)) {
      required.push(canonical);
    }
  }
  return Object.freeze(required);
}

/**
 * Build one MCP tool from a command declaration. Throws if the declaration
 * doesn't conform to CliCommandDecl (e.g. missing `path` — seen from manifests
 * scaffolded against an older/wrong shape). Callers decide what to do with a
 * throw; this function never partially mutates shared state.
 */
function buildTool(entry: RegistrySnapshotManifestEntry, decl: CliCommandDecl): McpTool {
  if (typeof decl.path !== 'string' || decl.path.trim().length === 0) {
    throw new Error(
      `command "${(decl as { id?: string }).id ?? '(unknown)'}" in plugin "${entry.pluginId}" has no "path" field — skipping`,
    );
  }
  return {
    name: mcpToolName(entry.pluginId, decl.path),
    description: decl.describe,
    inputSchema: generateCommandSchema(toCommandManifest(decl, entry)),
    pluginId: entry.pluginId,
    pluginRoot: entry.pluginRoot,
    handlerPath: decl.handler,
    commandPath: decl.path.trim().replace(/\s+/g, ' '),
    version: entry.manifest.version ?? '0.0.0',
    operationType: decl.operationType,
    permissions: getHandlerPermissions(entry.manifest, 'cli', decl.path),
    requiredPermissions: buildCanonicalRequiredPermissions(entry.pluginId, decl),
  };
}

export interface McpServiceTool {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, { type: 'string' | 'boolean' | 'number' | 'array'; minLength?: number }>;
    required: string[];
    additionalProperties: false;
  };
  serviceId: string;
  /** Internal API prefix restored by the host transport, never supplied by an operation. */
  servicePathPrefix: string;
  route: ServiceCommandRouteDeclaration;
  invocation?: ServiceCommandInvocationDeclaration;
}

/**
 * Reject duplicate or colliding normalized MCP tool names across all declared plugin
 * (and optional service) commands (`S-403.8`).
 */
export function assertNoMcpToolCollisions(
  snapshot: Pick<RegistrySnapshot, 'manifests'>,
  serviceTools: readonly Pick<McpServiceTool, 'name' | 'serviceId'>[] = [],
): void {
  const seen = new Map<string, McpToolOrigin>();

  for (const serviceTool of serviceTools) {
    const origin: McpToolOrigin = {
      ownerId: `service:${serviceTool.serviceId}`,
      commandPath: serviceTool.name,
    };
    const existing = seen.get(serviceTool.name);
    if (existing) {
      throw new McpToolCollisionError(serviceTool.name, existing, origin);
    }
    seen.set(serviceTool.name, origin);
  }

  for (const entry of snapshot.manifests) {
    for (const decl of entry.manifest.cli?.commands ?? []) {
      if (typeof decl.path !== 'string' || decl.path.trim().length === 0) {
        continue;
      }
      const toolName = mcpToolName(entry.pluginId, decl.path);
      const origin: McpToolOrigin = {
        ownerId: entry.pluginId,
        commandPath: decl.path,
      };
      const existing = seen.get(toolName);
      if (existing) {
        throw new McpToolCollisionError(toolName, existing, origin);
      }
      seen.set(toolName, origin);
    }
  }
}

/** Build all valid plugin MCP tools without caller filtering (still rejecting name collisions). */
export function buildAllTools(snapshot: Pick<RegistrySnapshot, 'manifests'>): McpTool[] {
  assertNoMcpToolCollisions(snapshot);
  const tools: McpTool[] = [];
  for (const entry of snapshot.manifests) {
    for (const decl of entry.manifest.cli?.commands ?? []) {
      try {
        tools.push(buildTool(entry, decl));
      } catch {
        // Malformed commands are reported by validateManifests().
      }
    }
  }
  return tools;
}

/** Derive project service tools from the enabled service manifests. */
export function buildServiceTools(manifests: readonly ServiceManifest[]): McpServiceTool[] {
  const seen = new Map<string, McpToolOrigin>();
  return manifests.flatMap((manifest) => (manifest.commands ?? []).flatMap((command) => {
    if (command.kind === 'local') {return [];}
    const toolName = mcpToolName(manifest.id, command.name);
    const origin: McpToolOrigin = { ownerId: `service:${manifest.id}`, commandPath: command.name };
    const existing = seen.get(toolName);
    if (existing) {
      throw new McpToolCollisionError(toolName, existing, origin);
    }
    seen.set(toolName, origin);

    const properties = Object.fromEntries(
      Object.entries(command.flags).map(([key, flag]) => [key, { type: flag.type }]),
    ) as Record<string, { type: 'string' | 'boolean' | 'number' | 'array' }>;
    const required = new Set(
      Object.entries(command.flags).filter(([, flag]) => flag.required).map(([key]) => key),
    );
    for (const match of command.route.path.matchAll(/\{([^}]+)\}/g)) {
      const name = match[1];
      if (!name) {continue;}
      properties[name] = properties[name] ?? { type: 'string' };
      required.add(name);
    }
    const invocationProperties = command.invocation
      ? Object.fromEntries(command.invocation.inputs.map((input) => [input.name, {
        type: input.type,
        ...(input.type === 'string' && input.required ? { minLength: 1 } : {}),
      }]))
      : properties;
    const invocationRequired = command.invocation
      ? command.invocation.inputs.filter((input) => input.required).map((input) => input.name)
      : [...required];
    const serviceId = manifest.projectApi?.serviceId ?? manifest.id;
    const compact = !command.invocation && workflowRunPage({ name: toolName, serviceId, route: command.route });
    const evidence = compact === 'runs'
      ? 'IDs, status, inputs, start/finish timestamps and failed steps'
      : 'Exact output lines, step names, streams and exit codes';
    if (compact) {properties.full = { type: 'boolean' };}
    return [{
      name: toolName,
      description: compact ? `${command.description}. ${evidence} by default. Use full only for omitted records or additional metadata.` : command.description,
      inputSchema: {
        type: 'object',
        properties: invocationProperties,
        required: invocationRequired,
        additionalProperties: false,
      },
      serviceId,
      servicePathPrefix: manifest.projectApi?.rewritePrefix === '/' ? '' : manifest.projectApi?.rewritePrefix ?? '',
      route: command.route,
      invocation: command.invocation,
    }];
  }));
}

/** Fail startup when trusted operation registrations diverge from declared commands. */
export function validateServiceOperations(
  manifests: readonly ServiceManifest[],
  operations: readonly RegisteredServiceCommandOperation[],
): void {
  const declared = new Set<string>();
  for (const manifest of manifests) {
    const serviceId = manifest.projectApi?.serviceId ?? manifest.id;
    for (const command of manifest.commands ?? []) {
      if (command.kind !== 'local' && command.invocation) {
        declared.add(`${serviceId}:${command.invocation.operationId}`);
      }
    }
  }
  const registered = new Set<string>();
  for (const operation of operations) {
    const key = `${operation.serviceId}:${operation.operationId}`;
    if (registered.has(key)) {throw new Error(`Duplicate trusted service operation registration: ${key}.`);}
    registered.add(key);
    if (!declared.has(key)) {throw new Error(`Trusted service operation is not declared by an enabled service manifest: ${key}.`);}
  }
  for (const key of declared) {
    if (!registered.has(key)) {throw new Error(`Declared service operation has no trusted registration: ${key}.`);}
  }
}

/** Tools requesting aggregate reads require the caller's analytics grant. */
export function canUseAnalyticsTool(tool: Pick<McpTool, 'permissions'>, grants: readonly string[] = []): boolean {
  return !tool.permissions.platform?.analyticsRead || grants.includes('*') || grants.includes('analytics:read');
}

/**
 * Evaluate Tier-1 (`plugin:<id>:access`) + Tier-2 (`tool.requiredPermissions`) against `callerPermissions`.
 */
export function checkToolPluginPermissions(
  tool: Pick<McpTool, 'pluginId' | 'requiredPermissions'>,
  callerPermissions: readonly string[] = [],
  enforcePluginRbac = false,
): { allowed: true } | { allowed: false; missingPermission: string } {
  const tier1Access = pluginAccessPermissionId(tool.pluginId);
  const declaredList =
    tool.requiredPermissions && tool.requiredPermissions.length > 0
      ? tool.requiredPermissions
      : enforcePluginRbac
        ? [tier1Access]
        : [];

  for (const requiredPerm of declaredList) {
    if (!enforcePluginRbac && requiredPerm === tier1Access) {
      continue;
    }
    if (!permissionSetAllows(callerPermissions, requiredPerm, tool.pluginId)) {
      const canonical = resolvePluginPermissionId(tool.pluginId, requiredPerm);
      return { allowed: false, missingPermission: canonical };
    }
  }
  return { allowed: true };
}

export interface FilterToolsRbacOptions {
  readonly callerPermissions?: readonly string[];
  readonly enforcePluginRbac?: boolean;
}

/**
 * Project a registry snapshot down to the MCP tools the identity may use.
 * Rejects normalized MCP tool name collisions deterministically (`S-403.8`).
 */
export function filterTools(
  snapshot: Pick<RegistrySnapshot, 'manifests'>,
  permits: Permits,
  rbac?: FilterToolsRbacOptions,
): McpTool[] {
  assertNoMcpToolCollisions(snapshot);

  const tools: McpTool[] = [];
  const shouldCheckRbac =
    Boolean(rbac?.enforcePluginRbac) || rbac?.callerPermissions !== undefined;

  for (const entry of snapshot.manifests) {
    for (const decl of entry.manifest.cli?.commands ?? []) {
      if (!permits(decl.operationType, entry.pluginId)) {
        continue;
      }
      let built: McpTool;
      try {
        built = buildTool(entry, decl);
      } catch {
        // Recorded by validateManifests() at startup — skip silently here.
        continue;
      }
      if (shouldCheckRbac) {
        const rbacCheck = checkToolPluginPermissions(
          built,
          rbac?.callerPermissions ?? [],
          Boolean(rbac?.enforcePluginRbac),
        );
        if (!rbacCheck.allowed) {
          continue;
        }
      }
      tools.push(built);
    }
  }
  return tools;
}

/**
 * Structural validation of every declared command in the snapshot, independent
 * of any identity's permissions.
 */
export function validateManifests(
  snapshot: Pick<RegistrySnapshot, 'manifests'>,
): ToolBuildDiagnostic[] {
  const diagnostics: ToolBuildDiagnostic[] = [];
  for (const entry of snapshot.manifests) {
    for (const decl of entry.manifest.cli?.commands ?? []) {
      try {
        buildTool(entry, decl);
      } catch (error) {
        diagnostics.push({
          pluginId: entry.pluginId,
          commandId: (decl as { id?: string }).id ?? decl.path ?? '(unknown)',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return diagnostics;
}
