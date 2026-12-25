/**
 * @module @kb-labs/host-app/platform-mcp-routes
 *
 * Host-owned platform & project MCP server registry routes (ADR-0067):
 *
 *   - `GET    /api/v1/platform/mcp/servers?scope=platform|project&projectId=...`
 *   - `PUT    /api/v1/platform/mcp/servers`
 *   - `DELETE /api/v1/platform/mcp/servers/:id?scope=platform|project&projectId=...`
 *   - `POST   /api/v1/platform/mcp/test`
 *
 * Security invariants:
 *   - `scope: "platform"`: PDP-authorized `platform-settings:read` on GET, and
 *     `platform-settings:write` + human `browser-operator` + same-origin/CSRF
 *     on PUT/DELETE/POST test.
 *   - `scope: "project"`: PDP-authorized resource-scoped `projects:read` +
 *     (`plugins:write` or `platform-settings:write`) on target `projectId`,
 *     plus human `browser-operator` + same-origin/CSRF on mutations/test.
 *   - Local mode still requires verified origin/CSRF and rejects delegated
 *     non-human credential sources on mutations.
 *   - Secret values are never stored or returned: only `${KB_MCP_*}` references
 *     are accepted, resolved exclusively inside the trusted discovery client.
 *   - Target validation and discovery share `@kb-labs/core-config/mcp-target-policy`
 *     (no `stdio` escape hatch in `securedMode`, strict SSRF/SSE checks,
 *     sanitized subprocess env, cursor-paginated `tools/list`).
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
  readMcpServersFile,
  readPlatformMcpServers,
  removeMcpServerFromFile,
  removePlatformMcpServer,
  saveMcpServerToFile,
  savePlatformMcpServer,
  type BuiltinMcpEndpoint,
  type McpScope,
  type McpServerConfig,
} from "@kb-labs/core-config";
import { createErrorEnvelope } from "@kb-labs/core-platform";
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
import { buildHostPrincipalFromRequest } from "./projects-routes.js";

const COOKIE_ACCESS = "kb_access";
const COOKIE_CSRF = "kb_csrf";

export interface PlatformMcpRoutesOptions {
  readonly platformRoot: string;
  readonly registry: IProjectRegistry;
  readonly authEnabled: boolean;
  readonly env?: NodeJS.ProcessEnv;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseScope(raw: unknown): McpScope | undefined {
  if (raw === undefined || raw === "") {
    return "platform";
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

function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) {
    return false;
  }
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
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

export function createPlatformMcpRoutes(options: PlatformMcpRoutesOptions): HostRoutes {
  const env = options.env ?? process.env;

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
      const decision = await pdp.authorize({
        principal,
        action,
        resource,
      });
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
  ): Promise<AuthenticatedPrincipal | null> {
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

    if (write) {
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

    const principal = buildHostPrincipalFromRequest(request, rbac?.bootstrapTenantId ?? "local");
    if (write && options.authEnabled) {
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
      return principal;
    }

    // scope === 'project'
    if (!projectId) {
      sendEnvelope(reply, invalidBody("projectId", "is required for project scope"));
      return null;
    }
    const resource = { type: "project" as const, projectId, scope: "project" as const };
    const canReadProject = await checkRbacAction(
      principal,
      auth,
      rbac?.pdp,
      PERMISSIONS.PROJECTS_READ,
      resource,
    );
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
    const canPluginsWrite = await checkRbacAction(
      principal,
      auth,
      rbac?.pdp,
      PERMISSIONS.PLUGINS_WRITE,
      resource,
    );
    const canPlatformWrite = canPluginsWrite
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
    return principal;
  }

  async function resolveProjectFile(projectId: string): Promise<{ filePath: string; projectRoot: string }> {
    const context = await resolveProjectExecutionContext(options.registry, projectId);
    return {
      filePath: resolveRuntimeStatePath(context.projectRoot, ["agents", "mcp-servers.json"]),
      projectRoot: context.projectRoot,
    };
  }

  function trustedBuiltinUrlFor(
    scope: McpScope,
    projectId: string | undefined,
  ): string | undefined {
    if (scope !== "project" || !projectId) {
      return undefined;
    }
    // Derive trust exclusively from the configured gateway address — NEVER request Host header.
    return buildBuiltinEndpoint(projectId, options.getGatewayOrigin?.())?.url;
  }

  return async (app: FastifyInstance): Promise<void> => {
    app.get<{ Querystring: { scope?: string; projectId?: string } }>(
      "/api/v1/platform/mcp/servers",
      async (request, reply) => {
        const scope = parseScope(request.query?.scope);
        if (!scope) {
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform' or 'project'"));
        }
        const projectId = request.query?.projectId?.trim() || undefined;
        const principal = await authorize(request, reply, scope, projectId, false);
        if (!principal) {
          return;
        }
        const auth = requestAuthContext(request);
        const mcpAuthRequired = options.authEnabled || env.KB_MCP_LOCAL_AUTH !== "optional";
        const canMintTokens = Boolean(
          !auth
          || (!isDelegatedOrNonHumanSource(auth.source) && auth.type !== "machine")
          || !options.authEnabled,
        );

        try {
          const platformServers = await readPlatformMcpServers(options.platformRoot);
          if (scope === "platform") {
            const builtin = projectId ? buildBuiltinEndpoint(projectId, options.getGatewayOrigin?.()) : undefined;
            return sendData(reply, {
              scope,
              servers: platformServers,
              inheritedPlatformServers: [],
              ...(projectId ? { projectId, ...(builtin ? { builtin } : {}) } : {}),
              securedMode: options.authEnabled,
              mcpAuthRequired,
              canMintTokens,
            });
          }

          const { filePath } = await resolveProjectFile(projectId!);
          const projectServers = await readMcpServersFile(filePath);
          const effectiveServers = mergePlatformAndProjectMcpServers(platformServers, projectServers);
          const builtin = buildBuiltinEndpoint(projectId!, options.getGatewayOrigin?.());
          return sendData(reply, {
            scope,
            projectId,
            servers: projectServers,
            inheritedPlatformServers: platformServers,
            effectiveServers,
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
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform' or 'project'"));
        }
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() || undefined : undefined;
        const principal = await authorize(request, reply, scope, projectId, true);
        if (!principal) {
          return;
        }

        const parsed = mcpServerConfigSchema.safeParse(body.config);
        if (!parsed.success) {
          return sendEnvelope(
            reply,
            invalidBody("config", parsed.error.issues[0]?.message ?? "invalid MCP server config"),
          );
        }

        try {
          await assertSafeMcpTarget(parsed.data, {
            securedMode: options.authEnabled,
            trustedBuiltinUrl: trustedBuiltinUrlFor(scope, projectId),
          });
          if (scope === "platform") {
            const saved = await savePlatformMcpServer(options.platformRoot, parsed.data);
            return sendData(reply, { scope, server: saved });
          }
          const { filePath } = await resolveProjectFile(projectId!);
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
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform' or 'project'"));
        }
        const projectId = request.query?.projectId?.trim() || undefined;
        const principal = await authorize(request, reply, scope, projectId, true);
        if (!principal) {
          return;
        }
        const serverId = request.params?.id?.trim();
        if (!serverId || !/^[a-zA-Z0-9_-]{1,100}$/.test(serverId)) {
          return sendEnvelope(reply, invalidBody("id", "must be a valid MCP server ID"));
        }
        try {
          const removed = scope === "platform"
            ? await removePlatformMcpServer(options.platformRoot, serverId)
            : await removeMcpServerFromFile((await resolveProjectFile(projectId!)).filePath, serverId);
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
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform' or 'project'"));
        }
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() || undefined : undefined;
        const principal = await authorize(request, reply, scope, projectId, true);
        if (!principal) {
          return;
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
            if (scope === "project" && projectId) {
              cwd = (await resolveProjectFile(projectId)).projectRoot;
            }
          } else if (typeof body.id === "string" && body.id.trim()) {
            const targetId = body.id.trim();
            if (scope === "platform") {
              targetConfig = (await readPlatformMcpServers(options.platformRoot)).find((s) => s.id === targetId);
            } else {
              const resolved = await resolveProjectFile(projectId!);
              cwd = resolved.projectRoot;
              const projectServers = await readMcpServersFile(resolved.filePath);
              targetConfig = projectServers.find((s) => s.id === targetId)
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
  };
}
