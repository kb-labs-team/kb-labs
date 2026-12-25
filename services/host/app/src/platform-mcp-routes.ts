/**
 * @module @kb-labs/host-app/platform-mcp-routes
 *
 * Host-owned platform, project, and additive personal (`user`) MCP server
 * registry, policy, and proposal routes (ADR-0067, ADR-0068 / S-429 / S-430):
 *
 *   - `GET    /api/v1/platform/mcp/servers?scope=platform|project|user&projectId=...`
 *   - `PUT    /api/v1/platform/mcp/servers`
 *   - `DELETE /api/v1/platform/mcp/servers/:id?scope=platform|project|user&projectId=...`
 *   - `POST   /api/v1/platform/mcp/test`
 *   - `PATCH  /api/v1/platform/mcp/policy`
 *   - `GET    /api/v1/platform/mcp/proposals?scope=platform|project&projectId=...`
 *   - `POST   /api/v1/platform/mcp/proposals`
 *   - `POST   /api/v1/platform/mcp/proposals/:id/approve`
 *   - `POST   /api/v1/platform/mcp/proposals/:id/decline`
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  PERMISSIONS,
  permissionSetAllows,
  type AuthenticatedPrincipal,
} from "@kb-labs/core-contracts";
import {
  McpTargetError,
  assertSafeMcpTarget,
  mcpServerConfigSchema,
  mergePlatformAndProjectMcpServers,
  readMcpPolicy,
  readMcpServersFile,
  readPlatformMcpServers,
  removeMcpServerFromFile,
  removePlatformMcpServer,
  saveMcpPolicy,
  saveMcpServerToFile,
  savePlatformMcpServer,
  userMcpServersPath,
  type BuiltinMcpEndpoint,
  type McpScope,
  type McpServerConfig,
} from "@kb-labs/core-config";
import {
  createErrorEnvelope,
  type ActivityService,
  type IDocumentDatabase,
} from "@kb-labs/core-platform";
import {
  projectErrorEnvelope,
  resolveProjectExecutionContext,
  resolveRuntimeStatePath,
  type IProjectRegistry,
} from "@kb-labs/core-project-registry";
import type { HostRoutes } from "@kb-labs/gateway-app";
import {
  GatewayAuthError,
  assertMinimumAssurance,
  type UnifiedPolicyDecisionPoint,
} from "@kb-labs/gateway-auth";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import { invalidBody, sendData, sendEnvelope } from "./envelope.js";
import { discoverMcpTools } from "./mcp-discovery-client.js";
import {
  McpProposalError,
  McpServerProposalService,
  toPublicProposal,
  type McpProposalOperation,
  type McpProposalScope,
  type McpServerProposalRecord,
} from "./mcp-server-proposals.js";
import { buildHostPrincipalFromRequest } from "./projects-routes.js";

/**
 * Check whether a principal is an owner of the *installation* itself
 * (not merely an owner of a foreign tenant on a shared host).
 */
export function isInstallationOwnerPrincipal(
  principal: AuthenticatedPrincipal,
  bootstrapTenantId?: string,
): boolean {
  if (principal.kind === "local") {
    return true;
  }
  if (principal.kind === "human") {
    if (!principal.isOwner) {
      return false;
    }
    return !bootstrapTenantId || principal.tenantId === bootstrapTenantId;
  }
  return false;
}

/**
 * Shared target-scope authorization check used by both direct proposal approval
 * routes and Activity Center answer reconciliation (P1 #4, P1 #8c).
 */
export async function authorizeMcpProposalActor(input: {
  readonly principal: AuthenticatedPrincipal;
  readonly proposal: McpServerProposalRecord;
  readonly pdp?: UnifiedPolicyDecisionPoint;
  readonly bootstrapTenantId?: string;
  readonly multiTenantHost?: boolean;
  readonly authEnabled: boolean;
}): Promise<boolean> {
  if (!input.authEnabled) {
    return true;
  }
  if (!input.pdp) {
    return false;
  }
  if (input.proposal.scope === "platform") {
    const decision = await input.pdp.authorize({
      principal: input.principal,
      action: PERMISSIONS.PLATFORM_SETTINGS_WRITE,
      resource: { type: "platform", scope: "organization" },
    });
    if (!decision.allow) {
      return false;
    }
    const isForeignTenant = Boolean(
      input.bootstrapTenantId && input.principal.tenantId !== input.bootstrapTenantId,
    );
    if ((input.multiTenantHost || isForeignTenant) && !isInstallationOwnerPrincipal(input.principal, input.bootstrapTenantId)) {
      return false;
    }
    return true;
  }
  if (!input.proposal.projectId) {
    return false;
  }
  const resource = {
    type: "project" as const,
    projectId: input.proposal.projectId,
    scope: "project" as const,
  };
  const readDecision = await input.pdp.authorize({
    principal: input.principal,
    action: PERMISSIONS.PROJECTS_READ,
    resource,
  });
  if (!readDecision.allow) {
    return false;
  }
  const writeDecision = await input.pdp.authorize({
    principal: input.principal,
    action: PERMISSIONS.PLUGINS_WRITE,
    resource,
  });
  return writeDecision.allow;
}

const COOKIE_ACCESS = "kb_access";
const COOKIE_CSRF = "kb_csrf";

export interface PlatformMcpRoutesOptions {
  readonly platformRoot: string;
  readonly registry: IProjectRegistry;
  readonly authEnabled: boolean;
  readonly multiTenantHost?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly docs?: IDocumentDatabase;
  readonly activity?: ActivityService;
  readonly proposalService?: McpServerProposalService;
  readonly getGatewayOrigin?: () => string | undefined;
  readonly getRbac?: () => {
    readonly pdp?: UnifiedPolicyDecisionPoint;
    readonly bootstrapTenantId?: string;
  } | undefined;
}

interface McpWriteBody {
  scope?: unknown;
  projectId?: unknown;
  config?: unknown;
}

interface McpTestBody {
  scope?: unknown;
  projectId?: unknown;
  config?: unknown;
  id?: unknown;
}

interface McpPolicyBody {
  allowUserMcpServers?: unknown;
}

interface McpProposalBody {
  scope?: unknown;
  projectId?: unknown;
  operation?: unknown;
  serverId?: unknown;
  config?: unknown;
  reason?: unknown;
  sessionId?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseScope(raw: unknown): McpScope | undefined {
  if (raw === undefined || raw === "") {
    return "platform";
  }
  if (raw === "platform" || raw === "project" || raw === "user") {
    return raw;
  }
  return undefined;
}

function parseProposalScope(raw: unknown): McpProposalScope | undefined {
  if (raw === undefined || raw === "") {
    return "project";
  }
  if (raw === "platform" || raw === "project") {
    return raw;
  }
  return undefined;
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) {
      continue;
    }
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function isDelegatedOrNonHumanSource(source: AuthContext["source"]): boolean {
  return (
    source === "api-token"
    || source === "platform-app"
    || source === "host-runner"
    || source === "automation"
    || source === "proxy-session"
  );
}

function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) {
    return false;
  }
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function verifyBrowserOriginAndCsrf(request: FastifyRequest, reply: FastifyReply): boolean {
  const originHeader = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
  const hostHeader = typeof request.headers.host === "string" ? request.headers.host : undefined;
  const secFetchSite = typeof request.headers["sec-fetch-site"] === "string" ? request.headers["sec-fetch-site"] : undefined;

  let sameOriginOk: boolean;
  if (originHeader) {
    if (!hostHeader) {
      sameOriginOk = false;
    } else {
      try {
        sameOriginOk = originHeader === new URL(`${request.protocol}://${hostHeader}`).origin;
      } catch {
        sameOriginOk = false;
      }
    }
  } else {
    sameOriginOk = secFetchSite === "same-origin";
  }

  if (!sameOriginOk) {
    sendEnvelope(
      reply,
      createErrorEnvelope("KB_AUTH_FORBIDDEN", {
        details: { permission: "origin" },
        message: "Cross-origin MCP configuration request rejected.",
      }),
    );
    return false;
  }

  const cookieHeader = typeof request.headers.cookie === "string" ? request.headers.cookie : undefined;
  if (parseCookieValue(cookieHeader, COOKIE_ACCESS)) {
    const csrfCookie = parseCookieValue(cookieHeader, COOKIE_CSRF);
    const csrfHeader = request.headers["x-csrf-token"];
    const csrfValue = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
    if (!csrfCookie || !csrfValue || csrfCookie !== csrfValue) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: "csrf" },
          message: "CSRF token missing or mismatched.",
        }),
      );
      return false;
    }
  }
  return true;
}

function requestAuthContext(request: FastifyRequest): AuthContext | undefined {
  return (request as FastifyRequest & { authContext?: AuthContext }).authContext;
}

function buildBuiltinEndpoint(
  projectId: string,
  gatewayOrigin: string | undefined,
): BuiltinMcpEndpoint | undefined {
  if (!gatewayOrigin) {
    return undefined;
  }
  return {
    id: "kb-labs",
    name: "KB Labs",
    transport: "http",
    url: `${gatewayOrigin.replace(/\/+$/, "")}/api/v1/projects/${encodeURIComponent(projectId)}/mcp`,
  };
}

function hasHostSecretRefs(config: McpServerConfig): boolean {
  return Boolean(
    (config.envRefs && Object.keys(config.envRefs).length > 0)
    || (config.headerRefs && Object.keys(config.headerRefs).length > 0),
  );
}

export function createPlatformMcpRoutes(options: PlatformMcpRoutesOptions): HostRoutes {
  const env = options.env ?? process.env;

  function trustedBuiltinUrlFor(
    scope: McpScope,
    projectId: string | undefined,
  ): string | undefined {
    if (scope !== "project" || !projectId) {
      return undefined;
    }
    return buildBuiltinEndpoint(projectId, options.getGatewayOrigin?.())?.url;
  }

  const proposals =
    options.proposalService
    ?? new McpServerProposalService({
      platformRoot: options.platformRoot,
      docs: options.docs,
      activity: options.activity,
      securedMode: options.authEnabled,
      trustedBuiltinUrlFor,
    });

  async function checkRbacAction(
    principal: AuthenticatedPrincipal,
    rawAuth: AuthContext | undefined,
    pdp: UnifiedPolicyDecisionPoint | undefined,
    action: string,
    resource:
      | { type: "platform"; scope: "organization" }
      | { type: "project"; projectId: string; scope: "project" },
  ): Promise<boolean> {
    if (pdp) {
      const decision = await pdp.authorize({ principal, action, resource });
      return decision.allow;
    }
    if (!rawAuth) {
      return !options.authEnabled;
    }
    return permissionSetAllows(rawAuth.permissions, action);
  }

  async function authorize(
    request: FastifyRequest,
    reply: FastifyReply,
    scope: McpScope,
    projectId: string | undefined,
    write: boolean,
    opts?: { allowDelegatedProposal?: boolean; strictProposalDecision?: boolean },
  ): Promise<{ principal: AuthenticatedPrincipal; tenantId: string; userId: string } | null> {
    const auth = requestAuthContext(request);
    const rbac = options.getRbac?.();
    if (!auth && (options.authEnabled || rbac?.pdp || (write && !isLoopbackIp(request.ip)))) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_REQUIRED", {
          details: { gatewayUrl: request.url },
          message: "Authentication required.",
        }),
      );
      return null;
    }

    // Personal user-scoped MCP connections NEVER allow delegated PAT/machine/automation access (S-430.3),
    // and return 403 when disabled by platform policy (S-430.1).
    if (scope === "user") {
      if (auth && (isDelegatedOrNonHumanSource(auth.source) || (options.authEnabled && auth.type === "machine"))) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: "human user session" },
            message: "Delegated tokens and machine identities cannot access personal MCP connections.",
          }),
        );
        return null;
      }
      const policy = await readMcpPolicy(options.platformRoot, { securedMode: options.authEnabled });
      if (!policy.allowUserMcpServers) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: "mcpPolicy.allowUserMcpServers" },
            message: "Personal user-scoped MCP servers are disabled by platform policy.",
          }),
        );
        return null;
      }
    }

    if (write && !opts?.allowDelegatedProposal) {
      if (auth && (isDelegatedOrNonHumanSource(auth.source) || (options.authEnabled && auth.type === "machine"))) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: scope === "platform" ? PERMISSIONS.PLATFORM_SETTINGS_WRITE : PERMISSIONS.PLUGINS_WRITE },
            message: `Credential source "${auth.source ?? auth.type}" cannot manage MCP servers.`,
          }),
        );
        return null;
      }
      if (!verifyBrowserOriginAndCsrf(request, reply)) {
        return null;
      }
    }

    const fallbackTenant = options.authEnabled ? "" : (rbac?.bootstrapTenantId ?? "local");
    const principal = buildHostPrincipalFromRequest(request, fallbackTenant);
    const tenantId = principal.tenantId?.trim() || "";
    if (!tenantId) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: "tenantId" },
          message: "Authenticated tenant identity is required.",
        }),
      );
      return null;
    }
    const userId = ("userId" in principal ? principal.userId : undefined) ?? auth?.userId ?? (options.authEnabled ? "" : "local-admin");

    if (write && !opts?.allowDelegatedProposal && options.authEnabled) {
      try {
        assertMinimumAssurance(principal, "browser-operator");
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "browser-operator" },
              message: err.message,
            }),
          );
          return null;
        }
        throw err;
      }
    }

    if (scope === "platform") {
      const required = write ? PERMISSIONS.PLATFORM_SETTINGS_WRITE : PERMISSIONS.PLATFORM_SETTINGS_READ;
      const allowed = await checkRbacAction(principal, auth, rbac?.pdp, required, {
        type: "platform",
        scope: "organization",
      });
      if (!allowed) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: required },
            message: `Missing permission ${required}.`,
          }),
        );
        return null;
      }
      if (write && options.authEnabled) {
        const isForeignTenant = Boolean(rbac?.bootstrapTenantId && tenantId !== rbac.bootstrapTenantId);
        const isInstallOwner = isInstallationOwnerPrincipal(principal, rbac?.bootstrapTenantId);
        if ((options.multiTenantHost || isForeignTenant) && !isInstallOwner) {
          sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
              message: "Tenant-scoped administrators cannot modify installation-wide MCP servers or policy.",
            }),
          );
          return null;
        }
      }
      return { principal, tenantId, userId };
    }

    // scope === 'project' | 'user'
    if (!projectId) {
      sendEnvelope(reply, invalidBody("projectId", `is required for ${scope} scope`));
      return null;
    }
    const resource = { type: "project" as const, projectId, scope: "project" as const };
    const canReadProject = await checkRbacAction(principal, auth, rbac?.pdp, PERMISSIONS.PROJECTS_READ, resource);
    if (!canReadProject) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: PERMISSIONS.PROJECTS_READ },
          message: `Caller cannot access project "${projectId}".`,
        }),
      );
      return null;
    }

    if (scope === "user") {
      if (!userId) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_REQUIRED", {
            details: { gatewayUrl: request.url },
            message: "User identity is required.",
          }),
        );
        return null;
      }
      return { principal, tenantId, userId };
    }

    const canPluginsWrite = await checkRbacAction(principal, auth, rbac?.pdp, PERMISSIONS.PLUGINS_WRITE, resource);
    const canPlatformWrite = canPluginsWrite || opts?.strictProposalDecision
      ? false
      : await checkRbacAction(
          principal,
          auth,
          rbac?.pdp,
          PERMISSIONS.PLATFORM_SETTINGS_WRITE,
          { type: "platform", scope: "organization" },
        );
    if (!canPluginsWrite && !canPlatformWrite) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: PERMISSIONS.PLUGINS_WRITE },
          message: `Missing permission ${PERMISSIONS.PLUGINS_WRITE} (or ${PERMISSIONS.PLATFORM_SETTINGS_WRITE}) for project "${projectId}".`,
        }),
      );
      return null;
    }
    return { principal, tenantId, userId };
  }

  async function resolveProjectPaths(projectId: string): Promise<{
    filePath: string;
    stateDir: string;
    projectRoot: string;
  }> {
    const context = await resolveProjectExecutionContext(options.registry, projectId);
    const filePath = resolveRuntimeStatePath(context.projectRoot, ["agents", "mcp-servers.json"]);
    return {
      filePath,
      stateDir: filePath.replace(/[/\\]agents[/\\]mcp-servers\.json$/, ""),
      projectRoot: context.projectRoot,
    };
  }

  return async (app: FastifyInstance): Promise<void> => {
    app.get<{ Querystring: { scope?: string; projectId?: string } }>(
      "/api/v1/platform/mcp/servers",
      async (request, reply) => {
        const scope = parseScope(request.query?.scope);
        if (!scope) {
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform', 'project', or 'user'"));
        }
        const projectId = request.query?.projectId?.trim() || undefined;
        const authorized = await authorize(request, reply, scope, projectId, false);
        if (!authorized) {
          return reply;
        }
        const auth = requestAuthContext(request);
        const mcpAuthRequired = options.authEnabled || env.KB_MCP_LOCAL_AUTH !== "optional";
        const canMintTokens = Boolean(
          !auth
          || (!isDelegatedOrNonHumanSource(auth.source) && auth.type !== "machine")
          || !options.authEnabled,
        );

        try {
          const [platformServers, mcpPolicy] = await Promise.all([
            readPlatformMcpServers(options.platformRoot),
            readMcpPolicy(options.platformRoot, { securedMode: options.authEnabled }),
          ]);
          if (scope === "platform") {
            const builtin = projectId ? buildBuiltinEndpoint(projectId, options.getGatewayOrigin?.()) : undefined;
            return sendData(reply, {
              scope,
              servers: platformServers,
              inheritedPlatformServers: [],
              mcpPolicy,
              ...(projectId ? { projectId, ...(builtin ? { builtin } : {}) } : {}),
              securedMode: options.authEnabled,
              mcpAuthRequired,
              canMintTokens,
            });
          }

          const { filePath, stateDir } = await resolveProjectPaths(projectId!);
          const projectServers = await readMcpServersFile(filePath);
          const builtin = buildBuiltinEndpoint(projectId!, options.getGatewayOrigin?.());
          if (scope === "user") {
            const userFile = userMcpServersPath(stateDir, authorized.tenantId, authorized.userId);
            const userServers = await readMcpServersFile(userFile);
            const sharedServers = mergePlatformAndProjectMcpServers(platformServers, projectServers);
            // P1 #3: Never leak shared platform/project server configs (URLs, commands, secret ref names)
            // to personal-scope readers who only hold `projects:read`.
            return sendData(reply, {
              scope,
              projectId,
              servers: userServers,
              sharedServerIds: sharedServers.map((s) => s.id),
              mcpPolicy,
              securedMode: options.authEnabled,
              mcpAuthRequired: true,
              canMintTokens: false,
            });
          }

          const effectiveServers = mergePlatformAndProjectMcpServers(platformServers, projectServers);
          return sendData(reply, {
            scope,
            projectId,
            servers: projectServers,
            inheritedPlatformServers: platformServers,
            effectiveServers,
            mcpPolicy,
            ...(builtin ? { builtin } : {}),
            securedMode: options.authEnabled,
            mcpAuthRequired,
            canMintTokens,
          });
        } catch (error) {
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
      },
    );

    app.put<{ Body: McpWriteBody }>(
      "/api/v1/platform/mcp/servers",
      async (request, reply) => {
        const body = isRecord(request.body) ? request.body : {};
        const scope = parseScope(body.scope);
        if (!scope) {
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform', 'project', or 'user'"));
        }
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() || undefined : undefined;
        const authorized = await authorize(request, reply, scope, projectId, true);
        if (!authorized) {
          return reply;
        }

        const parsed = mcpServerConfigSchema.safeParse(body.config);
        if (!parsed.success) {
          return sendEnvelope(
            reply,
            invalidBody("config", parsed.error.issues[0]?.message ?? "invalid MCP server config"),
          );
        }

        try {
          if (scope === "user" && hasHostSecretRefs(parsed.data)) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "host environment credentials" },
                message: "Personal MCP connections cannot reference host environment variables or header secret refs.",
              }),
            );
          }
          await assertSafeMcpTarget(parsed.data, {
            securedMode: options.authEnabled,
            trustedBuiltinUrl: trustedBuiltinUrlFor(scope, projectId),
          });
          if (scope === "platform") {
            const saved = await savePlatformMcpServer(options.platformRoot, parsed.data);
            return sendData(reply, { scope, server: saved });
          }
          const { filePath, stateDir } = await resolveProjectPaths(projectId!);
          if (scope === "user") {
            // Personal servers CANNOT shadow shared platform or project server IDs (S-424.1).
            const [platformServers, projectServers] = await Promise.all([
              readPlatformMcpServers(options.platformRoot),
              readMcpServersFile(filePath),
            ]);
            const shared = mergePlatformAndProjectMcpServers(platformServers, projectServers);
            if (shared.some((entry) => entry.id === parsed.data.id)) {
              return sendEnvelope(
                reply,
                createErrorEnvelope("KB_CONFIG_CONFLICT", {
                  details: { path: `mcp.servers.${parsed.data.id}` },
                  message: `Personal MCP server ID "${parsed.data.id}" collides with a shared platform or project server.`,
                }),
              );
            }
            const userFile = userMcpServersPath(stateDir, authorized.tenantId, authorized.userId);
            const saved = await saveMcpServerToFile(userFile, parsed.data);
            return sendData(reply, { scope, projectId, server: saved });
          }
          const saved = await saveMcpServerToFile(filePath, parsed.data);
          return sendData(reply, { scope, projectId, server: saved });
        } catch (error) {
          if (error instanceof McpTargetError) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "external MCP target" },
                message: error.message,
              }),
            );
          }
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
      },
    );

    app.delete<{ Params: { id: string }; Querystring: { scope?: string; projectId?: string } }>(
      "/api/v1/platform/mcp/servers/:id",
      async (request, reply) => {
        const scope = parseScope(request.query?.scope);
        if (!scope) {
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform', 'project', or 'user'"));
        }
        const projectId = request.query?.projectId?.trim() || undefined;
        const authorized = await authorize(request, reply, scope, projectId, true);
        if (!authorized) {
          return reply;
        }
        const serverId = request.params?.id?.trim();
        if (!serverId || !/^[a-zA-Z0-9_-]{1,100}$/.test(serverId)) {
          return sendEnvelope(reply, invalidBody("id", "must be a valid MCP server ID"));
        }
        try {
          let removed: boolean;
          if (scope === "platform") {
            removed = await removePlatformMcpServer(options.platformRoot, serverId);
          } else {
            const { filePath, stateDir } = await resolveProjectPaths(projectId!);
            removed = scope === "user"
              ? await removeMcpServerFromFile(
                  userMcpServersPath(stateDir, authorized.tenantId, authorized.userId),
                  serverId,
                )
              : await removeMcpServerFromFile(filePath, serverId);
          }
          return sendData(reply, { scope, ...(projectId ? { projectId } : {}), id: serverId, removed });
        } catch (error) {
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
      },
    );

    app.post<{ Body: McpTestBody }>(
      "/api/v1/platform/mcp/test",
      async (request, reply) => {
        const body = isRecord(request.body) ? request.body : {};
        const scope = parseScope(body.scope);
        if (!scope) {
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform', 'project', or 'user'"));
        }
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() || undefined : undefined;
        const authorized = await authorize(request, reply, scope, projectId, true);
        if (!authorized) {
          return reply;
        }

        try {
          let cwd = options.platformRoot;
          let targetConfig: McpServerConfig | undefined;
          if (body.config !== undefined) {
            const parsed = mcpServerConfigSchema.safeParse(body.config);
            if (!parsed.success) {
              return sendEnvelope(
                reply,
                invalidBody("config", parsed.error.issues[0]?.message ?? "invalid MCP server config"),
              );
            }
            targetConfig = parsed.data;
            if ((scope === "project" || scope === "user") && projectId) {
              cwd = (await resolveProjectPaths(projectId)).projectRoot;
            }
          } else if (typeof body.id === "string" && body.id.trim()) {
            const targetId = body.id.trim();
            if (scope === "platform") {
              targetConfig = (await readPlatformMcpServers(options.platformRoot)).find((s) => s.id === targetId);
            } else {
              const resolved = await resolveProjectPaths(projectId!);
              cwd = resolved.projectRoot;
              const userServers = scope === "user"
                ? await readMcpServersFile(userMcpServersPath(resolved.stateDir, authorized.tenantId, authorized.userId))
                : [];
              const projectServers = await readMcpServersFile(resolved.filePath);
              targetConfig = userServers.find((s) => s.id === targetId)
                ?? projectServers.find((s) => s.id === targetId)
                ?? (await readPlatformMcpServers(options.platformRoot)).find((s) => s.id === targetId);
            }
            if (!targetConfig) {
              return sendEnvelope(
                reply,
                createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
                  message: `MCP server "${targetId}" was not found.`,
                }),
              );
            }
          } else {
            return sendEnvelope(reply, invalidBody("config", "provide either config or id"));
          }

          if (scope === "user" && hasHostSecretRefs(targetConfig)) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "host environment credentials" },
                message: "Personal MCP connections cannot reference host environment variables or header secret refs.",
              }),
            );
          }
          const discovery = await discoverMcpTools(targetConfig, {
            securedMode: options.authEnabled,
            env,
            cwd,
            trustedBuiltinUrl: trustedBuiltinUrlFor(scope, projectId),
          });
          return sendData(reply, { discovery });
        } catch (error) {
          if (error instanceof McpTargetError) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "external MCP target" },
                message: error.message,
              }),
            );
          }
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_SERVICE_UNAVAILABLE", {
              message: error instanceof Error ? error.message : "MCP connection failed.",
            }),
          );
        }
      },
    );

    app.patch<{ Body: McpPolicyBody }>(
      "/api/v1/platform/mcp/policy",
      async (request, reply) => {
        const authorized = await authorize(request, reply, "platform", undefined, true);
        if (!authorized) {
          return reply;
        }
        const body = isRecord(request.body) ? request.body : {};
        if (typeof body.allowUserMcpServers !== "boolean") {
          return sendEnvelope(reply, invalidBody("allowUserMcpServers", "must be a boolean"));
        }
        const mcpPolicy = await saveMcpPolicy(
          options.platformRoot,
          { allowUserMcpServers: body.allowUserMcpServers },
          { securedMode: options.authEnabled },
        );
        return sendData(reply, { mcpPolicy });
      },
    );

    // ── Platform-owned MCP Proposals (ADR-0068 / S-429) ────────────────────
    app.get<{ Querystring: { scope?: string; projectId?: string } }>(
      "/api/v1/platform/mcp/proposals",
      async (request, reply) => {
        const scope = parseProposalScope(request.query?.scope);
        if (!scope) {
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform' or 'project'"));
        }
        const projectId = request.query?.projectId?.trim() || undefined;
        const authorized = await authorize(request, reply, scope, projectId, false);
        if (!authorized) {
          return reply;
        }
        const list = await proposals.list({
          scope,
          ...(scope === "project" && projectId ? { projectId } : {}),
          tenantId: authorized.tenantId,
        });
        return sendData(reply, { proposals: list.map(toPublicProposal) });
      },
    );

    app.post<{ Body: McpProposalBody }>(
      "/api/v1/platform/mcp/proposals",
      async (request, reply) => {
        const body = isRecord(request.body) ? request.body : {};
        const scope = parseProposalScope(body.scope);
        if (!scope) {
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform' or 'project'"));
        }
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() || undefined : undefined;
        // Proposing is allowed for delegated tokens / agents (approval always requires a human browser-operator!).
        const authorized = await authorize(request, reply, scope, projectId, true, { allowDelegatedProposal: true });
        if (!authorized) {
          return reply;
        }
        const operation = typeof body.operation === "string" ? (body.operation as McpProposalOperation) : ("" as McpProposalOperation);
        const serverId = typeof body.serverId === "string" ? body.serverId.trim() : "";
        try {
          const projectPaths = scope === "project" ? await resolveProjectPaths(projectId!) : undefined;
          const record = await proposals.create({
            scope,
            ...(projectId ? { projectId } : {}),
            ...(projectPaths ? { projectRoot: projectPaths.projectRoot, projectStateFile: projectPaths.filePath } : {}),
            tenantId: authorized.tenantId,
            requestedByActorId: authorized.userId || "anonymous",
            operation,
            serverId,
            config: body.config,
            ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
            ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
          });
          return sendData(reply, { proposal: toPublicProposal(record) });
        } catch (error) {
          if (error instanceof McpProposalError) {
            return sendEnvelope(reply, createErrorEnvelope(error.code, { message: error.message }));
          }
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
      },
    );

    app.post<{ Params: { id: string } }>(
      "/api/v1/platform/mcp/proposals/:id/approve",
      async (request, reply) => {
        // Load stored proposal FIRST and authorize strictly against record.scope/record.projectId
        // (never trust client-supplied scope/projectId).
        const existing = await proposals.get(request.params.id);
        if (!existing) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
              message: `MCP proposal "${request.params.id}" was not found.`,
            }),
          );
        }
        const authorized = await authorize(request, reply, existing.scope, existing.projectId, true, {
          strictProposalDecision: true,
        });
        if (!authorized) {
          return reply;
        }
        const rbac = options.getRbac?.();
        if (options.authEnabled) {
          const decisionAllowed = await authorizeMcpProposalActor({
            principal: authorized.principal,
            proposal: existing,
            pdp: rbac?.pdp,
            bootstrapTenantId: rbac?.bootstrapTenantId,
            multiTenantHost: options.multiTenantHost,
            authEnabled: options.authEnabled,
          });
          if (!decisionAllowed) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: {
                  permission: existing.scope === "platform" ? PERMISSIONS.PLATFORM_SETTINGS_WRITE : PERMISSIONS.PLUGINS_WRITE,
                },
                message: "Caller is not authorized to approve this MCP server proposal.",
              }),
            );
          }
        }
        if (existing.tenantId !== authorized.tenantId) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
              message: `MCP proposal "${request.params.id}" was not found.`,
            }),
          );
        }
        try {
          const record = await proposals.approve(request.params.id, authorized.userId);
          return sendData(reply, { proposal: toPublicProposal(record) });
        } catch (error) {
          if (error instanceof McpProposalError) {
            return sendEnvelope(reply, createErrorEnvelope(error.code, { message: error.message }));
          }
          if (error instanceof McpTargetError) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "external MCP target" },
                message: error.message,
              }),
            );
          }
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
      },
    );

    app.post<{ Params: { id: string } }>(
      "/api/v1/platform/mcp/proposals/:id/decline",
      async (request, reply) => {
        const existing = await proposals.get(request.params.id);
        if (!existing) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
              message: `MCP proposal "${request.params.id}" was not found.`,
            }),
          );
        }
        const authorized = await authorize(request, reply, existing.scope, existing.projectId, true, {
          strictProposalDecision: true,
        });
        if (!authorized) {
          return reply;
        }
        const rbac = options.getRbac?.();
        if (options.authEnabled) {
          const decisionAllowed = await authorizeMcpProposalActor({
            principal: authorized.principal,
            proposal: existing,
            pdp: rbac?.pdp,
            bootstrapTenantId: rbac?.bootstrapTenantId,
            multiTenantHost: options.multiTenantHost,
            authEnabled: options.authEnabled,
          });
          if (!decisionAllowed) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: {
                  permission: existing.scope === "platform" ? PERMISSIONS.PLATFORM_SETTINGS_WRITE : PERMISSIONS.PLUGINS_WRITE,
                },
                message: "Caller is not authorized to decline this MCP server proposal.",
              }),
            );
          }
        }
        if (existing.tenantId !== authorized.tenantId) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
              message: `MCP proposal "${request.params.id}" was not found.`,
            }),
          );
        }
        try {
          const record = await proposals.decline(request.params.id, authorized.userId);
          return sendData(reply, { proposal: toPublicProposal(record) });
        } catch (error) {
          if (error instanceof McpProposalError) {
            return sendEnvelope(reply, createErrorEnvelope(error.code, { message: error.message }));
          }
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
      },
    );
  };
}
