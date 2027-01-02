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

import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  permissionSetAllows,
  type AuthenticatedPrincipal,
} from "@kb-labs/core-contracts";
import {
  McpTargetError,
  assertSafeMcpTarget,
  assertSafeMcpUrl,
  mcpCatalogFeedSchema,
  mcpServerConfigSchema,
  mergeEffectiveMcpServers,
  mergePlatformAndProjectMcpServers,
  parseMcpJsonImport,
  readMcpPolicy,
  readMcpServersFile,
  readPlatformMcpServers,
  removeMcpServerFromFile,
  removePlatformMcpServer,
  resolveMcpSecretRefs,
  saveMcpPolicy,
  saveMcpServerToFile,
  savePlatformMcpServer,
  userMcpServersPath,
  type BuiltinMcpEndpoint,
  type McpPolicyConfig,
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
  type SessionsStore,
  type UnifiedPolicyDecisionPoint,
  type UsersStore,
} from "@kb-labs/gateway-auth";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import { invalidBody, sendData, sendEnvelope } from "./envelope.js";
import { McpCatalogService } from "./mcp-catalog-service.js";
import { discoverMcpTools, executeHostMcpRpc, McpUpstreamAuthError, sanitizeMcpValue } from "./mcp-discovery-client.js";
import {
  McpOAuthError,
  McpOAuthService,
  computeMcpServerFingerprint,
  sanitizeOAuthReturnPath,
} from "./mcp-oauth-service.js";
import {
  McpTokenVault,
  McpVaultError,
  type McpOAuthGrantIdentity,
  type McpOAuthGrantKind,
  type McpOAuthGrantStatus,
} from "./mcp-token-vault.js";
import {
  McpProposalError,
  McpServerProposalService,
  toPublicProposal,
  type McpProposalOperation,
  type McpProposalScope,
  type McpServerProposalRecord,
} from "./mcp-server-proposals.js";
import { buildHostPrincipalFromRequest } from "./projects-routes.js";
import {
  ExternalMcpClientError,
  inspectExternalMcpClients,
  installExternalMcpClient,
  isManagedExternalMcpClient,
  parseExternalMcpTokenMode,
  removeExternalMcpClient,
  type ExternalMcpClientsOptions,
} from "./external-mcp-clients.js";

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
const COOKIE_OAUTH_TX = "kb_mcp_oauth_tx";
const OAUTH_CALLBACK_PATH = "/api/v1/platform/mcp/oauth/callback";

export function resolveMultiTenantHostFlag(
  effectiveConfig: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.KB_MULTI_TENANT === "true" || env.KB_TENANCY_MODE === "multi") {
    return true;
  }
  const gateway = isRecord(effectiveConfig?.gateway) ? effectiveConfig.gateway : undefined;
  const tenants = isRecord(gateway?.tenants) ? gateway.tenants : undefined;
  if (!tenants) {
    return false;
  }
  if (tenants.mode === "multi" || tenants.enabled === true) {
    return true;
  }
  if (typeof tenants.pattern === "string" && tenants.pattern.trim().length > 0) {
    return true;
  }
  if (typeof tenants.subdomainPattern === "string" && tenants.subdomainPattern.trim().length > 0) {
    return true;
  }
  if (Array.isArray(tenants.list) && tenants.list.length > 1) {
    return true;
  }
  if (isRecord(tenants.byId) && Object.keys(tenants.byId).length > 1) {
    return true;
  }
  return false;
}

export interface PluginMcpCapabilityManifestEntry {
  readonly pluginId: string;
  readonly manifest: {
    readonly permissions?: {
      readonly platform?: {
        readonly mcp?: {
          readonly discover?: boolean;
          readonly call?: boolean | ReadonlyArray<{ readonly serverId: string; readonly tools?: readonly string[] }>;
        };
      };
    };
  };
}

export interface PlatformMcpRoutesOptions {
  readonly localBuiltin?: import("./local-builtin-access.js").LocalBuiltinAccess;
  readonly platformRoot: string;
  readonly registry: IProjectRegistry;
  readonly authEnabled: boolean;
  readonly multiTenantHost?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly docs?: IDocumentDatabase;
  readonly activity?: ActivityService;
  readonly proposalService?: McpServerProposalService;
  readonly tokenVault?: McpTokenVault;
  readonly oauthService?: McpOAuthService;
  readonly catalogService?: McpCatalogService;
  readonly getGatewayOrigin?: () => string | undefined;
  readonly getInternalSecret?: () => string | undefined;
  readonly getPluginManifests?: () => ReadonlyArray<PluginMcpCapabilityManifestEntry>;
  readonly getRbac?: () => {
    readonly pdp?: UnifiedPolicyDecisionPoint;
    readonly users?: Pick<UsersStore, "getById">;
    readonly sessions?: Pick<SessionsStore, "hasActiveFamily">;
    readonly bootstrapTenantId?: string;
  } | undefined;
  readonly verifyProjectRuntimeToken?: (projectId: string, token: string) => boolean;
  readonly externalMcpClients?: ExternalMcpClientsOptions;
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
  allowSharedOAuthGrants?: unknown;
  allowedRemoteDomains?: unknown;
  allowedCatalogSources?: unknown;
  catalogFeeds?: unknown;
}

interface McpImportBody {
  scope?: unknown;
  projectId?: unknown;
  json?: unknown;
}

interface McpOAuthStartBody {
  scope?: unknown;
  projectId?: unknown;
  serverId?: unknown;
  grantKind?: unknown;
  returnPath?: unknown;
}

interface McpExecuteBody {
  projectId?: unknown;
  serverId?: unknown;
  method?: unknown;
  params?: unknown;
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

const LOCAL_FORWARDING_HEADERS = [
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-forwarded-server",
  "x-original-forwarded-for",
  "x-cluster-client-ip",
  "via",
  "cf-connecting-ip",
  "true-client-ip",
  "fly-client-ip",
  "x-proxy-user",
  "x-remote-user",
  "x-auth-request-user",
] as const;

const LOOPBACK_IPV4_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

function isStrictLoopbackIp(ip: string | undefined): boolean {
  if (!ip) {
    return false;
  }
  const normalized = ip.toLowerCase();
  return (
    normalized === "::1"
    || LOOPBACK_IPV4_RE.test(normalized)
    || (normalized.startsWith("::ffff:") && LOOPBACK_IPV4_RE.test(normalized.slice(7)))
  );
}

function isStrictLoopbackHostHeader(request: FastifyRequest): boolean {
  const rawHeaders = request.raw?.rawHeaders;
  if (Array.isArray(rawHeaders)) {
    let hostCount = 0;
    for (let i = 0; i < rawHeaders.length; i += 2) {
      if (rawHeaders[i]?.toLowerCase() === "host") {
        hostCount += 1;
        if (hostCount > 1) {
          return false;
        }
      }
    }
  }
  const hostHeader = request.headers.host;
  if (typeof hostHeader !== "string" || !hostHeader || hostHeader.trim() !== hostHeader) {
    return false;
  }
  if (/[\s/?#@\\]/.test(hostHeader)) {
    return false;
  }
  try {
    const parsed = new URL(`http://${hostHeader}`);
    if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
      return false;
    }
    const rawHostname = parsed.hostname.toLowerCase();
    const unbracketed =
      rawHostname.startsWith("[") && rawHostname.endsWith("]")
        ? rawHostname.slice(1, -1)
        : rawHostname;
    return unbracketed === "localhost" || isStrictLoopbackIp(unbracketed);
  } catch {
    return false;
  }
}

function hasAnyForwardingHeader(headers: FastifyRequest["headers"]): boolean {
  for (const name of LOCAL_FORWARDING_HEADERS) {
    if (headers[name] !== undefined) {
      return true;
    }
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase().startsWith("x-forwarded-") && headers[key] !== undefined) {
      return true;
    }
  }
  return false;
}

function isLoopbackIp(ip: string | undefined): boolean {
  return isStrictLoopbackIp(ip);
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

function buildOAuthTxCookie(token: string, request: FastifyRequest, maxAgeSeconds: number): string {
  const fwdProto = typeof request.headers["x-forwarded-proto"] === "string"
    ? request.headers["x-forwarded-proto"].split(",")[0]?.trim()
    : undefined;
  const isSecure = request.protocol === "https" || fwdProto === "https";
  return `${COOKIE_OAUTH_TX}=${encodeURIComponent(token)}; Path=${OAUTH_CALLBACK_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${isSecure ? "; Secure" : ""}`;
}

function hashOAuthTxToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function collectMcpSecrets(
  config: McpServerConfig,
  env: NodeJS.ProcessEnv,
  activeToken?: string,
): string[] {
  const out: string[] = [];
  if (activeToken) {
    out.push(activeToken);
  }
  try {
    for (const val of Object.values(resolveMcpSecretRefs(config.headerRefs, env))) {
      if (val) {
        out.push(val);
      }
    }
  } catch {
    // Ignore missing env refs when building best-effort redaction set.
  }
  try {
    for (const val of Object.values(resolveMcpSecretRefs(config.envRefs, env))) {
      if (val) {
        out.push(val);
      }
    }
  } catch {
    // Ignore missing env refs when building best-effort redaction set.
  }
  return out;
}

function sanitizeMcpRpcResult(
  method: "tools/list" | "tools/call",
  raw: unknown,
  allowedTools: readonly string[],
  secrets: readonly string[],
): unknown {
  if (!isRecord(raw)) {
    return method === "tools/list" ? { tools: [] } : { content: [] };
  }
  if (method === "tools/list") {
    const allowedSet = new Set(allowedTools);
    const tools = Array.isArray(raw.tools)
      ? raw.tools
          .filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.name === "string" && allowedSet.has(entry.name))
          .map((entry) => sanitizeMcpValue(entry, secrets))
      : [];
    return {
      tools,
      ...(typeof raw.nextCursor === "string"
        ? { nextCursor: sanitizeMcpValue(raw.nextCursor, secrets) }
        : {}),
    };
  }
  const content = Array.isArray(raw.content)
    ? sanitizeMcpValue(raw.content, secrets)
    : [];
  const structured =
    raw.structuredContent !== undefined
      ? sanitizeMcpValue(raw.structuredContent, secrets)
      : undefined;
  return {
    content,
    ...(raw.isError === true ? { isError: true } : {}),
    ...(structured !== undefined ? { structuredContent: structured } : {}),
  };
}

function headerString(request: FastifyRequest, name: string): string | undefined {
  const raw = request.headers[name];
  if (Array.isArray(raw)) {
    return raw[0]?.trim() || undefined;
  }
  return typeof raw === "string" ? raw.trim() || undefined : undefined;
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

  const vault =
    options.tokenVault
    ?? new McpTokenVault({
      platformRoot: options.platformRoot,
      securedMode: options.authEnabled,
      env,
    });

  const oauth =
    options.oauthService
    ?? new McpOAuthService({
      vault,
      securedMode: options.authEnabled,
      env,
      getGatewayOrigin: () => options.getGatewayOrigin?.(),
      getAllowedDomains: async () => (await readMcpPolicy(options.platformRoot, { securedMode: options.authEnabled })).allowedRemoteDomains,
    });

  const catalog =
    options.catalogService
    ?? new McpCatalogService({ securedMode: options.authEnabled });

  async function buildOAuthStatusMap(
    servers: readonly McpServerConfig[],
    scope: McpScope,
    tenantId: string,
    userId: string,
    projectId: string | undefined,
  ): Promise<Record<string, { personal?: McpOAuthGrantStatus; shared?: McpOAuthGrantStatus }>> {
    const out: Record<string, { personal?: McpOAuthGrantStatus; shared?: McpOAuthGrantStatus }> = {};
    for (const server of servers) {
      if (server.auth?.type !== "oauth") {
        continue;
      }
      const effectiveSource = (server as { source?: McpScope }).source ?? scope;
      const grantProjectId = effectiveSource === "platform" ? undefined : projectId;
      const fingerprint = computeMcpServerFingerprint(server);
      const entry: { personal?: McpOAuthGrantStatus; shared?: McpOAuthGrantStatus } = {};
      if (userId) {
        const personal = await oauth
          .getGrantStatus(
            {
              tenantId,
              scope: effectiveSource,
              ...(grantProjectId ? { projectId: grantProjectId } : {}),
              userId,
              serverId: server.id,
              grantKind: "per-user",
            },
            fingerprint,
          )
          .catch(() => null);
        if (personal) {
          entry.personal = personal;
        }
      }
      if (effectiveSource !== "user" && server.auth.credentialMode === "shared-optional") {
        const shared = await oauth
          .getGrantStatus(
            {
              tenantId,
              scope: effectiveSource,
              ...(grantProjectId ? { projectId: grantProjectId } : {}),
              serverId: server.id,
              grantKind: "service-account",
            },
            fingerprint,
          )
          .catch(() => null);
        if (shared) {
          entry.shared = shared;
        }
      }
      if (entry.personal || entry.shared) {
        out[server.id] = entry;
      }
    }
    return out;
  }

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
    opts?: { allowDelegatedProposal?: boolean; strictProposalDecision?: boolean; allowProjectMember?: boolean },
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

    if (scope === "user" || opts?.allowProjectMember) {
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
        const canMintTokens = options.authEnabled
          ? Boolean(auth && !isDelegatedOrNonHumanSource(auth.source) && auth.type !== "machine")
          : permissionSetAllows(auth?.permissions ?? [WILDCARD_PERMISSION], PERMISSIONS.ACCOUNT_WRITE);

        try {
          const [platformServers, mcpPolicy] = await Promise.all([
            readPlatformMcpServers(options.platformRoot),
            readMcpPolicy(options.platformRoot, { securedMode: options.authEnabled }),
          ]);
          if (scope === "platform") {
            const builtin = projectId ? buildBuiltinEndpoint(projectId, options.getGatewayOrigin?.()) : undefined;
            const oauthStatus = await buildOAuthStatusMap(platformServers, "platform", authorized.tenantId, authorized.userId, undefined);
            return sendData(reply, {
              scope,
              servers: platformServers,
              inheritedPlatformServers: [],
              oauthStatus,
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
            const oauthStatus = await buildOAuthStatusMap(userServers, "user", authorized.tenantId, authorized.userId, projectId);
            // P1 #3 & P1-9: Never leak shared server configs or admin catalog feed URLs
            // to personal-scope readers who only hold `projects:read`.
            return sendData(reply, {
              scope,
              projectId,
              servers: userServers,
              sharedServerIds: sharedServers.map((s) => s.id),
              oauthStatus,
              mcpPolicy: {
                allowUserMcpServers: mcpPolicy.allowUserMcpServers,
                allowSharedOAuthGrants: mcpPolicy.allowSharedOAuthGrants,
              },
              ...(builtin ? { builtin } : {}),
              securedMode: options.authEnabled,
              mcpAuthRequired,
              canMintTokens,
            });
          }

          const effectiveServers = mergePlatformAndProjectMcpServers(platformServers, projectServers);
          const oauthStatus = await buildOAuthStatusMap(effectiveServers, "project", authorized.tenantId, authorized.userId, projectId);
          return sendData(reply, {
            scope,
            projectId,
            servers: projectServers,
            inheritedPlatformServers: platformServers,
            effectiveServers,
            oauthStatus,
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
          const mcpPolicy = await readMcpPolicy(options.platformRoot, { securedMode: options.authEnabled });
          await assertSafeMcpTarget(parsed.data, {
            securedMode: options.authEnabled,
            trustedBuiltinUrl: trustedBuiltinUrlFor(scope, projectId),
            ...(mcpPolicy.allowedRemoteDomains.length > 0 ? { allowedDomains: mcpPolicy.allowedRemoteDomains } : {}),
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
          if (removed && scope === "project" && projectId && serverId === "kb-labs") {
            await options.localBuiltin?.disconnect(projectId);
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
          const mcpPolicy = await readMcpPolicy(options.platformRoot, { securedMode: options.authEnabled });
          let extraHeaders: Record<string, string> | undefined;
          if (targetConfig.auth?.type === "oauth") {
            // Only attach stored OAuth credentials when testing a saved server whose
            // config fingerprint matches the authorized grant (Astra P0-2).
            let savedConfig: (McpServerConfig & { source: McpScope }) | undefined;
            if (scope === "platform") {
              const found = (await readPlatformMcpServers(options.platformRoot)).find((s) => s.id === targetConfig!.id);
              savedConfig = found ? { ...found, source: "platform" } : undefined;
            } else {
              const resolved = await resolveProjectPaths(projectId!);
              const userServers = scope === "user"
                ? await readMcpServersFile(userMcpServersPath(resolved.stateDir, authorized.tenantId, authorized.userId))
                : [];
              const projectServers = await readMcpServersFile(resolved.filePath);
              const platformServers = await readPlatformMcpServers(options.platformRoot);
              const eff = mergeEffectiveMcpServers(platformServers, projectServers, userServers);
              savedConfig = eff.find((s) => s.id === targetConfig!.id);
            }
            const targetFingerprint = computeMcpServerFingerprint(targetConfig);
            const savedFingerprint = savedConfig ? computeMcpServerFingerprint(savedConfig) : undefined;
            if (!savedConfig || savedFingerprint !== targetFingerprint) {
              return sendEnvelope(
                reply,
                createErrorEnvelope("KB_AUTH_REQUIRED", {
                  details: { gatewayUrl: request.url, reason: "KB_MCP_OAUTH_REQUIRED" },
                  message: "Save this MCP server configuration and complete OAuth authorization before testing.",
                }),
              );
            }
            const grantScope: McpScope = savedConfig.source;
            const grantProjectId = grantScope === "platform" ? undefined : projectId;
            const personalToken = await oauth
              .getValidAccessToken(
                {
                  tenantId: authorized.tenantId,
                  scope: grantScope,
                  ...(grantProjectId ? { projectId: grantProjectId } : {}),
                  userId: authorized.userId,
                  serverId: savedConfig.id,
                  grantKind: "per-user",
                },
                savedFingerprint,
              )
              .catch(() => null);
            const sharedAllowed =
              grantScope !== "user"
              && mcpPolicy.allowSharedOAuthGrants
              && savedConfig.auth?.credentialMode === "shared-optional";
            const sharedToken = !personalToken && sharedAllowed
              ? await oauth
                  .getValidAccessToken(
                    {
                      tenantId: authorized.tenantId,
                      scope: grantScope,
                      ...(grantProjectId ? { projectId: grantProjectId } : {}),
                      serverId: savedConfig.id,
                      grantKind: "service-account",
                    },
                    savedFingerprint,
                  )
                  .catch(() => null)
              : null;
            const bearer = personalToken ?? sharedToken;
            if (!bearer) {
              return sendEnvelope(
                reply,
                createErrorEnvelope("KB_AUTH_REQUIRED", {
                  details: { gatewayUrl: request.url, reason: "KB_MCP_OAUTH_REQUIRED" },
                  message: `OAuth authorization is required before testing "${targetConfig.name}".`,
                }),
              );
            }
            extraHeaders = { Authorization: `Bearer ${bearer}` };
          }
          if (!options.authEnabled && (!targetConfig.auth || targetConfig.auth.type === "none") && scope === "project" && projectId
            && targetConfig.id === "kb-labs" && options.localBuiltin
            && !isDelegatedOrNonHumanSource(requestAuthContext(request)?.source)) {
            const grant = await options.localBuiltin.token(authorized.principal, projectId, targetConfig);
            if (grant) { extraHeaders = { Authorization: `Bearer ${grant}` }; }
          }
          const discovery = await discoverMcpTools(targetConfig, {
            securedMode: options.authEnabled,
            env,
            cwd,
            trustedBuiltinUrl: trustedBuiltinUrlFor(scope, projectId),
            ...(extraHeaders ? { extraHeaders } : {}),
            ...(mcpPolicy.allowedRemoteDomains.length > 0 ? { allowedDomains: mcpPolicy.allowedRemoteDomains } : {}),
          });
          const secrets = collectMcpSecrets(
            targetConfig,
            env,
            extraHeaders?.Authorization?.replace(/^Bearer\s+/i, ""),
          );
          return sendData(reply, { discovery: sanitizeMcpValue(discovery, secrets) });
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
          if (error instanceof McpUpstreamAuthError) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_SERVICE_UNAVAILABLE", {
                message: error.status === 401
                  ? "MCP server requires authorization. Authorize the MCP connection and test again."
                  : "MCP server denied access. Check the MCP connection credentials and permissions, then test again.",
              }),
            );
          }
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_SERVICE_UNAVAILABLE", {
              message: "MCP server connection or discovery failed.",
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
        const patch: McpPolicyConfig = {};
        if (body.allowUserMcpServers !== undefined) {
          if (typeof body.allowUserMcpServers !== "boolean") {
            return sendEnvelope(reply, invalidBody("allowUserMcpServers", "must be a boolean"));
          }
          patch.allowUserMcpServers = body.allowUserMcpServers;
        }
        if (body.allowSharedOAuthGrants !== undefined) {
          if (typeof body.allowSharedOAuthGrants !== "boolean") {
            return sendEnvelope(reply, invalidBody("allowSharedOAuthGrants", "must be a boolean"));
          }
          patch.allowSharedOAuthGrants = body.allowSharedOAuthGrants;
        }
        if (body.allowedRemoteDomains !== undefined) {
          if (!Array.isArray(body.allowedRemoteDomains) || !body.allowedRemoteDomains.every((d) => typeof d === "string")) {
            return sendEnvelope(reply, invalidBody("allowedRemoteDomains", "must be an array of domain strings"));
          }
          patch.allowedRemoteDomains = body.allowedRemoteDomains;
        }
        if (body.allowedCatalogSources !== undefined) {
          if (!Array.isArray(body.allowedCatalogSources) || !body.allowedCatalogSources.every((s) => typeof s === "string")) {
            return sendEnvelope(reply, invalidBody("allowedCatalogSources", "must be an array of source ID strings"));
          }
          patch.allowedCatalogSources = body.allowedCatalogSources;
        }
        if (body.catalogFeeds !== undefined) {
          if (!Array.isArray(body.catalogFeeds)) {
            return sendEnvelope(reply, invalidBody("catalogFeeds", "must be an array of feed objects"));
          }
          const validatedFeeds = [];
          for (const entry of body.catalogFeeds) {
            const parsedFeed = mcpCatalogFeedSchema.safeParse(entry);
            if (!parsedFeed.success) {
              return sendEnvelope(
                reply,
                invalidBody("catalogFeeds", parsedFeed.error.issues[0]?.message ?? "invalid feed entry"),
              );
            }
            if (parsedFeed.data.enabled) {
              try {
                await assertSafeMcpUrl(parsedFeed.data.url, { securedMode: options.authEnabled });
              } catch (err) {
                if (err instanceof McpTargetError) {
                  return sendEnvelope(
                    reply,
                    createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                      details: { permission: "catalog feed URL" },
                      message: err.message,
                    }),
                  );
                }
                throw err;
              }
            }
            validatedFeeds.push(parsedFeed.data);
          }
          patch.catalogFeeds = validatedFeeds;
        }
        if (Object.keys(patch).length === 0) {
          return sendEnvelope(reply, invalidBody("policy", "provide at least one policy field to update"));
        }
        const mcpPolicy = await saveMcpPolicy(
          options.platformRoot,
          patch,
          { securedMode: options.authEnabled },
        );
        return sendData(reply, { mcpPolicy });
      },
    );

    // ── Marketplace MCP Server Catalog (ADR-0069 / S-436) ──────────────────
    app.get<{ Querystring: { q?: string } }>(
      "/api/v1/platform/mcp/catalog",
      async (request, reply) => {
        const auth = requestAuthContext(request);
        if (!auth && options.authEnabled) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_REQUIRED", {
              details: { gatewayUrl: request.url },
              message: "Authentication required.",
            }),
          );
        }
        const mcpPolicy = await readMcpPolicy(options.platformRoot, { securedMode: options.authEnabled });
        const snapshot = await catalog.getCatalog(mcpPolicy, request.query?.q);
        return sendData(reply, snapshot);
      },
    );

    // ── mcp.json Import Preview & Apply (ADR-0069 / S-438) ─────────────────
    app.post<{ Body: McpImportBody }>(
      "/api/v1/platform/mcp/import/preview",
      async (request, reply) => {
        const body = isRecord(request.body) ? request.body : {};
        const scope = parseScope(body.scope);
        if (!scope) {
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform', 'project', or 'user'"));
        }
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() || undefined : undefined;
        const authorized = await authorize(request, reply, scope, projectId, false);
        if (!authorized) {
          return reply;
        }
        if (typeof body.json !== "string") {
          return sendEnvelope(reply, invalidBody("json", "must be a JSON string"));
        }
        const mcpPolicy = await readMcpPolicy(options.platformRoot, { securedMode: options.authEnabled });
        const preview = parseMcpJsonImport(body.json, {
          securedMode: options.authEnabled,
          scope,
          ...(mcpPolicy.allowedRemoteDomains.length > 0 ? { allowedDomains: mcpPolicy.allowedRemoteDomains } : {}),
        });
        return sendData(reply, preview);
      },
    );

    app.post<{ Body: McpImportBody }>(
      "/api/v1/platform/mcp/import",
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
        if (typeof body.json !== "string") {
          return sendEnvelope(reply, invalidBody("json", "must be a JSON string"));
        }
        const mcpPolicy = await readMcpPolicy(options.platformRoot, { securedMode: options.authEnabled });
        const parsed = parseMcpJsonImport(body.json, {
          securedMode: options.authEnabled,
          scope,
          ...(mcpPolicy.allowedRemoteDomains.length > 0 ? { allowedDomains: mcpPolicy.allowedRemoteDomains } : {}),
        });
        const imported: McpServerConfig[] = [];
        const issues = [...parsed.issues];
        const sharedIds = new Set<string>();
        let projectFile: string | undefined;
        let stateDir: string | undefined;
        if (scope !== "platform") {
          const resolved = await resolveProjectPaths(projectId!);
          projectFile = resolved.filePath;
          stateDir = resolved.stateDir;
          if (scope === "user") {
            const [platformServers, projectServers] = await Promise.all([
              readPlatformMcpServers(options.platformRoot),
              readMcpServersFile(projectFile),
            ]);
            for (const s of mergePlatformAndProjectMcpServers(platformServers, projectServers)) {
              sharedIds.add(s.id);
            }
          }
        }
        for (const entry of parsed.entries) {
          try {
            await assertSafeMcpTarget(entry, {
              securedMode: options.authEnabled,
              trustedBuiltinUrl: trustedBuiltinUrlFor(scope, projectId),
              ...(mcpPolicy.allowedRemoteDomains.length > 0 ? { allowedDomains: mcpPolicy.allowedRemoteDomains } : {}),
            });
            if (scope === "platform") {
              imported.push(await savePlatformMcpServer(options.platformRoot, entry));
            } else if (scope === "user") {
              if (sharedIds.has(entry.id)) {
                issues.push({
                  serverId: entry.id,
                  code: "INVALID_SERVER_ID",
                  message: `Personal MCP server ID "${entry.id}" collides with a shared platform or project server.`,
                });
                continue;
              }
              const userFile = userMcpServersPath(stateDir!, authorized.tenantId, authorized.userId);
              imported.push(await saveMcpServerToFile(userFile, entry));
            } else {
              imported.push(await saveMcpServerToFile(projectFile!, entry));
            }
          } catch (err) {
            issues.push({
              serverId: entry.id,
              code: "DOMAIN_BLOCKED",
              message: err instanceof Error ? err.message : "Target blocked by security policy.",
            });
          }
        }
        return sendData(reply, { scope, ...(projectId ? { projectId } : {}), format: parsed.format, imported, issues });
      },
    );

    // ── MCP OAuth 2.1 Routes (ADR-0069 / S-437) ────────────────────────────
    app.get(
      "/api/v1/platform/mcp/oauth/client-metadata.json",
      async (_request, reply) => {
        try {
          return reply.type("application/json").send(oauth.buildClientMetadataDocument());
        } catch (err) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_SERVICE_UNAVAILABLE", {
              message: err instanceof Error ? err.message : "OAuth client metadata unavailable.",
            }),
          );
        }
      },
    );

    app.post<{ Body: McpOAuthStartBody }>(
      "/api/v1/platform/mcp/oauth/start",
      async (request, reply) => {
        const body = isRecord(request.body) ? request.body : {};
        const scope = parseScope(body.scope);
        if (!scope) {
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform', 'project', or 'user'"));
        }
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() || undefined : undefined;
        const serverId = typeof body.serverId === "string" ? body.serverId.trim() : "";
        if (!serverId || !/^[a-zA-Z0-9_-]{1,100}$/.test(serverId)) {
          return sendEnvelope(reply, invalidBody("serverId", "must be a valid MCP server ID"));
        }
        const grantKind: McpOAuthGrantKind = body.grantKind === "service-account" ? "service-account" : "per-user";
        if (grantKind === "service-account" && scope === "user") {
          return sendEnvelope(reply, invalidBody("grantKind", "service-account grants are only valid for platform or project scope"));
        }
        // Per-user authorization requires project/platform read access + human browser-operator + CSRF;
        // shared service-account authorization additionally requires write permission + policy opt-in.
        const authorized = await authorize(
          request,
          reply,
          scope,
          projectId,
          grantKind === "service-account",
          grantKind === "per-user" && scope === "project" ? { allowProjectMember: true } : undefined,
        );
        if (!authorized) {
          return reply;
        }
        if (grantKind === "per-user") {
          const auth = requestAuthContext(request);
          if (auth && (isDelegatedOrNonHumanSource(auth.source) || (options.authEnabled && auth.type === "machine"))) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "human user session" },
                message: "Delegated tokens cannot start personal OAuth authorization.",
              }),
            );
          }
          if (options.authEnabled) {
            try {
              assertMinimumAssurance(authorized.principal, "browser-operator");
            } catch (err) {
              if (err instanceof GatewayAuthError) {
                return sendEnvelope(
                  reply,
                  createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                    details: { permission: "browser-operator" },
                    message: err.message,
                  }),
                );
              }
              throw err;
            }
          }
          if (!verifyBrowserOriginAndCsrf(request, reply)) {
            return reply;
          }
        }
        if (grantKind === "service-account") {
          const mcpPolicy = await readMcpPolicy(options.platformRoot, { securedMode: options.authEnabled });
          if (!mcpPolicy.allowSharedOAuthGrants) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "mcpPolicy.allowSharedOAuthGrants" },
                message: "Shared service-account OAuth grants are disabled by platform policy.",
              }),
            );
          }
        }
        // Issue a dedicated SameSite=Lax transaction cookie bound to this browser session
        // because kb_access is SameSite=Strict and is not sent on cross-site AS redirects.
        const txToken = randomBytes(32).toString("base64url");
        const sessionBinding = hashOAuthTxToken(txToken);

        let target: (McpServerConfig & { source: McpScope }) | undefined;
        if (scope === "platform") {
          const found = (await readPlatformMcpServers(options.platformRoot)).find((s) => s.id === serverId);
          target = found ? { ...found, source: "platform" } : undefined;
        } else {
          const resolved = await resolveProjectPaths(projectId!);
          if (scope === "user") {
            const userServers = await readMcpServersFile(userMcpServersPath(resolved.stateDir, authorized.tenantId, authorized.userId));
            const found = userServers.find((s) => s.id === serverId);
            target = found ? { ...found, source: "user" } : undefined;
          } else {
            const projectServers = await readMcpServersFile(resolved.filePath);
            const platformServers = await readPlatformMcpServers(options.platformRoot);
            target = mergeEffectiveMcpServers(platformServers, projectServers, []).find((s) => s.id === serverId);
          }
        }
        if (!target || target.auth?.type !== "oauth") {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
              message: `OAuth-enabled MCP server "${serverId}" was not found.`,
            }),
          );
        }
        if (grantKind === "service-account" && target.auth.credentialMode !== "shared-optional") {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "auth.credentialMode" },
              message: "This MCP server is configured for per-user OAuth only.",
            }),
          );
        }

        const effectiveScope: McpScope = target.source;
        const effectiveProjectId = effectiveScope === "platform" ? undefined : projectId;
        if (effectiveScope === "platform" && scope !== "platform") {
          const platformAuthorized = await authorize(
            request,
            reply,
            "platform",
            undefined,
            grantKind === "service-account",
          );
          if (!platformAuthorized) {
            return reply;
          }
        }
        const initiatingSessionFamilyId =
          (authorized.principal.kind === "human" ? authorized.principal.sessionFamilyId : undefined)
          ?? requestAuthContext(request)?.sessionFamilyId;
        const identity: McpOAuthGrantIdentity = {
          tenantId: authorized.tenantId,
          scope: effectiveScope,
          ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
          ...(grantKind === "per-user" ? { userId: authorized.userId } : {}),
          serverId: target.id,
          grantKind,
        };
        try {
          let callbackOrigin: string | undefined;
          if (!options.authEnabled && !env.KB_PUBLIC_URL?.trim()) {
            const originHeader = typeof request.headers.origin === "string" ? request.headers.origin.trim() : "";
            const hostHeader = typeof request.headers.host === "string" ? request.headers.host.trim() : "";
            if (originHeader && hostHeader) {
              try {
                const originUrl = new URL(originHeader);
                const hostUrl = new URL(`http://${hostHeader}`);
                const isLoopback = originUrl.hostname === "localhost" || originUrl.hostname === "127.0.0.1";
                const originPort = originUrl.port || "80";
                const hostPort = hostUrl.port || "80";
                if (originUrl.protocol === "http:" && isLoopback && originPort === hostPort) {
                  callbackOrigin = originUrl.origin;
                }
              } catch {
                callbackOrigin = undefined;
              }
            }
          }
          const started = await oauth.startAuthorization({
            server: target,
            identity,
            actorId: authorized.userId,
            sessionBinding,
            ...(initiatingSessionFamilyId ? { initiatingSessionFamilyId } : {}),
            initiatingScope: scope,
            ...(projectId ? { initiatingProjectId: projectId } : {}),
            returnPath: typeof body.returnPath === "string" ? body.returnPath : undefined,
            ...(callbackOrigin ? { callbackOrigin } : {}),
          });
          reply.header("Set-Cookie", buildOAuthTxCookie(txToken, request, 600));
          return sendData(reply, { authorizationUrl: started.authorizationUrl });
        } catch (err) {
          if (err instanceof McpTargetError) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "external MCP target" },
                message: err.message,
              }),
            );
          }
          if (err instanceof McpOAuthError && err.code === "KB_RUNTIME_RATE_LIMITED") {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_RUNTIME_RATE_LIMITED", {
                message: err.message,
              }),
            );
          }
          if (err instanceof McpOAuthError) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_SERVICE_UNAVAILABLE", {
                message: err.message,
              }),
            );
          }
          throw err;
        }
      },
    );

    app.get<{ Querystring: { state?: string; code?: string; iss?: string; error?: string; error_description?: string } }>(
      "/api/v1/platform/mcp/oauth/callback",
      async (request, reply) => {
        const fallbackReturn = "/admin/platform/mcp";
        const cookieHeader = typeof request.headers.cookie === "string" ? request.headers.cookie : undefined;
        const txToken = parseCookieValue(cookieHeader, COOKIE_OAUTH_TX);
        // Always clear the one-shot transaction cookie immediately.
        reply.header("Set-Cookie", buildOAuthTxCookie("", request, 0));

        const errorParam = request.query?.error;
        if (errorParam) {
          const dest = `${fallbackReturn}?oauth=error&reason=${encodeURIComponent(String(errorParam).slice(0, 80))}`;
          return reply.redirect(dest);
        }
        const state = request.query?.state?.trim();
        const code = request.query?.code?.trim();
        if (!state || !code) {
          return reply.redirect(`${fallbackReturn}?oauth=error&reason=missing_params`);
        }
        if (!txToken) {
          return reply.redirect(`${fallbackReturn}?oauth=error&reason=session_required`);
        }
        const sessionBinding = hashOAuthTxToken(txToken);
        const auth = requestAuthContext(request);
        const actorId = auth?.userId;
        try {
          const done = await oauth.handleCallback({
            state,
            code,
            ...(request.query?.iss ? { iss: request.query.iss } : {}),
            sessionBinding,
            ...(actorId ? { actorId } : {}),
            verifyBeforeCommit: async (pending) => {
              // Revalidate live user, session family, initiating project membership,
              // effective target-scope RBAC (including installation ownership), policy,
              // and exact destination fingerprint both before token exchange and right
              // before vault persistence.
              const rbac = options.getRbac?.();
              if (options.authEnabled) {
                if (!rbac?.pdp || !rbac.users || !rbac.sessions) {
                  throw new McpOAuthError(
                    "KB_MCP_OAUTH_UNAUTHORIZED",
                    "Authoritative authorization, user, and session stores are required.",
                  );
                }
                const liveUser = await rbac.users.getById(pending.actorId);
                if (
                  !liveUser
                  || liveUser.tenantId !== pending.identity.tenantId
                  || (liveUser.status && liveUser.status !== "active")
                ) {
                  throw new McpOAuthError("KB_MCP_OAUTH_UNAUTHORIZED", "Initiating user is no longer active.");
                }
                const isOwner = Boolean(liveUser.isOwner);
                if (
                  !pending.initiatingSessionFamilyId
                  || !(await rbac.sessions.hasActiveFamily(pending.initiatingSessionFamilyId, pending.actorId))
                ) {
                  throw new McpOAuthError("KB_MCP_OAUTH_UNAUTHORIZED", "Initiating session has been revoked.");
                }
                const pendingPrincipal: AuthenticatedPrincipal = {
                  kind: "human",
                  userId: pending.actorId,
                  tenantId: pending.identity.tenantId,
                  ...(pending.initiatingSessionFamilyId
                    ? { sessionFamilyId: pending.initiatingSessionFamilyId }
                    : {}),
                  source: "browser-session",
                  assurance: "browser-operator",
                  isOwner,
                };
                if (pending.initiatingProjectId) {
                  const initRead = await rbac.pdp.authorize({
                    principal: pendingPrincipal,
                    action: PERMISSIONS.PROJECTS_READ,
                    resource: {
                      type: "project",
                      projectId: pending.initiatingProjectId,
                      scope: "project",
                    },
                  });
                  if (!initRead.allow) {
                    throw new McpOAuthError("KB_MCP_OAUTH_UNAUTHORIZED", "Actor no longer has initiating project read access.");
                  }
                }
                if (pending.identity.scope === "platform") {
                  const requiredAction =
                    pending.identity.grantKind === "service-account"
                      ? PERMISSIONS.PLATFORM_SETTINGS_WRITE
                      : PERMISSIONS.PLATFORM_SETTINGS_READ;
                  const decision = await rbac.pdp.authorize({
                    principal: pendingPrincipal,
                    action: requiredAction,
                    resource: { type: "platform", scope: "organization" },
                  });
                  if (!decision.allow) {
                    throw new McpOAuthError("KB_MCP_OAUTH_UNAUTHORIZED", "Actor no longer has permission to complete OAuth authorization.");
                  }
                  if (pending.identity.grantKind === "service-account") {
                    const isForeignTenant = Boolean(
                      rbac.bootstrapTenantId && pending.identity.tenantId !== rbac.bootstrapTenantId,
                    );
                    if (
                      (options.multiTenantHost || isForeignTenant)
                      && !isInstallationOwnerPrincipal(pendingPrincipal, rbac.bootstrapTenantId)
                    ) {
                      throw new McpOAuthError(
                        "KB_MCP_OAUTH_UNAUTHORIZED",
                        "Tenant-scoped actor cannot commit platform service-account OAuth grants.",
                      );
                    }
                  }
                } else {
                  const projectResource = {
                    type: "project" as const,
                    projectId: pending.identity.projectId!,
                    scope: "project" as const,
                  };
                  const canRead = await rbac.pdp.authorize({
                    principal: pendingPrincipal,
                    action: PERMISSIONS.PROJECTS_READ,
                    resource: projectResource,
                  });
                  if (!canRead.allow) {
                    throw new McpOAuthError("KB_MCP_OAUTH_UNAUTHORIZED", "Actor no longer has project read access.");
                  }
                  if (pending.identity.grantKind === "service-account") {
                    const canWriteProject = await rbac.pdp.authorize({
                      principal: pendingPrincipal,
                      action: PERMISSIONS.PLUGINS_WRITE,
                      resource: projectResource,
                    });
                    const canWritePlatform = canWriteProject.allow
                      ? { allow: true }
                      : await rbac.pdp.authorize({
                          principal: pendingPrincipal,
                          action: PERMISSIONS.PLATFORM_SETTINGS_WRITE,
                          resource: { type: "platform", scope: "organization" },
                        });
                    if (!canWriteProject.allow && !canWritePlatform.allow) {
                      throw new McpOAuthError("KB_MCP_OAUTH_UNAUTHORIZED", "Actor no longer has permission to commit shared project OAuth grants.");
                    }
                  }
                }
              }
              const mcpPolicy = await readMcpPolicy(options.platformRoot, { securedMode: options.authEnabled });
              if (pending.identity.scope === "user" && !mcpPolicy.allowUserMcpServers) {
                throw new McpOAuthError("KB_MCP_OAUTH_UNAUTHORIZED", "Personal MCP servers are disabled by policy.");
              }
              if (pending.identity.grantKind === "service-account" && !mcpPolicy.allowSharedOAuthGrants) {
                throw new McpOAuthError("KB_MCP_OAUTH_UNAUTHORIZED", "Shared service-account OAuth grants are disabled.");
              }
              let current: McpServerConfig | undefined;
              if (pending.identity.scope === "platform") {
                current = (await readPlatformMcpServers(options.platformRoot)).find((s) => s.id === pending.identity.serverId);
              } else {
                const resolved = await resolveProjectPaths(pending.identity.projectId!);
                if (pending.identity.scope === "user") {
                  const userServers = await readMcpServersFile(
                    userMcpServersPath(resolved.stateDir, pending.identity.tenantId, pending.actorId),
                  );
                  current = userServers.find((s) => s.id === pending.identity.serverId);
                } else {
                  current = (await readMcpServersFile(resolved.filePath)).find((s) => s.id === pending.identity.serverId);
                }
              }
              if (!current || current.auth?.type !== "oauth") {
                throw new McpOAuthError("KB_MCP_OAUTH_CONFIG_CHANGED", "MCP server was removed or OAuth was disabled.");
              }
              if (
                pending.identity.grantKind === "service-account"
                && current.auth.credentialMode !== "shared-optional"
              ) {
                throw new McpOAuthError("KB_MCP_OAUTH_UNAUTHORIZED", "Shared service-account mode is no longer enabled for this server.");
              }
              if (computeMcpServerFingerprint(current) !== pending.configFingerprint) {
                throw new McpOAuthError("KB_MCP_OAUTH_CONFIG_CHANGED", "MCP server configuration changed during authorization.");
              }
            },
          });
          const safeReturn = sanitizeOAuthReturnPath(done.returnPath);
          return reply.redirect(
            `${safeReturn}?oauth=connected&serverId=${encodeURIComponent(done.serverId)}&grantKind=${encodeURIComponent(done.grantKind)}`,
          );
        } catch (err) {
          const reason = err instanceof McpOAuthError ? err.code : err instanceof McpVaultError ? err.code : "callback_failed";
          return reply.redirect(`${fallbackReturn}?oauth=error&reason=${encodeURIComponent(reason)}`);
        }
      },
    );

    app.delete<{ Params: { serverId: string }; Querystring: { scope?: string; projectId?: string; grantKind?: string } }>(
      "/api/v1/platform/mcp/oauth/grants/:serverId",
      async (request, reply) => {
        const scope = parseScope(request.query?.scope);
        if (!scope) {
          return sendEnvelope(reply, invalidBody("scope", "must be 'platform', 'project', or 'user'"));
        }
        const projectId = request.query?.projectId?.trim() || undefined;
        const serverId = request.params?.serverId?.trim();
        if (!serverId || !/^[a-zA-Z0-9_-]{1,100}$/.test(serverId)) {
          return sendEnvelope(reply, invalidBody("serverId", "must be a valid MCP server ID"));
        }
        const grantKind: McpOAuthGrantKind = request.query?.grantKind === "service-account" ? "service-account" : "per-user";
        const authorized = await authorize(
          request,
          reply,
          scope,
          projectId,
          grantKind === "service-account",
          grantKind === "per-user" && scope === "project" ? { allowProjectMember: true } : undefined,
        );
        if (!authorized) {
          return reply;
        }
        if (grantKind === "per-user") {
          const auth = requestAuthContext(request);
          if (auth && (isDelegatedOrNonHumanSource(auth.source) || (options.authEnabled && auth.type === "machine"))) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "human user session" },
                message: "Delegated tokens cannot disconnect personal OAuth grants.",
              }),
            );
          }
          if (options.authEnabled) {
            try {
              assertMinimumAssurance(authorized.principal, "browser-operator");
            } catch (err) {
              if (err instanceof GatewayAuthError) {
                return sendEnvelope(
                  reply,
                  createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                    details: { permission: "browser-operator" },
                    message: err.message,
                  }),
                );
              }
              throw err;
            }
          }
          if (!verifyBrowserOriginAndCsrf(request, reply)) {
            return reply;
          }
        }
        // Resolve effective server source consistently with POST /oauth/start so
        // disconnecting a platform-inherited server from project scope targets the
        // actual platform grant (and re-authorizes against platform scope).
        let effectiveScope: McpScope = scope;
        let effectiveProjectId: string | undefined = scope === "platform" ? undefined : projectId;
        if (scope === "project" && projectId) {
          const resolved = await resolveProjectPaths(projectId);
          const [platformServers, projectServers] = await Promise.all([
            readPlatformMcpServers(options.platformRoot),
            readMcpServersFile(resolved.filePath),
          ]);
          const target = mergeEffectiveMcpServers(platformServers, projectServers, []).find((s) => s.id === serverId);
          if (target?.source === "platform") {
            effectiveScope = "platform";
            effectiveProjectId = undefined;
            const platformAuthorized = await authorize(
              request,
              reply,
              "platform",
              undefined,
              grantKind === "service-account",
            );
            if (!platformAuthorized) {
              return reply;
            }
          }
        }
        const removed = await oauth.disconnectGrant({
          tenantId: authorized.tenantId,
          scope: effectiveScope,
          ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
          ...(grantKind === "per-user" ? { userId: authorized.userId } : {}),
          serverId,
          grantKind,
        });
        return sendData(reply, { serverId, grantKind, scope: effectiveScope, removed });
      },
    );

    // ── Host-Side Outbound MCP Execution RPC (ADR-0069 / S-437) ────────────
    app.post<{ Body: McpExecuteBody }>(
      "/api/v1/platform/mcp/execute",
      async (request, reply) => {
        const auth = requestAuthContext(request);
        const rbac = options.getRbac?.();
        if (!auth && (options.authEnabled || rbac?.pdp || !isLoopbackIp(request.ip))) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_REQUIRED", {
              details: { gatewayUrl: request.url },
              message: "Authentication required.",
            }),
          );
        }
        const body = isRecord(request.body) ? request.body : {};
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
        const serverId = typeof body.serverId === "string" ? body.serverId.trim() : "";
        const method = body.method === "tools/list" || body.method === "tools/call" ? body.method : null;
        const params = isRecord(body.params) ? body.params : {};
        if (!projectId || !serverId || !method) {
          return sendEnvelope(reply, invalidBody("execute", "projectId, serverId, and method ('tools/list' | 'tools/call') are required"));
        }

        const fallbackTenant = options.authEnabled ? "" : (rbac?.bootstrapTenantId ?? "local");
        const principal = buildHostPrincipalFromRequest(request, fallbackTenant);
        const tenantId = principal.tenantId?.trim() || "";
        const userId = ("userId" in principal ? principal.userId : undefined) ?? auth?.userId ?? (options.authEnabled ? "" : "local-admin");
        const canRead = await checkRbacAction(principal, auth, rbac?.pdp, PERMISSIONS.PROJECTS_READ, {
          type: "project",
          projectId,
          scope: "project",
        });
        if (!canRead) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: PERMISSIONS.PROJECTS_READ },
              message: `Caller cannot access project "${projectId}".`,
            }),
          );
        }

        const isDelegated = Boolean(auth && (isDelegatedOrNonHumanSource(auth.source) || (options.authEnabled && auth.type === "machine")));
        const mcpPolicy = await readMcpPolicy(options.platformRoot, { securedMode: options.authEnabled });
        const resolved = await resolveProjectPaths(projectId);
        const [platformServers, projectServers] = await Promise.all([
          readPlatformMcpServers(options.platformRoot),
          readMcpServersFile(resolved.filePath),
        ]);
        const userServers =
          !isDelegated && mcpPolicy.allowUserMcpServers && tenantId && userId
            ? await readMcpServersFile(userMcpServersPath(resolved.stateDir, tenantId, userId))
            : [];
        const effective = mergeEffectiveMcpServers(platformServers, projectServers, userServers);
        const server = effective.find((entry) => entry.id === serverId);
        if (!server || !server.enabled) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "mcp.server" },
              message: `MCP server "${serverId}" is not enabled for this project.`,
            }),
          );
        }
        const builtin = !options.authEnabled && options.localBuiltin && !isDelegated
          && server.source === "project" && server.id === "kb-labs" && (!server.auth || server.auth.type === "none")
          && server.url === trustedBuiltinUrlFor("project", projectId);
        if (!builtin && server.auth?.type !== "oauth") {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "mcp.oauth" },
              message: "Host-side MCP execution requires an authorized project endpoint.",
            }),
          );
        }
        // Enforce authenticated project-runtime delegation in secured mode (and whenever wired).
        const runtimeToken = headerString(request, "x-kb-project-runtime-token");
        const pluginId = headerString(request, "x-kb-mcp-plugin-id");
        const requireRuntimeDelegation = Boolean(builtin || options.verifyProjectRuntimeToken || options.authEnabled);
        let verifiedRuntimeDelegation = false;
        if (requireRuntimeDelegation) {
          if (
            !options.verifyProjectRuntimeToken
            || !runtimeToken
            || !pluginId
            || !options.verifyProjectRuntimeToken(projectId, runtimeToken)
          ) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "project-runtime" },
                message: "Host-side MCP execution is restricted to authenticated project runtime plugins.",
              }),
            );
          }
          verifiedRuntimeDelegation = true;
        }
        // Only enforce browser Origin/CSRF when NOT authenticated via unforgeable per-project runtime token.
        const cookieHeader = typeof request.headers.cookie === "string" ? request.headers.cookie : undefined;
        if (!verifiedRuntimeDelegation && parseCookieValue(cookieHeader, COOKIE_ACCESS) && !verifyBrowserOriginAndCsrf(request, reply)) {
          return reply;
        }
        // Independently verify originating plugin MCP capability at Host (P1-3).
        let effectiveAllowedTools: readonly string[] = server.allowedTools;
        const requirePluginCapability = Boolean(builtin || options.getPluginManifests || options.authEnabled);
        if (requirePluginCapability) {
          const pluginEntry = pluginId
            ? options.getPluginManifests?.().find((entry) => entry.pluginId === pluginId)
            : undefined;
          if (!options.getPluginManifests || !pluginEntry) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "platform.mcp" },
                message: "Plugin capability could not be verified for Host-side MCP execution.",
              }),
            );
          }
          const grant = pluginEntry.manifest.permissions?.platform?.mcp;
          const serverGrant = Array.isArray(grant?.call)
            ? grant.call.find((entry) => entry.serverId === serverId)
            : undefined;
          if (method === "tools/list") {
            const canList = grant?.discover === true || grant?.call === true || Boolean(serverGrant);
            if (!canList) {
              return sendEnvelope(
                reply,
                createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                  details: { permission: `platform.mcp.discover:${serverId}` },
                  message: `Plugin "${pluginId}" lacks MCP capability to list tools on "${serverId}".`,
                }),
              );
            }
            if (!grant?.discover && serverGrant?.tools) {
              const pluginToolSet = new Set(serverGrant.tools);
              effectiveAllowedTools = server.allowedTools.filter((name) => pluginToolSet.has(name));
            }
          } else {
            const toolName = typeof params.name === "string" ? params.name : "";
            const canCall =
              grant?.call === true
              || Boolean(serverGrant && (!serverGrant.tools || serverGrant.tools.includes(toolName)));
            if (!toolName || !canCall) {
              return sendEnvelope(
                reply,
                createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                  details: { permission: `platform.mcp.call:${serverId}:${toolName}` },
                  message: `Plugin "${pluginId}" lacks MCP capability for "${serverId}.${toolName}".`,
                }),
              );
            }
          }
        }
        if (method === "tools/call") {
          const toolName = typeof params.name === "string" ? params.name : "";
          if (!toolName || !effectiveAllowedTools.includes(toolName)) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "mcp.tool" },
                message: `MCP tool "${serverId}.${toolName}" is not in the server allowlist.`,
              }),
            );
          }
        }

        const grantScope: McpScope = server.source;
        const grantProjectId = grantScope === "platform" ? undefined : projectId;
        const expectedFingerprint = computeMcpServerFingerprint(server);
        let token: string | null = null;
        if (builtin) {
          token = await options.localBuiltin!.token(principal, projectId, server);
          if (!token) {
            return sendEnvelope(reply, createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "mcp.builtin" },
              message: "Authorize built-in MCP for this project in Platform settings.",
            }));
          }
        } else if (!isDelegated && userId) {
          token = await oauth
            .getValidAccessToken(
              {
                tenantId,
                scope: grantScope,
                ...(grantProjectId ? { projectId: grantProjectId } : {}),
                userId,
                serverId: server.id,
                grantKind: "per-user",
              },
              expectedFingerprint,
            )
            .catch(() => null);
        }
        const sharedAllowed =
          grantScope !== "user"
          && mcpPolicy.allowSharedOAuthGrants
          && server.auth?.credentialMode === "shared-optional";
        if (!token && sharedAllowed) {
          token = await oauth
            .getValidAccessToken(
              {
                tenantId,
                scope: grantScope,
                ...(grantProjectId ? { projectId: grantProjectId } : {}),
                serverId: server.id,
                grantKind: "service-account",
              },
              expectedFingerprint,
            )
            .catch(() => null);
        }
        if (!token) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_REQUIRED", {
              details: { gatewayUrl: request.url, reason: "KB_MCP_OAUTH_REQUIRED" },
              message: `OAuth authorization is required for MCP server "${server.id}".`,
            }),
          );
        }
        const extraHeaders = { Authorization: `Bearer ${token}` };

        try {
          const rawResult = await executeHostMcpRpc(server, method, params, {
            securedMode: options.authEnabled,
            env,
            trustedBuiltinUrl: trustedBuiltinUrlFor("project", projectId),
            extraHeaders,
            ...(mcpPolicy.allowedRemoteDomains.length > 0 ? { allowedDomains: mcpPolicy.allowedRemoteDomains } : {}),
          });
          const secrets = collectMcpSecrets(server, env, token);
          return sendData(reply, {
            result: sanitizeMcpRpcResult(method, rawResult, effectiveAllowedTools, secrets),
          });
        } catch (err) {
          if (err instanceof McpTargetError) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                details: { permission: "external MCP target" },
                message: err.message,
              }),
            );
          }
          // Replace upstream JSON-RPC error details with a safe message so reflected secrets cannot leak (Astra P1-3).
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_SERVICE_UNAVAILABLE", {
              message: "Upstream MCP server call failed.",
            }),
          );
        }
      },
    );

    // ── Host-Owned Ephemeral CLI Runner MCP Leases (ADR-0077 / S-508.4–S-508.6) ──
    app.post<{ Body: Record<string, unknown> }>(
      "/api/v1/platform/mcp/runner-leases",
      { config: { authScope: "project" } },
      async (request, reply) => {
        const auth = requestAuthContext(request);
        const rbac = options.getRbac?.();
        if (!auth && (options.authEnabled || rbac?.pdp || !isLoopbackIp(request.ip))) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_REQUIRED", {
              details: { gatewayUrl: request.url },
              message: "Authentication required.",
            }),
          );
        }
        const body = isRecord(request.body) ? request.body : {};
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
        const runId = typeof body.runId === "string" ? body.runId.trim() : "";
        const backendId = typeof body.backendId === "string" ? body.backendId.trim() : "";
        let executionScope: "all" | "dev" | "read-only" = "all";
        if (body.executionScope !== undefined) {
          if (body.executionScope === "read-only" || body.executionScope === "dev" || body.executionScope === "all") {
            executionScope = body.executionScope;
          } else {
            return sendEnvelope(
              reply,
              invalidBody("runner-leases", "executionScope must be 'all', 'dev', or 'read-only'"),
            );
          }
        }
        const ttlMs = typeof body.ttlMs === "number" ? body.ttlMs : undefined;
        if (!projectId || !runId || !backendId) {
          return sendEnvelope(reply, invalidBody("runner-leases", "projectId, runId, and backendId are required"));
        }

        const runtimeToken = headerString(request, "x-kb-project-runtime-token");
        const pluginId = headerString(request, "x-kb-mcp-plugin-id");
        if (
          !options.verifyProjectRuntimeToken
          || !runtimeToken
          || !pluginId
          || !options.verifyProjectRuntimeToken(projectId, runtimeToken)
        ) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "project-runtime" },
              message: "Runner lease issuance is restricted to authenticated project runtime plugins.",
            }),
          );
        }

        const pluginEntry = options.getPluginManifests?.().find((entry) => entry.pluginId === pluginId);
        const grant = pluginEntry?.manifest.permissions?.platform?.mcp;
        if (!pluginEntry || (!grant?.discover && !grant?.call)) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "platform.mcp.runnerLease" },
              message: `Plugin "${pluginId}" lacks MCP capability for runner leases.`,
            }),
          );
        }

        const isDelegated = Boolean(
          auth && (isDelegatedOrNonHumanSource(auth.source) || (options.authEnabled && auth.type === "machine")),
        );
        if (isDelegated) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "agent:runner-lease:issue" },
              message: "Delegated or machine callers cannot mint ephemeral runner leases.",
            }),
          );
        }

        const gatewayOrigin = options.getGatewayOrigin?.();
        const internalSecret = options.getInternalSecret?.();
        if (!gatewayOrigin || !internalSecret) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_SERVICE_UNAVAILABLE", {
              message: "Gateway lease broker is not configured.",
            }),
          );
        }

        const fallbackTenant = options.authEnabled ? "" : (rbac?.bootstrapTenantId ?? "local");
        const principal = buildHostPrincipalFromRequest(request, fallbackTenant);
        const tenantId = options.authEnabled ? (principal.tenantId?.trim() || "") : "local";
        const userId = options.authEnabled
          ? (("userId" in principal ? principal.userId : undefined) ?? auth?.userId ?? "")
          : "local-admin";
        const principalKind = options.authEnabled ? "human" : "local";
        const sessionFamilyId = options.authEnabled
          ? ((principal.kind === "human" ? principal.sessionFamilyId : undefined) ?? auth?.sessionFamilyId)
          : undefined;
        const simulatedPermissions = !options.authEnabled && principal.kind === "local"
          ? principal.simulatedPermissions
          : undefined;
        if (!tenantId || !userId || (options.authEnabled && !sessionFamilyId)) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_REQUIRED", {
              details: { gatewayUrl: request.url },
              message: "Verified caller identity and active session are required for runner leases.",
            }),
          );
        }

        const res = await fetch(`${gatewayOrigin.replace(/\/+$/, "")}/internal/auth/runner-leases`, {
          redirect: "error",
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-internal-secret": internalSecret,
          },
          body: JSON.stringify({
            tenantId,
            userId,
            projectId,
            runId,
            backendId,
            principalKind,
            executionScope,
            ...(sessionFamilyId ? { sessionFamilyId } : {}),
            ...(simulatedPermissions ? { simulatedPermissions } : {}),
            ...(ttlMs !== undefined ? { ttlMs } : {}),
          }),
          signal: AbortSignal.timeout(10_000),
        });
        const payload = await res.json().catch(() => null);
        if (!res.ok) {
          return reply.code(res.status).send(payload ?? { ok: false });
        }
        return sendData(reply, payload);
      },
    );

    app.post<{ Params: { leaseId: string }; Body: Record<string, unknown> }>(
      "/api/v1/platform/mcp/runner-leases/:leaseId/revoke",
      { config: { authScope: "project" } },
      async (request, reply) => {
        const auth = requestAuthContext(request);
        const rbac = options.getRbac?.();
        if (!auth && (options.authEnabled || rbac?.pdp || !isLoopbackIp(request.ip))) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_REQUIRED", {
              details: { gatewayUrl: request.url },
              message: "Authentication required.",
            }),
          );
        }
        const leaseId = request.params.leaseId?.trim();
        const body = isRecord(request.body) ? request.body : {};
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
        let runId: string | undefined;
        if (body.runId !== undefined) {
          if (
            typeof body.runId !== "string"
            || body.runId.trim().length === 0
            || body.runId.trim().length > 128
            || /[\r\n\0]/.test(body.runId)
          ) {
            return sendEnvelope(
              reply,
              invalidBody("runId", "runId must be a non-empty safe string when provided"),
            );
          }
          runId = body.runId.trim();
        }
        const runtimeToken = headerString(request, "x-kb-project-runtime-token");
        const pluginId = headerString(request, "x-kb-mcp-plugin-id");
        if (
          !leaseId
          || !projectId
          || !options.verifyProjectRuntimeToken
          || !runtimeToken
          || !pluginId
          || !options.verifyProjectRuntimeToken(projectId, runtimeToken)
        ) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "project-runtime" },
              message: "Runner lease revocation is restricted to authenticated project runtime plugins.",
            }),
          );
        }

        const pluginEntry = options.getPluginManifests?.().find((entry) => entry.pluginId === pluginId);
        const grant = pluginEntry?.manifest.permissions?.platform?.mcp;
        if (!pluginEntry || (!grant?.discover && !grant?.call)) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "platform.mcp.runnerLease" },
              message: `Plugin "${pluginId}" lacks MCP capability for runner leases.`,
            }),
          );
        }

        const isDelegated = Boolean(
          auth && (isDelegatedOrNonHumanSource(auth.source) || (options.authEnabled && auth.type === "machine")),
        );
        if (isDelegated) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "agent:runner-lease:revoke" },
              message: "Delegated or machine callers cannot revoke ephemeral runner leases.",
            }),
          );
        }

        const gatewayOrigin = options.getGatewayOrigin?.();
        const internalSecret = options.getInternalSecret?.();
        if (!gatewayOrigin || !internalSecret) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_SERVICE_UNAVAILABLE", {
              message: "Gateway lease broker is not configured.",
            }),
          );
        }

        const fallbackTenant = options.authEnabled ? "" : (rbac?.bootstrapTenantId ?? "local");
        const principal = buildHostPrincipalFromRequest(request, fallbackTenant);
        const tenantId = options.authEnabled ? (principal.tenantId?.trim() || "") : "local";
        const userId = options.authEnabled
          ? (("userId" in principal ? principal.userId : undefined) ?? auth?.userId ?? "")
          : "local-admin";
        if (!tenantId || !userId) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_REQUIRED", {
              details: { gatewayUrl: request.url },
              message: "Verified caller identity is required.",
            }),
          );
        }

        const res = await fetch(
          `${gatewayOrigin.replace(/\/+$/, "")}/internal/auth/runner-leases/${encodeURIComponent(leaseId)}/revoke`,
          {
            redirect: "error",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-internal-secret": internalSecret,
            },
            body: JSON.stringify({
              tenantId,
              userId,
              projectId,
              ...(runId ? { runId } : {}),
            }),
            signal: AbortSignal.timeout(10_000),
          },
        );
        const payload = await res.json().catch(() => null);
        if (!res.ok) {
          return reply.code(res.status).send(payload ?? { ok: false });
        }
        return sendData(reply, payload);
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
        // Proposing is allowed for project members (`projects:read`) and delegated tokens/agents
        // (approval always requires a human browser-operator with write permission!).
        const authorized = await authorize(request, reply, scope, projectId, true, {
          allowDelegatedProposal: true,
          allowProjectMember: scope === "project",
        });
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

    // ── Local CLI external MCP client inspection & 1-click connect (S-413.8) ──

    async function authorizeLocalMcpClient(
      request: FastifyRequest,
      reply: FastifyReply,
      projectId: string | undefined,
      write: boolean,
    ): Promise<{ projectId: string; projectName: string; builtinUrl: string; authRequired: boolean } | null> {
      if (options.authEnabled) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: "local-mode" },
            message: "Local CLI MCP auto-configuration is only available in local mode.",
          }),
        );
        return null;
      }
      const peerAddress = request.socket?.remoteAddress || request.ip;
      if (
        !isStrictLoopbackIp(peerAddress)
        || hasAnyForwardingHeader(request.headers)
        || !isStrictLoopbackHostHeader(request)
      ) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: "local-operator" },
            message: "Local CLI MCP auto-configuration requires a direct loopback request without forwarding headers.",
          }),
        );
        return null;
      }
      const auth = requestAuthContext(request);
      const isLocalAdminContext =
        auth?.type === "machine"
        && (auth.source === undefined || auth.source === "local-studio")
        && auth.userId === "local-admin"
        && auth.namespaceId === "local"
        && auth.assurance !== "none";
      if (
        auth
        && (isDelegatedOrNonHumanSource(auth.source) || (auth.type === "machine" && !isLocalAdminContext))
      ) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: "human user session" },
            message: "Delegated tokens and machine identities cannot manage local CLI MCP configurations.",
          }),
        );
        return null;
      }
      if (write) {
        if (!verifyBrowserOriginAndCsrf(request, reply)) {
          return null;
        }
        const rbac = options.getRbac?.();
        const principal = buildHostPrincipalFromRequest(request, rbac?.bootstrapTenantId ?? "local");
        if (principal.kind === "human") {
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
      }
      if (!projectId) {
        sendEnvelope(reply, invalidBody("projectId", "is required"));
        return null;
      }
      let projectName = projectId;
      try {
        await resolveProjectExecutionContext(options.registry, projectId);
        const entry = await options.registry.getById(projectId);
        projectName = entry.project.name || projectId;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/not found/i.test(message)) {
          sendEnvelope(
            reply,
            createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
              message: `Project "${projectId}" was not found.`,
            }),
          );
          return null;
        }
        sendEnvelope(reply, projectErrorEnvelope(error));
        return null;
      }
      const builtin = buildBuiltinEndpoint(projectId, options.getGatewayOrigin?.());
      if (!builtin) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_RUNTIME_COMMAND_FAILED", {
            templateValues: { binary: "kb-host" },
            message: "Gateway origin is unavailable; cannot compute project MCP endpoint.",
          }),
        );
        return null;
      }
      const authRequired = options.authEnabled || env.KB_MCP_LOCAL_AUTH !== "optional";
      return { projectId, projectName, builtinUrl: builtin.url, authRequired };
    }

    function sendExternalMcpClientError(reply: FastifyReply, error: unknown) {
      if (error instanceof ExternalMcpClientError) {
        return sendEnvelope(
          reply,
          error.code === "KB_RUNTIME_COMMAND_FAILED"
            ? createErrorEnvelope("KB_RUNTIME_COMMAND_FAILED", {
                templateValues: { binary: "kb-host" },
                message: error.message,
              })
            : createErrorEnvelope(error.code, { message: error.message }),
        );
      }
      return sendEnvelope(reply, projectErrorEnvelope(error));
    }

    app.get<{ Querystring: { projectId?: string; tokenMode?: string } }>(
      "/api/v1/platform/mcp/clients",
      async (request, reply) => {
        const projectId = request.query?.projectId?.trim() || undefined;
        const tokenMode = parseExternalMcpTokenMode(request.query?.tokenMode);
        if (!tokenMode) {
          return sendEnvelope(reply, invalidBody("tokenMode", "must be 'shared' or 'isolated'"));
        }
        const ctx = await authorizeLocalMcpClient(request, reply, projectId, false);
        if (!ctx) {
          return reply;
        }
        try {
          const clients = await inspectExternalMcpClients({
            projectId: ctx.projectId,
            projectName: ctx.projectName,
            builtinUrl: ctx.builtinUrl,
            authRequired: ctx.authRequired,
            tokenMode,
            options: { env, ...options.externalMcpClients },
          });
          return sendData(reply, {
            projectId: ctx.projectId,
            projectName: ctx.projectName,
            builtinUrl: ctx.builtinUrl,
            tokenMode,
            authRequired: ctx.authRequired,
            clients,
          });
        } catch (error) {
          return sendExternalMcpClientError(reply, error);
        }
      },
    );

    app.post<{ Body: { projectId?: unknown; client?: unknown; tokenMode?: unknown } }>(
      "/api/v1/platform/mcp/clients/install",
      async (request, reply) => {
        const body = isRecord(request.body) ? request.body : {};
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() || undefined : undefined;
        const client = body.client;
        if (!isManagedExternalMcpClient(client)) {
          return sendEnvelope(reply, invalidBody("client", "must be 'claude', 'codex', 'gemini', or 'agy'"));
        }
        const tokenMode = parseExternalMcpTokenMode(body.tokenMode);
        if (!tokenMode) {
          return sendEnvelope(reply, invalidBody("tokenMode", "must be 'shared' or 'isolated'"));
        }
        const ctx = await authorizeLocalMcpClient(request, reply, projectId, true);
        if (!ctx) {
          return reply;
        }
        try {
          const updated = await installExternalMcpClient({
            client,
            projectId: ctx.projectId,
            projectName: ctx.projectName,
            builtinUrl: ctx.builtinUrl,
            authRequired: ctx.authRequired,
            tokenMode,
            options: { env, ...options.externalMcpClients },
          });
          return sendData(reply, {
            projectId: ctx.projectId,
            tokenMode,
            client: updated,
          });
        } catch (error) {
          return sendExternalMcpClientError(reply, error);
        }
      },
    );

    app.post<{ Body: { projectId?: unknown; client?: unknown; tokenMode?: unknown } }>(
      "/api/v1/platform/mcp/clients/remove",
      async (request, reply) => {
        const body = isRecord(request.body) ? request.body : {};
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() || undefined : undefined;
        const client = body.client;
        if (!isManagedExternalMcpClient(client)) {
          return sendEnvelope(reply, invalidBody("client", "must be 'claude', 'codex', 'gemini', or 'agy'"));
        }
        const tokenMode = parseExternalMcpTokenMode(body.tokenMode);
        if (!tokenMode) {
          return sendEnvelope(reply, invalidBody("tokenMode", "must be 'shared' or 'isolated'"));
        }
        const ctx = await authorizeLocalMcpClient(request, reply, projectId, true);
        if (!ctx) {
          return reply;
        }
        try {
          const result = await removeExternalMcpClient({
            client,
            projectId: ctx.projectId,
            projectName: ctx.projectName,
            builtinUrl: ctx.builtinUrl,
            authRequired: ctx.authRequired,
            tokenMode,
            options: { env, ...options.externalMcpClients },
          });
          return sendData(reply, {
            projectId: ctx.projectId,
            tokenMode,
            removed: result.removed,
            client: result.client,
          });
        } catch (error) {
          return sendExternalMcpClientError(reply, error);
        }
      },
    );
  };
}
