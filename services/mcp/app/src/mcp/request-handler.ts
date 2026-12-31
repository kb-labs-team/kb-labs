/**
 * Request handler logic for the MCP endpoint, extracted from the Fastify/MCP-SDK
 * shell so every authorization and caching branch is unit-testable without
 * spinning up an HTTP server or a transport.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createCatalogErrorEnvelope, type CatalogErrorRequest, type ICache, type IAnalytics, type ILogger } from '@kb-labs/core-platform';
import type { ErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import { createUxFailureResult, createUxSuccessResult } from '@kb-labs/core-platform/ux-result';
import type { IEntityRegistry, PluginCallerDescriptor, UIOutput } from '@kb-labs/plugin-contracts';
import {
  canUseAnalyticsTool,
  checkToolPluginPermissions,
  filterTools,
  type McpTool,
} from './tool-builder.js';
import { callTool, type PlatformResolver } from './tool-router.js';
import { actionForOperation, type Permits } from './authz.js';
import type { McpObservabilityCollector } from '../observability/collector.js';

/** How long a per-identity tool listing stays cached. */
export const TOOLS_CACHE_TTL_MS = 60_000;

/** Build a successful MCP tool result with shared machine data and readable text. */
export function mcpToolSuccess(data: string, ui: UIOutput[] = []): CallToolResult {
  const machineResult = ui.length > 0
    ? createUxSuccessResult(data, { ui })
    : createUxSuccessResult(data);
  return {
    content: [{ type: 'text', text: data }],
    structuredContent: { ...machineResult },
    isError: false,
  };
}

/** Build a successful MCP tool result carrying an opt-in `_meta.kbSurface` descriptor (ADR-0073). */
export function mcpToolSuccessWithSurface(
  data: string,
  kbSurface: Record<string, unknown>,
  ui: UIOutput[] = [],
): CallToolResult {
  const base = mcpToolSuccess(data, ui);
  return {
    ...base,
    _meta: { kbSurface },
  };
}

/** Build a structured tool result without stringifying its machine payload. */
export function mcpToolSuccessValue(data: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }],
    structuredContent: { ...createUxSuccessResult(data) },
    isError: false,
  };
}

function errorResult(envelope: ErrorEnvelope): CallToolResult {
  const correlation = envelope.correlationId ? ` (correlationId: ${envelope.correlationId})` : '';
  return {
    content: [{ type: 'text', text: `${envelope.code}: ${envelope.message} — ${envelope.hint}${correlation}` }],
    structuredContent: { ...createUxFailureResult(envelope) },
    isError: true,
  };
}

/** Preserve a typed service-operation failure without rebuilding or narrowing its envelope. */
export function mcpToolErrorEnvelope(envelope: ErrorEnvelope): CallToolResult {
  return errorResult(envelope);
}

export function mcpToolError(request: CatalogErrorRequest): CallToolResult {
  return errorResult(createCatalogErrorEnvelope({ ...request, correlationId: request.correlationId ?? randomUUID() }));
}

/** Convert an unexpected MCP boundary failure to one safe, correlated result. */
export function unexpectedMcpResult(error: unknown, logger: ILogger): CallToolResult {
  const correlationId = randomUUID();
  const stackError = error instanceof Error ? error : new Error(String(error));
  logger.error('Unexpected MCP request failure', stackError, { correlationId });
  return errorResult(createCatalogErrorEnvelope({ code: 'KB_RUNTIME_UNEXPECTED', correlationId }));
}

interface JsonSchema {
  type?: string;
  minLength?: number;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  additionalProperties?: boolean;
}

function matchesSchemaType(value: unknown, type: string): boolean {
  switch (type) {
    case 'array': return Array.isArray(value);
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'string': return typeof value === 'string';
    case 'null': return value === null;
    default: return true;
  }
}

function argumentError(schema: JsonSchema, value: unknown, path = ''): { path: string; expected: string } | null {
  if (schema.type && !matchesSchemaType(value, schema.type)) {
    return { path: path || 'arguments', expected: schema.type };
  }
  if (schema.type === 'string' && typeof value === 'string' && schema.minLength !== undefined && value.length < schema.minLength) {
    return { path: path || 'arguments', expected: `string with at least ${schema.minLength} character(s)` };
  }
  if (schema.type === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const objectValue = value as Record<string, unknown>;
    for (const required of schema.required ?? []) {
      if (!(required in objectValue)) {
        return { path: path ? `${path}.${required}` : required, expected: 'required' };
      }
    }
    for (const [key, propertySchema] of Object.entries(schema.properties ?? {})) {
      if (key in objectValue) {
        const error = argumentError(propertySchema, objectValue[key], path ? `${path}.${key}` : key);
        if (error) {return error;}
      }
    }
    if (schema.additionalProperties === false) {
      const declared = new Set(Object.keys(schema.properties ?? {}));
      for (const key of Object.keys(objectValue)) {
        if (!declared.has(key)) {
          return { path: path ? `${path}.${key}` : key, expected: 'not allowed' };
        }
      }
    }
  }
  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    for (const [index, item] of value.entries()) {
      const error = argumentError(schema.items, item, `${path}[${index}]`);
      if (error) {return error;}
    }
  }
  return null;
}

export function validateToolArguments(schema: object, args: Record<string, unknown>): { path: string; expected: string } | null {
  return argumentError(schema as JsonSchema, args);
}

export function invalidMcpToolArguments(error: { path: string; expected: string }): CallToolResult {
  const expected = error.expected === 'required' ? 'a required value' : error.expected;
  return mcpToolError({ code: 'KB_RUNTIME_MCP_INVALID_ARGUMENTS', details: { argument: error.path, expected } });
}

/**
 * Credential-discriminated cache identity descriptor (`S-401.8`, ADR-0063 §4.3).
 * Isolates PATs of the same user (`tokenId`), projects, and `policyRevision` updates.
 */
export interface McpIdentityCacheDescriptor {
  readonly tenantId: string;
  readonly principalType: string;
  readonly source?: string;
  readonly userId?: string;
  readonly tokenId?: string;
  readonly projectId?: string;
  readonly policyRevision?: number;
  readonly permissions: readonly string[];
}

export function buildMcpIdentityCacheKey(identity: McpIdentityCacheDescriptor): string {
  return JSON.stringify({
    tenantId: identity.tenantId,
    principalType: identity.principalType,
    source: identity.source ?? '',
    userId: identity.userId ?? '',
    tokenId: identity.tokenId ?? '',
    projectId: identity.projectId ?? '',
    policyRevision: identity.policyRevision ?? null,
    permissions: [...identity.permissions].sort(),
  });
}

/**
 * Cache key for an identity's visible tool list. Authenticated identities are
 * keyed by project scope and a hash of their identity descriptor or Authorization header;
 * anonymous callers share a bucket only within the same project scope.
 */
export function toolsCacheKey(
  authHeader: string | null | undefined,
  cacheScope = 'default',
): string {
  const scope = createHash('sha256').update(cacheScope).digest('hex').slice(0, 16);
  if (!authHeader) {
    return `mcp:tools:${scope}:anonymous`;
  }
  return `mcp:tools:${scope}:${createHash('sha256').update(authHeader).digest('hex').slice(0, 16)}`;
}

interface BoundedCachedToolsEntry {
  readonly tools: McpTool[];
  readonly authorityValidUntil: number;
}

function isBoundedCachedToolsEntry(value: unknown): value is BoundedCachedToolsEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'tools' in value &&
    Array.isArray((value as BoundedCachedToolsEntry).tools) &&
    typeof (value as BoundedCachedToolsEntry).authorityValidUntil === 'number'
  );
}

export interface ResolveVisibleToolsArgs {
  /** Identity-bound authorization predicate, or null for anonymous callers. */
  permits: Permits | null;
  /** Raw Authorization header — only used when `identityCacheKey` is not supplied. */
  authHeader: string | null | undefined;
  /** Explicit credential-discriminated cache key for authenticated identities. */
  identityCacheKey?: string;
  /** Unique project scope for cache isolation across project runtimes. */
  cacheScope?: string;
  registry: IEntityRegistry;
  cache: ICache;
  /** Platform analytics — emits mcp.tools.list event. Optional for tests. */
  analytics?: IAnalytics | null;
  /** Observability collector — records mcp.tools.list operation. Optional for tests. */
  collector?: McpObservabilityCollector;
  /** Authenticated caller grants, checked again when a tool is invoked. */
  callerPermissions?: readonly string[];
  /** Enforce Tier-1 `plugin:<id>:access` + Tier-2 `requiredPermissions` filtering (`S-402.5`, `S-403.2`). */
  enforcePluginRbac?: boolean;
  /** Earliest credential or IdP group claim expiry timestamp in ms (`now < authorityValidUntil`, `S-399.14`). */
  authorityValidUntil?: number;
  /** Optional clock override for deterministic expiry unit testing. */
  now?: number;
  /** Tenant ID for analytics context. */
  tenantId?: string;
}

/**
 * Resolve the tools an identity may see. Cached per credential/policyRevision for up to 60s
 * (bounded by `authorityValidUntil`); executeToolCall always re-evaluates live RBAC.
 */
export async function resolveVisibleTools(args: ResolveVisibleToolsArgs): Promise<McpTool[]> {
  const { permits, authHeader, registry, cache, analytics, collector, tenantId = 'anonymous' } =
    args;
  const now = args.now ?? Date.now();
  const t0 = Date.now();

  if (permits && args.authorityValidUntil !== undefined && now >= args.authorityValidUntil) {
    return [];
  }

  // Anonymous identities share one bucket regardless of any (invalid) header.
  const effectiveIdentityKey = permits
    ? (args.identityCacheKey ?? authHeader ?? JSON.stringify({ t: tenantId, p: [...(args.callerPermissions ?? [])].sort() }))
    : null;
  const cacheKey = toolsCacheKey(effectiveIdentityKey, args.cacheScope ?? 'default');

  const filterForCaller = (list: McpTool[]): McpTool[] =>
    list.filter(
      (tool) =>
        canUseAnalyticsTool(tool, args.callerPermissions) &&
        (!args.enforcePluginRbac ||
          checkToolPluginPermissions(tool, args.callerPermissions ?? [], true).allowed),
    );

  const cachedRaw = await cache.get<McpTool[] | BoundedCachedToolsEntry>(cacheKey).catch(() => null);
  let cachedTools: McpTool[] | null = null;
  if (Array.isArray(cachedRaw)) {
    cachedTools = cachedRaw;
  } else if (isBoundedCachedToolsEntry(cachedRaw) && now < cachedRaw.authorityValidUntil) {
    cachedTools = cachedRaw.tools;
  }

  if (cachedTools) {
    const durationMs = Date.now() - t0;
    collector?.recordOp('mcp.tools.list', durationMs, true);
    analytics?.track('mcp.tools.list', {
      tenantId,
      toolCount: cachedTools.length,
      cached: true,
      durationMs,
    }).catch(() => {});
    return filterForCaller(cachedTools);
  }

  const tools = permits
    ? filterTools(registry.snapshot(), permits, {
        callerPermissions: args.callerPermissions,
        enforcePluginRbac: args.enforcePluginRbac,
      })
    : [];

  if (permits && args.authorityValidUntil !== undefined) {
    const ttlMs = Math.max(1, Math.min(TOOLS_CACHE_TTL_MS, args.authorityValidUntil - now));
    await cache
      .set(cacheKey, { tools, authorityValidUntil: args.authorityValidUntil }, ttlMs)
      .catch(() => {});
  } else {
    await cache.set(cacheKey, tools, TOOLS_CACHE_TTL_MS).catch(() => {});
  }

  const durationMs = Date.now() - t0;
  collector?.recordOp('mcp.tools.list', durationMs, true);
  analytics?.track('mcp.tools.list', {
    tenantId,
    toolCount: tools.length,
    cached: false,
    durationMs,
  }).catch(() => {});

  return filterForCaller(tools);
}

export interface ExecuteToolCallArgs {
  name: string;
  args: Record<string, unknown>;
  visibleTools: McpTool[];
  /** Complete unfiltered catalog tools so direct calls to RBAC-hidden tools return `KB_AUTH_FORBIDDEN` (`S-402.5`, `S-403.2`). */
  allTools?: readonly McpTool[];
  /** Identity-bound predicate, or null for anonymous. */
  permits: Permits | null;
  tenantId: string;
  resolvePlatform: PlatformResolver;
  callerPermissions?: readonly string[];
  /** Enforce Tier-1 `plugin:<id>:access` + Tier-2 `requiredPermissions` before command execution. */
  enforcePluginRbac?: boolean;
  /** Earliest credential or IdP claim expiry timestamp in ms (`now < authorityValidUntil`). */
  authorityValidUntil?: number;
  /** Optional clock override for deterministic expiry tests. */
  now?: number;
  projectId?: string;
  mode?: 'local' | 'secured';
  userId?: string;
  /** IPC-serializable caller descriptor propagated into `executeCommandV3` (`S-403.3`, `S-403.6`). */
  caller?: PluginCallerDescriptor;
  /** Request logger receives unexpected stacks with their correlation ID. */
  logger: ILogger;
  /** Platform analytics — emits mcp.tool.call events. Optional for tests. */
  analytics?: IAnalytics | null;
  /** Observability collector — records mcp.tool.call operation. Optional for tests. */
  collector?: McpObservabilityCollector;
  gatewayUrl?: string;
}

/**
 * Execute a tool call. Live RBAC (`authorityValidUntil`, `tool.requiredPermissions`,
 * analytics grant, and `permits`) is enforced BEFORE `tool-router.ts` runs `executeCommandV3`.
 */
export async function executeToolCall(args: ExecuteToolCallArgs): Promise<CallToolResult> {
  const { name, visibleTools, permits, tenantId, resolvePlatform, analytics, collector, logger, gatewayUrl } = args;
  const now = args.now ?? Date.now();
  const t0 = Date.now();

  if (!permits) {
    return mcpToolError({ code: 'KB_AUTH_REQUIRED', details: { gatewayUrl: gatewayUrl ?? '<url>' } });
  }

  if (args.authorityValidUntil !== undefined && now >= args.authorityValidUntil) {
    return mcpToolError({ code: 'KB_AUTH_FORBIDDEN', details: { permission: 'authorityValidUntil' } });
  }

  let tool = visibleTools.find((t) => t.name === name);
  let foundInHiddenCatalog = false;
  if (!tool && args.allTools) {
    tool = args.allTools.find((t) => t.name === name);
    foundInHiddenCatalog = Boolean(tool);
  }
  if (!tool) {
    return mcpToolError({ code: 'KB_RUNTIME_MCP_UNKNOWN_TOOL', details: { tool: name } });
  }

  const shouldCheckPluginRbac =
    Boolean(args.enforcePluginRbac) ||
    Boolean(tool.requiredPermissions && tool.requiredPermissions.length > 1 && args.callerPermissions !== undefined);
  if (shouldCheckPluginRbac) {
    const rbacDecision = checkToolPluginPermissions(
      tool,
      args.callerPermissions ?? [],
      Boolean(args.enforcePluginRbac),
    );
    if (!rbacDecision.allowed) {
      return mcpToolError({
        code: 'KB_AUTH_FORBIDDEN',
        details: { permission: rbacDecision.missingPermission },
      });
    }
  }

  if (!canUseAnalyticsTool(tool, args.callerPermissions)) {
    return mcpToolError({ code: 'KB_AUTH_FORBIDDEN', details: { permission: 'analytics:read' } });
  }
  if (!permits(tool.operationType, tool.pluginId) || foundInHiddenCatalog) {
    return mcpToolError({ code: 'KB_AUTH_FORBIDDEN', details: { permission: actionForOperation(tool.operationType) } });
  }

  const validationError = validateToolArguments(tool.inputSchema, args.args);
  if (validationError) {
    return invalidMcpToolArguments(validationError);
  }

  analytics?.track('mcp.tool.call.started', {
    toolName: name,
    tenantId,
    pluginId: tool.pluginId,
  }).catch(() => {});

  let result: Awaited<ReturnType<typeof callTool>>;
  try {
    result = await callTool(
      tool,
      args.args,
      tenantId,
      resolvePlatform,
      args.callerPermissions,
      args.projectId,
      args.mode,
      args.userId,
      args.caller,
    );
  } catch (error) {
    const durationMs = Date.now() - t0;
    collector?.recordOp('mcp.tool.call', durationMs, false);
    analytics?.track('mcp.tool.call.completed', {
      toolName: name,
      tenantId,
      pluginId: tool.pluginId,
      success: false,
      durationMs,
    }).catch(() => {});
    return unexpectedMcpResult(error, logger);
  }

  const durationMs = Date.now() - t0;
  collector?.recordOp('mcp.tool.call', durationMs, result.success);
  analytics?.track('mcp.tool.call.completed', {
    toolName: name,
    tenantId,
    pluginId: tool.pluginId,
    success: result.success,
    exitCode: result.exitCode,
    outputLength: result.output.length,
    durationMs,
  }).catch(() => {});

  if (!result.success) {
    return errorResult(result.error);
  }
  return result.kbSurface
    ? mcpToolSuccessWithSurface(result.output, result.kbSurface, result.structured)
    : mcpToolSuccess(result.output, result.structured);
}
