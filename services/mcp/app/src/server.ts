/**
 * MCP Daemon HTTP server.
 *
 * Exposes a single JSON-RPC endpoint (`/api/v1/mcp`) speaking the Model Context
 * Protocol over Streamable HTTP, plus the standard platform observability endpoints:
 *
 *   GET /health                 → McpObservabilityCollector.buildHealth()
 *   GET /ready                  → 200/503 based on registry readiness
 *   GET /metrics                → Prometheus text format
 *   GET /observability/describe → service identity + capabilities
 *   GET /observability/health   → full snapshot with checks and top operations
 *
 * Design notes:
 *  - The entity registry is initialized ONCE at start() and reused for every
 *    request; only the cheap, pure filterTools() runs per request.
 *  - The gateway resolves the bearer token, current user/session state, tenant,
 *    and permissions before proxying. It forwards AuthContext over the internal
 *    secret channel; the runtime verifies that channel and consumes that context.
 *  - Anonymous callers are rejected in secured mode before tool dispatch.
 *  - tenantId flows end-to-end from AuthContext.namespaceId into executeCommandV3
 *    via the resolvePlatform seam — ready for per-tenant isolation without code
 *    changes here.
 */

import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { can, type Policy, type Identity } from '@kb-labs/core-policy';
import { PERMISSIONS, permissionSetAllows } from '@kb-labs/core-contracts';
import { ACTIVITY_OPERATIONS, ActivityError, activityErrorEnvelope, activityPermissionForOperation, PlatformAuditStore, isErrorCode, type ICache, type ILogger, type IServiceTransport, type LogRetentionPolicy } from '@kb-labs/core-platform';
import type { PlatformContainer } from '@kb-labs/core-runtime';
import { normalizeServiceCommandInput } from '@kb-labs/plugin-contracts';
import type { IEntityRegistry, RegisteredServiceCommandOperation, ServiceManifest } from '@kb-labs/plugin-contracts';
import { createDaemonServer, getListenOptions, type ObservabilityCollectorLike } from '@kb-labs/shared-http';
import { createSurfaceActivityService } from '@kb-labs/shared-daemon';
import { activityIdentity, activityInputSchema, localActivityIdentity, readForwardedIdentity } from '@kb-labs/gateway-contracts';
import { toIdentity, actionForOperation, buildMcpCallerDescriptor, canExecuteServiceTool, type Permits } from './mcp/authz.js';
import {
  assertNoMcpToolCollisions,
  buildAllTools,
  buildServiceTools,
  validateManifests,
  validateServiceOperations,
  type McpServiceTool,
  type ToolBuildDiagnostic,
} from './mcp/tool-builder.js';
import { callRegisteredServiceOperation, callServiceTool } from './mcp/service-tool-router.js';
import { type PlatformResolver } from './mcp/tool-router.js';
import {
  buildMcpIdentityCacheKey,
  resolveVisibleTools,
  executeToolCall,
  invalidMcpToolArguments,
  mcpToolError,
  mcpToolErrorEnvelope,
  mcpToolSuccess,
  mcpToolSuccessValue,
  unexpectedMcpResult,
  validateToolArguments,
} from './mcp/request-handler.js';
import { McpObservabilityCollector } from './observability/collector.js';
import { isMcpCorsPreflight, mcpCorsPreflightResponse, mcpUnauthenticatedResponse, rejectsUnauthenticatedRequest, resolveEffectiveMcpAuthMode, type McpAuthMode } from './mcp/auth-mode.js';
import { executeAuthTokenToolCall, extractCallerAuthHeaders, isAuthTokenToolName, listAuthTokenTools } from './mcp/auth-tokens.js';
import {
  executePluginProposeEnableToolCall,
  isPluginProposeEnableToolName,
  listPluginProposeEnableTools,
} from './mcp/plugin-propose-enable.js';
import {
  executeMcpProposeServerToolCall,
  isMcpProposeServerToolName,
  listMcpProposeServerTools,
} from './mcp/mcp-propose-server.js';
import {
  executeTriggerProposeToolCall,
  isTriggerProposeToolName,
  listTriggerProposeTools,
} from './mcp/trigger-propose.js';
import { SCAFFOLD_PREVIEW_TOOL, executeScaffoldPreview, availableScaffoldPreviewTools } from './mcp/scaffold-preview.js';
import { LOG_SUMMARY_TOOL, projectLogSummary } from './mcp/log-summary.js';

/** Built-in diagnostic tool: always visible to authenticated callers, never
 * derived from a plugin manifest — reports which plugin commands failed to
 * load as MCP tools so a caller can self-diagnose without SSHing into the box. */
const DIAGNOSTICS_TOOL = {
  name: 'kb-labs__mcp_diagnostics',
  description:
    'List plugin commands that failed to load as MCP tools (malformed manifests), with the reason for each.',
  inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
};

function renderManifestDiagnostics(diagnostics: ToolBuildDiagnostic[]): string {
  if (diagnostics.length === 0) {
    return 'All plugin commands loaded cleanly — no manifest issues.';
  }
  return diagnostics.map((d) => `[${d.pluginId}] ${d.commandId}: ${d.error}`).join('\n');
}

export interface McpDaemonServerOptions {
  port: number;
  host: string;
  logger: ILogger;
  cache: ICache;
  catalog: IEntityRegistry;
  /** Default global platform container — used as the resolvePlatform fallback. */
  platform: PlatformContainer;
  /** Tenant → platform container seam. Defaults to always returning `platform`. */
  resolvePlatform?: PlatformResolver;
  /** Workspace root used to initialize the entity registry. */
  projectRoot: string;
  /** Registered project selected by the host. */
  projectId?: string;
  /** Platform installation root (installed mode); merges platform-level plugins. */
  platformRoot?: string;
  /** Authorization policy. Permit-all default until the platform supplies a real one. */
  policy: Policy;
  /** Project runtime exposes MCP at its project-scoped root path. */
  endpointPath?: string;
  /** Local gateway mode has no login; secured mode requires a valid gateway token. */
  authMode?: McpAuthMode;
  /** Whether local mode requires an authenticated PAT (`'required'` by default). */
  localMcpAuth?: 'required' | 'optional';
  /** Enforce Tier-1 `plugin:<id>:access` + Tier-2 `requiredPermissions` across `tools/list` and `tools/call`. */
  enforcePluginRbac?: boolean;
  /** Simulated restricted permissions in `local` mode (`policy.localSimulatePermissions`). */
  localSimulatePermissions?: readonly string[];
  /** Public Gateway URL included in catalogued authentication hints when known. */
  gatewayUrl?: string;
  serviceManifests?: readonly ServiceManifest[];
  serviceTransport?: IServiceTransport;
  serviceOperations?: readonly RegisteredServiceCommandOperation[];
  auditRetention?: LogRetentionPolicy;
}

export class McpDaemonServer {
  private readonly opts: McpDaemonServerOptions;
  private readonly resolvePlatform: PlatformResolver;
  private readonly collector: McpObservabilityCollector;
  private readonly audit: PlatformAuditStore;
  private app: FastifyInstance | undefined;
  private registry: IEntityRegistry | undefined;
  private serviceTools: McpServiceTool[] = [];

  constructor(opts: McpDaemonServerOptions) {
    this.opts = opts;
    this.resolvePlatform = opts.resolvePlatform ?? (() => opts.platform);
    this.collector = new McpObservabilityCollector();
    this.audit = new PlatformAuditStore(
      opts.platform.documentDatabase,
      opts.auditRetention ? { retention: opts.auditRetention } : undefined,
    );
  }

  /** Build a per-request permits predicate bound to the identity (PDP seam). */
  private permitsFor(identity: Identity): Permits {
    return (operationType, resource) =>
      can(this.opts.policy, identity, actionForOperation(operationType), resource);
  }

  private get toolCount(): number {
    return (
      this.registry
        ?.snapshot()
        .manifests.flatMap((m) => m.manifest.cli?.commands ?? []).length ?? 0
    );
  }

  async start(): Promise<string> {
    // Initialize the registry ONCE; snapshot() is reused per request.
    this.registry = this.opts.catalog;
    this.serviceTools = buildServiceTools(this.opts.serviceManifests ?? []);
    validateServiceOperations(this.opts.serviceManifests ?? [], this.opts.serviceOperations ?? []);
    assertNoMcpToolCollisions(this.registry.snapshot(), [
      ...this.serviceTools, { name: SCAFFOLD_PREVIEW_TOOL.name, serviceId: 'mcp' }, { name: LOG_SUMMARY_TOOL.name, serviceId: 'mcp' },
    ]);

    // Structural manifest validation runs ONCE here, independent of any
    // identity's permissions — so broken manifests are visible in logs and
    // via /observability/diagnostics from boot, not only once someone with
    // access to the offending plugin happens to call tools/list.
    const manifestDiagnostics = validateManifests(this.registry.snapshot());
    this.collector.setManifestDiagnostics(manifestDiagnostics);
    for (const diag of manifestDiagnostics) {
      this.opts.logger.warn('MCP tool skipped — invalid manifest command', {
        pluginId: diag.pluginId,
        commandId: diag.commandId,
        error: diag.error,
      });
    }

    const execMode = process.env.KB_MCP_EXECUTION_MODE ?? 'subprocess';

    // Adapter: wraps McpObservabilityCollector to match ObservabilityCollectorLike.
    // Arrow functions capture `this` so the live registry/toolCount state is always current.
    const observabilityAdapter: ObservabilityCollectorLike = {
      register: (server: FastifyInstance) => this.collector.register(server),
      buildDescribe: () => this.collector.buildDescribe(!!this.registry, this.toolCount),
      buildHealth: () => this.collector.buildHealth(!!this.registry, this.toolCount, execMode),
      renderPrometheusMetrics: (_status: string) => this.collector.renderPrometheusMetrics(this.toolCount),
    };

    this.app = await createDaemonServer({
      serviceId: 'mcp-daemon',
      logger: this.opts.logger,
      observability: observabilityAdapter,
      readyCheck: () => ({ ready: !!this.registry, service: 'mcp-daemon' }),
      registerRoutes: async (server) => this.registerMcpRoutes(server),
    });

    const listenOptions = getListenOptions(this.opts.port, this.opts.host);
    const address = await this.app.listen(listenOptions);

    this.opts.logger.info('MCP daemon listening', { address });
    return address;
  }

  async stop(): Promise<void> {
    await this.app?.close();
  }

  private async registerMcpRoutes(server: FastifyInstance): Promise<void> {
    const { logger } = this.opts;
    const { cache } = this.opts;

    // ── Diagnostics ──────────────────────────────────────────────────────
    // Same visibility as /health — no per-tenant data, just which manifest
    // commands failed to load. Mirrors the kb-labs__mcp_diagnostics MCP tool.
    server.get('/observability/diagnostics', async () => ({
      diagnostics: this.collector.getManifestDiagnostics(),
    }));

    // ── MCP JSON-RPC endpoint ──────────────────────────────────────────────

    // CORS headers for all MCP responses (including preflight OPTIONS).
    // fastify.all() covers every method including OPTIONS, so no separate
    // fastify.options() is needed — that would cause a duplicate-route error.
    server.all(this.opts.endpointPath ?? '/api/v1/mcp', async (request, reply) => {
      const corsHeaders = mcpCorsPreflightResponse().headers;
      reply.headers(corsHeaders);

      if (isMcpCorsPreflight(request.method, request.headers)) {
        const preflight = mcpCorsPreflightResponse();
        return reply.code(preflight.statusCode).send();
      }

      const reqLogger = request.kbLogger ?? logger;

      // 1. Accept only the gateway-resolved identity on the authenticated
      // internal channel. Local mode permits tokenless requests; secured mode
      // rejects absent or invalid internal identity with HTTP 401.
      const authHeader = request.headers.authorization;
      const forwardedIdentity = readForwardedIdentity(request.headers, process.env.GATEWAY_INTERNAL_SECRET);
      const authCtx = forwardedIdentity.kind === 'identity' ? forwardedIdentity.auth : null;
      const effectiveAuthMode: 'local' | 'secured' = resolveEffectiveMcpAuthMode(this.opts.authMode);
      const isPatCaller = authCtx?.source === 'api-token';
      const authorityExpired =
        (effectiveAuthMode === 'secured' || isPatCaller) &&
        authCtx?.authorityValidUntil !== undefined &&
        Date.now() >= authCtx.authorityValidUntil;
      const localGatewayIdentity = !isPatCaller && authCtx?.type === 'machine' && authCtx.userId === 'local-admin'
        && authCtx.namespaceId === 'local' && !authCtx.tokenId;
      const localMcpRequired =
        effectiveAuthMode === 'local' &&
        (this.opts.localMcpAuth ?? process.env.KB_MCP_LOCAL_AUTH) !== 'optional';
      const securedTokenIdentity =
        (effectiveAuthMode === 'local' && !localMcpRequired && !authorityExpired) ||
        (!authorityExpired && (Boolean(authCtx?.tokenId) || (effectiveAuthMode === 'secured' && localGatewayIdentity)));
      if (rejectsUnauthenticatedRequest(localMcpRequired ? 'secured' : effectiveAuthMode, securedTokenIdentity)) {
        const unauthenticated = mcpUnauthenticatedResponse(
          this.opts.gatewayUrl ?? process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL ?? '<url>',
          authCtx && !authorityExpired ? 'unsupported-credential' : 'missing-identity',
        );
        return reply.code(unauthenticated.statusCode).send(unauthenticated.body);
      }
      if (isPatCaller && this.opts.projectId && authCtx?.projectId && authCtx.projectId !== this.opts.projectId) {
        return reply.code(403).send({
          ok: false,
          error: {
            code: 'KB_AUTH_FORBIDDEN',
            message: 'Token is not authorized for this project MCP endpoint.',
          },
        });
      }

      // Non-preflight OPTIONS requests still pass through the secured gate.
      if (request.method === 'OPTIONS') {
        return reply.code(204).send();
      }
      const tenantId = authCtx?.namespaceId ?? 'anonymous';

      // Check dynamic `policy.localSimulatePermissions` in local mode (`S-403.5`), never for PAT callers.
      let simulatedPermissions = isPatCaller ? undefined : this.opts.localSimulatePermissions;
      if (!isPatCaller && effectiveAuthMode === 'local' && simulatedPermissions === undefined && this.opts.platform.config?.getConfig) {
        const policyCfg = await Promise.resolve(this.opts.platform.config.getConfig('policy')).catch(() => undefined);
        if (policyCfg && typeof policyCfg === 'object' && 'localSimulatePermissions' in policyCfg) {
          const rawSim = (policyCfg as { localSimulatePermissions?: unknown }).localSimulatePermissions;
          if (Array.isArray(rawSim)) {
            simulatedPermissions = rawSim.filter((item): item is string => typeof item === 'string');
          }
        }
      }

      // Bind the authorization predicate to the identity once per request.
      const permits = authCtx
        ? this.permitsFor(toIdentity(authCtx))
        : effectiveAuthMode === 'local'
          ? () => true
          : null;

      const callerPermissions =
        !isPatCaller && effectiveAuthMode === 'local' && simulatedPermissions !== undefined
          ? [...simulatedPermissions]
          : localGatewayIdentity || (!authCtx && effectiveAuthMode === 'local')
            ? ['*']
            : authCtx?.permissions ?? [];

      const enforcePluginRbac =
        isPatCaller ||
        (effectiveAuthMode === 'local' && simulatedPermissions !== undefined) ||
        (this.opts.enforcePluginRbac ??
          (effectiveAuthMode === 'local'
            ? false
            : Boolean(
                authCtx &&
                  (authCtx.policyRevision !== undefined ||
                    authCtx.permissions.some((perm) => perm === '*' || perm.includes(':'))),
              )));

      const callerDescriptor = buildMcpCallerDescriptor({
        authCtx,
        authMode: effectiveAuthMode,
        projectId: this.opts.projectId,
        callerPermissions,
        localGatewayIdentity,
      });

      const effectiveProjectId = this.opts.projectId ?? authCtx?.projectId;
      // Raw REST logs remain operator-only. Summary readers need both project
      // access and the dedicated grant, and only see explicitly tagged events.
      const logsOperator = permissionSetAllows(callerPermissions, PERMISSIONS.USERS_READ);
      const summaryReader = permissionSetAllows(callerPermissions, PERMISSIONS.PROJECTS_READ)
        && permissionSetAllows(callerPermissions, PERMISSIONS.PROJECT_LOG_SUMMARY_READ);
      const logsAllowed = this.opts.projectId && (!authCtx?.projectId || authCtx.projectId === this.opts.projectId)
        && authCtx?.source !== 'host-runner' && authCtx?.source !== 'platform-app'
        && (logsOperator || summaryReader)
        && permits?.('read', LOG_SUMMARY_TOOL.name);
      const identityCacheKey =
        authCtx || effectiveAuthMode === 'local'
          ? buildMcpIdentityCacheKey({
              tenantId: callerDescriptor.tenantId,
              principalType: callerDescriptor.principalType,
              source: callerDescriptor.source,
              userId: callerDescriptor.userId,
              tokenId: authCtx?.tokenId,
              projectId: effectiveProjectId,
              policyRevision: authCtx?.policyRevision,
              permissions: callerPermissions,
            })
          : undefined;

      // 2. Resolve the visible tool list (cached per credential/policyRevision/project).
      const visibleTools = await resolveVisibleTools({
        permits,
        callerPermissions,
        enforcePluginRbac,
        authorityValidUntil: authCtx?.authorityValidUntil,
        authHeader,
        identityCacheKey,
        cacheScope: this.opts.projectRoot,
        registry: this.registry!,
        cache,
        analytics: this.opts.platform.analytics,
        collector: this.collector,
        tenantId,
      });

      const activityContext = this.opts.projectId && permits
        ? authCtx ? activityIdentity(authCtx, this.opts.projectId) : localActivityIdentity(this.opts.projectId)
        : undefined;
      const activityAllowed = (operation: typeof ACTIVITY_OPERATIONS[number]) =>
        !!activityContext && (activityContext.permissions.includes('*') ||
          activityContext.permissions.includes(activityPermissionForOperation(operation)));

      const serviceToolAllowed = (tool: McpServiceTool): boolean =>
        canExecuteServiceTool({
          policy: this.opts.policy,
          authCtx,
          authMode: effectiveAuthMode,
          callerPermissions,
          serviceId: tool.serviceId,
          toolName: tool.name,
          method: tool.route.method,
          permits,
          hasSimulatedPermissions: simulatedPermissions !== undefined,
        });

      // 3. Build a stateless per-request MCP server.
      const mcp = new McpServer(
        { name: 'kb-labs', version: '1.0.0' },
        { capabilities: { tools: {} } },
      );

      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          ...visibleTools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema as { type: 'object' },
          })),
          ...this.serviceTools.filter(serviceToolAllowed).map(t => ({
            name: t.name, description: t.description, inputSchema: t.inputSchema as { type: 'object' },
            ...(t.route.method === 'GET' ? { annotations: { readOnlyHint: true } } : {}),
          })),
          ...(activityContext ? ACTIVITY_OPERATIONS.filter(activityAllowed).map(operation => ({
            name: `kb-labs__${operation.replaceAll('.', '_')}`,
            description: `Run ${operation} in the selected project.`,
            inputSchema: activityInputSchema(operation),
          })) : []),
          // Human user sessions only — hidden from API tokens, machine identities, and anonymous callers.
          ...listAuthTokenTools(authCtx),
          ...listPluginProposeEnableTools(Boolean(permits)),
          ...listMcpProposeServerTools(Boolean(permits)),
          ...listTriggerProposeTools(Boolean(permits)),
          ...(logsAllowed ? [LOG_SUMMARY_TOOL] : []),
          // Authenticated callers only — mirrors the visibility gate above.
          ...(permits ? [DIAGNOSTICS_TOOL] : []),
          ...(permits?.('read', SCAFFOLD_PREVIEW_TOOL.name) ? await availableScaffoldPreviewTools(reqLogger) : []),
        ],
      }));

      mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        let result: CallToolResult;
        try {
          if (params.name === SCAFFOLD_PREVIEW_TOOL.name) {
            if (!permits) {
              result = mcpToolError({ code: 'KB_AUTH_REQUIRED', details: {
                gatewayUrl: this.opts.gatewayUrl ?? process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL ?? '<url>',
              } });
            } else if (!permits('read', SCAFFOLD_PREVIEW_TOOL.name)) {
              result = mcpToolError({ code: 'KB_AUTH_FORBIDDEN', details: { permission: 'read' } });
            } else {
              result = await executeScaffoldPreview((params.arguments ?? {}) as Record<string, unknown>, reqLogger);
            }
          } else if (params.name === DIAGNOSTICS_TOOL.name) {
            if (!permits) {
              result = mcpToolError({ code: 'KB_AUTH_REQUIRED', details: {
                gatewayUrl: this.opts.gatewayUrl ?? process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL ?? '<url>',
              } });
            } else {
              const validationError = validateToolArguments(
                DIAGNOSTICS_TOOL.inputSchema,
                (params.arguments ?? {}) as Record<string, unknown>,
              );
              result = validationError
                ? invalidMcpToolArguments(validationError)
                : mcpToolSuccess(renderManifestDiagnostics(this.collector.getManifestDiagnostics()));
            }
          } else if (params.name === LOG_SUMMARY_TOOL.name) {
            result = logsAllowed && this.opts.projectId
              ? await projectLogSummary(params.arguments ?? {}, this.resolvePlatform(callerDescriptor.tenantId).logs,
                this.opts.projectId, callerDescriptor.tenantId, logsOperator && effectiveAuthMode === 'local')
              : mcpToolError({ code: 'KB_AUTH_FORBIDDEN', details: { permission: PERMISSIONS.PROJECT_LOG_SUMMARY_READ } });
          } else if (isAuthTokenToolName(params.name)) {
            result = await executeAuthTokenToolCall({
              name: params.name,
              args: (params.arguments ?? {}) as Record<string, unknown>,
              authCtx,
              gatewayUrl: this.opts.gatewayUrl ?? process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL,
              callerHeaders: extractCallerAuthHeaders(request.headers),
              logger: reqLogger,
            });
          } else if (isPluginProposeEnableToolName(params.name)) {
            result = await executePluginProposeEnableToolCall({
              args: (params.arguments ?? {}) as Record<string, unknown>,
              authCtx,
              allowLocalAnonymous: Boolean(permits) && effectiveAuthMode === 'local' && this.opts.localMcpAuth === 'optional',
              projectId: this.opts.projectId,
              gatewayUrl: this.opts.gatewayUrl ?? process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL,
              callerHeaders: extractCallerAuthHeaders(request.headers),
              logger: reqLogger,
            });
          } else if (isMcpProposeServerToolName(params.name)) {
            result = await executeMcpProposeServerToolCall({
              args: (params.arguments ?? {}) as Record<string, unknown>,
              authCtx,
              allowLocalAnonymous: Boolean(permits) && effectiveAuthMode === 'local' && this.opts.localMcpAuth === 'optional',
              projectId: this.opts.projectId,
              gatewayUrl: this.opts.gatewayUrl ?? process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL,
              callerHeaders: extractCallerAuthHeaders(request.headers),
              logger: reqLogger,
            });
          } else if (isTriggerProposeToolName(params.name)) {
            result = await executeTriggerProposeToolCall({
              args: (params.arguments ?? {}) as Record<string, unknown>,
              authCtx,
              allowLocalAnonymous: Boolean(permits) && effectiveAuthMode === 'local' && this.opts.localMcpAuth === 'optional',
              projectId: this.opts.projectId,
              gatewayUrl: this.opts.gatewayUrl ?? process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL,
              callerHeaders: extractCallerAuthHeaders(request.headers),
              logger: reqLogger,
            });
          } else if (params.name.startsWith('kb-labs__activity_')) {
            const operation = ACTIVITY_OPERATIONS.find(op => `kb-labs__${op.replaceAll('.', '_')}` === params.name);
            if (!permits || !this.opts.projectId) {
              result = mcpToolError({ code: 'KB_AUTH_REQUIRED', details: {
                gatewayUrl: this.opts.gatewayUrl ?? process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL ?? '<url>',
              } });
            } else if (!operation) {
              result = mcpToolError({ code: 'KB_ACTIVITY_INVALID_INPUT' });
            } else if (!activityAllowed(operation)) {
              result = mcpToolError({ code: 'KB_ACTIVITY_FORBIDDEN' });
            } else {
              const args = (params.arguments ?? {}) as Record<string, unknown>;
              const invalid = validateToolArguments(activityInputSchema(operation), args);
              if (invalid) {
                result = invalidMcpToolArguments(invalid);
              } else {
                const context = authCtx
                  ? activityIdentity(authCtx, this.opts.projectId)
                  : localActivityIdentity(this.opts.projectId);
                try {
                  const service = await createSurfaceActivityService({
                    docs: this.opts.platform.documentDatabase, config: this.opts.platform.config,
                    transport: this.opts.platform.getAdapter<IServiceTransport>('serviceTransport'),
                    manifests: this.opts.serviceManifests,
                  });
                  const value = await service.execute(context, operation, args);
                  result = mcpToolSuccessValue(value);
                } catch (error) {
                  if (!(error instanceof ActivityError)) { throw error; }
                  result = mcpToolErrorEnvelope(activityErrorEnvelope(error));
                }
              }
            }
          } else {
            const serviceTool = this.serviceTools.find((tool) => tool.name === params.name);
            if (serviceTool) {
              if (!permits) {
                result = mcpToolError({ code: 'KB_AUTH_REQUIRED', details: {
                  gatewayUrl: this.opts.gatewayUrl ?? process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL ?? '<url>',
                } });
              } else if (!serviceToolAllowed(serviceTool)) {
                result = mcpToolError({ code: 'KB_AUTH_FORBIDDEN', details: { permission: 'execute' } });
              } else if (!this.opts.serviceTransport) {
                result = unexpectedMcpResult(new Error(`Service transport is unavailable for ${serviceTool.serviceId}.`), reqLogger);
              } else {
                const args = (params.arguments ?? {}) as Record<string, unknown>;
                if (serviceTool.invocation) {
                  const normalized = normalizeServiceCommandInput(serviceTool.invocation, { arguments: args });
                  if (!normalized.ok) {
                    result = mcpToolError({ code: normalized.code, details: { field: normalized.field } });
                  } else {
                    const operation = this.opts.serviceOperations?.find((candidate) =>
                      candidate.serviceId === serviceTool.serviceId && candidate.operationId === serviceTool.invocation?.operationId,
                    );
                    result = operation
                      ? await callRegisteredServiceOperation(normalized.value, operation, serviceTool.servicePathPrefix,
                        this.opts.gatewayUrl ?? process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL,
                        this.opts.serviceTransport, reqLogger, authCtx)
                      : unexpectedMcpResult(new Error(`No trusted operation is registered for ${serviceTool.serviceId}:${serviceTool.invocation.operationId}.`), reqLogger);
                  }
                } else {
                  const validationError = validateToolArguments(serviceTool.inputSchema, args);
                  result = validationError
                    ? invalidMcpToolArguments(validationError)
                    : await callServiceTool(serviceTool, args, this.opts.serviceTransport, reqLogger, authCtx);
                }
              }
            } else {
              const allTools = visibleTools.some((candidate) => candidate.name === params.name)
                ? undefined
                : buildAllTools(this.registry!.snapshot());
              result = await executeToolCall({
                name: params.name,
                args: (params.arguments ?? {}) as Record<string, unknown>,
                visibleTools,
                allTools,
                permits,
                callerPermissions,
                enforcePluginRbac,
                authorityValidUntil: authCtx?.authorityValidUntil,
                projectId: effectiveProjectId,
                tenantId: effectiveAuthMode === 'local' && !authCtx ? 'local' : tenantId,
                mode: effectiveAuthMode,
                userId: callerDescriptor.userId,
                caller: callerDescriptor,
                resolvePlatform: this.resolvePlatform,
                analytics: this.opts.platform.analytics,
                collector: this.collector,
                logger: reqLogger,
                gatewayUrl: this.opts.gatewayUrl ?? process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL,
              });
            }
          }
        } catch (error) {
          result = unexpectedMcpResult(error, reqLogger);
        }

        const errorContent = result.structuredContent?.error;
        const errorCode = typeof errorContent === 'object' && errorContent !== null
          && 'code' in errorContent && typeof errorContent.code === 'string' && isErrorCode(errorContent.code)
          ? errorContent.code
          : undefined;
        const correlationId = typeof errorContent === 'object' && errorContent !== null
          && 'correlationId' in errorContent && typeof errorContent.correlationId === 'string'
          ? errorContent.correlationId
          : randomUUID();

        try {
          await this.audit.record({
            kind: 'mcp.tool.call',
            actorUserId: authCtx?.userId ?? null,
            tokenId: authCtx?.tokenId ?? null,
            tenantId,
            project: this.opts.projectRoot,
            tool: params.name,
            outcome: result.isError ? errorCode ?? 'KB_RUNTIME_UNEXPECTED' : 'success',
            correlationId,
          });
        } catch (error) {
          return unexpectedMcpResult(error, reqLogger);
        }
        return result;
      });

      // 4. Streamable HTTP transport (stateless). Pass Fastify's parsed body —
      //    the raw stream is already consumed, so the SDK must not re-read it.
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      try {
        await mcp.connect(transport);
        await transport.handleRequest(request.raw, reply.raw, request.body);
      } catch (error) {
        const failure = unexpectedMcpResult(error, reqLogger);
        if (!reply.raw.headersSent) {
          reply.code(500).send(failure.structuredContent);
        }
      } finally {
        // Closing may reject if the transport is already torn down — swallow it
        // so it can never surface as an unhandled rejection after the response.
        await mcp.close().catch(() => {});
      }
    });
  }
}
