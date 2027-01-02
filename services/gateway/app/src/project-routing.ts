/**
 * @module @kb-labs/gateway-app/project-routing
 *
 * Dynamic routing of `/api/v1/projects/{projectId}/<path>` to the runtime of
 * that project (ADR-0043, model B).
 *
 * The static `gateway.upstreams` map is fixed at startup, which is right for
 * machine-level services (marketplace, state) but not for project runtimes:
 * their addresses appear and disappear. An embedding process (the host)
 * therefore supplies a {@link ProjectRouting}; the gateway asks it for the
 * upstream of a project on every request and never keeps an address.
 *
 * Auth is not repeated here: the route is registered after the gateway's
 * global auth hooks, so an unauthenticated request never reaches the resolver.
 * The runtime only accepts requests carrying the host's secret, which the
 * routing supplies as `headers`; client-supplied copies are dropped.
 */

import {
  request as httpRequest,
  type Server,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import WebSocket from "ws";
import {
  FORWARDED_IDENTITY_HEADER_NAMES,
  forwardedIdentityHeaders,
  stripForwardedIdentityHeaders,
  type AuthContext,
} from "@kb-labs/gateway-contracts";
import { pumpBidirectional } from "./ws/pump.js";
import { createErrorEnvelope, getCatalogEntry, isErrorCode, isErrorEnvelope, normalizeHttpFailure, type ErrorEnvelope } from "@kb-labs/core-platform";
import type { IEventBus } from "@kb-labs/core-platform/adapters";
import {
  PERMISSIONS,
  permissionSetAllows,
  pluginAccessPermissionId,
  resolvePluginPermissionId,
} from "@kb-labs/core-contracts";
import {
  RBAC_UPDATED_TOPIC,
  type ApiTokensStore,
  type IPolicyDecisionPoint,
  type SessionsStore,
  type UnifiedPolicyDecisionPoint,
  type UsersStore,
} from "@kb-labs/gateway-auth";
import type { IServiceTransport, ProjectServiceConnectionInfo } from "@kb-labs/core-platform";
import {
  getSurfaceRequiredPermissions,
  resolvePluginBasePath,
  validateProjectServiceDeclarations,
  type IEntityRegistry,
  type ManifestV3,
  type ProjectServiceDeclaration,
} from "@kb-labs/plugin-contracts";
import { createUxFailureResult, createUxSuccessResult } from "@kb-labs/core-platform/ux-result";
import { authContextToPrincipal } from "./auth/session-assurance.js";
import { LOCAL_ADMIN_CONTEXT } from "./auth/middleware.js";
import { gatewayRequestUrl } from "./auth/tokens.js";
import { isTrustedGatewayOrigin, type ProjectOriginTrustOptions } from "./project-origin.js";

/** Path prefix under which project-scoped APIs are served. */
export const PROJECT_ROUTE_PREFIX = "/api/v1/projects";

/** Close project upgrade sockets rejected before the scoped websocket plugin hook runs. */
export function registerProjectWsRejectionCleanup(app: FastifyInstance): void {
  const projectUpgradeRequests = new WeakSet<object>();
  app.addHook("onRequest", (request, _reply, done) => {
    const rawPath = (request.raw.url ?? request.url).split("?", 1)[0] ?? "/";
    if (request.headers.upgrade?.toLowerCase() === "websocket" &&
      (rawPath === PROJECT_ROUTE_PREFIX || rawPath.startsWith(`${PROJECT_ROUTE_PREFIX}/`))) {
      projectUpgradeRequests.add(request.raw);
    }
    done();
  });
  app.addHook("onResponse", (request, _reply, done) => {
    // The scoped @fastify/websocket hook cannot mark request.ws if a root auth
    // hook rejects first; close its raw upgraded socket after the HTTP reply.
    if (projectUpgradeRequests.has(request.raw)) { request.raw.socket.destroy(); }
    done();
  });
}

/** Where to send one request, plus what to tell the runtime. */
export interface ProjectUpstream {
  host: string;
  port: number;
  socketPath?: string;
  /** Set on the proxied request; replaces any client-supplied header of the same name. */
  headers: Readonly<Record<string, string>>;
  /** Aborted when the runtime begins reloading or stopping so persistent leases can close cleanly. */
  signal?: AbortSignal;
  /** Called exactly once when the proxied exchange has ended, whatever the outcome. */
  release(): void;
}

/**
 * Summary of one project runtime, for `/health` and `/ready`. Those endpoints
 * are public: state only, never pids, ports, paths or failure causes.
 */
export interface ProjectRuntimeSummary {
  projectId: string;
  state: string;
  lastUsedAt: string;
  inflight: number;
  restarts: number;
  keptRunningSchedules?: number;
}

export interface ProjectRoutingStatus {
  /** Maximum number of runtimes that may be active at once. */
  limit: number;
  active: number;
  runtimes: readonly ProjectRuntimeSummary[];
}

export interface ProjectRouting {
  /**
   * Resolves the upstream for a project id, starting its runtime lazily.
   * Failures are reported as {@link ProjectRoutingError} carrying a catalog
   * envelope; any other error is answered as an internal error.
   */
  acquire(projectId: string): Promise<ProjectUpstream>;
  /**
   * Passively resolves the upstream only when the project's runtime is already
   * ready. Never spawns or restarts a cold runtime.
   */
  acquireIfReady?(
    projectId: string,
  ): Promise<
    | { status: "ready"; upstream: ProjectUpstream }
    | { status: "inactive"; runtimeState: string }
  >;
  status(): ProjectRoutingStatus;
}

/** A routing failure that maps to a catalog error code. */
export class ProjectRoutingError extends Error {
  readonly envelope: ErrorEnvelope;

  constructor(envelope: ErrorEnvelope) {
    super(`${envelope.code}: ${envelope.message}`);
    this.name = "ProjectRoutingError";
    this.envelope = envelope;
  }
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export const STRIPPED_UPSTREAM_CORS = new Set([
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-headers",
  "access-control-allow-methods",
  "access-control-expose-headers",
  "access-control-max-age",
]);

export function stripUpstreamCorsHeaders<T extends Record<string, unknown>>(headers: T): T {
  const next: Record<string, unknown> = { ...headers };
  for (const name of Object.keys(next)) {
    if (STRIPPED_UPSTREAM_CORS.has(name.toLowerCase())) {
      delete next[name];
    }
  }
  return next as T;
}

function buildRequestHeaders(
  request: FastifyRequest,
  upstream: ProjectUpstream,
  suppressTrustedOrigin: boolean,
  suppressGatewayInternalSecret: boolean,
): IncomingHttpHeaders {
  const supplied = new Set(
    Object.keys(upstream.headers).map((name) => name.toLowerCase()),
  );
  const headers: IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    // Client-supplied copies of the runtime control headers are never forwarded.
    if (
      HOP_BY_HOP.has(lower) || lower === "host" || supplied.has(lower) ||
      (lower === "x-internal-secret" && suppressGatewayInternalSecret) ||
      (lower === "origin" && suppressTrustedOrigin)
    ) {
      continue;
    }
    headers[lower] = value;
  }
  for (const [name, value] of Object.entries(upstream.headers)) {
    const lower = name.toLowerCase();
    if (lower === "x-internal-secret" && suppressGatewayInternalSecret) {continue;}
    headers[lower] = value;
  }
  headers.host = upstream.socketPath ? upstream.host : `${upstream.host}:${upstream.port}`;
  headers["x-forwarded-for"] = request.ip;
  return headers;
}

/**
 * `/internal/adapter-call` uses x-internal-secret as a capability. The global
 * Gateway auth hook also uses that header to mark a trusted forwarded identity,
 * so do not leak the generated Gateway secret to this project REST endpoint.
 * Normalize equivalent path spellings before matching because the upstream
 * HTTP router may decode or collapse them before route dispatch.
 */
export function isInternalAdapterCallPath(path: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(path, "http://gateway.local").pathname;
  } catch {
    return true;
  }
  const segments: string[] = [];
  try {
    for (const rawSegment of pathname.split("/")) {
      let segment = rawSegment;
      for (let decodeCount = 0; decodeCount < 8; decodeCount += 1) {
        const decoded = decodeURIComponent(segment);
        if (decoded === segment) {break;}
        segment = decoded;
        if (decodeCount === 7 && /%[\da-f]{2}/i.test(segment)) {return true;}
      }
      if (!segment || segment === ".") {continue;}
      if (segment === "..") {segments.pop();}
      else {segments.push(segment);}
    }
  } catch {
    // A malformed encoded path must not retain the Gateway's internal secret;
    // the downstream router may normalize or reject it differently.
    return true;
  }
  return `/${segments.join("/")}`.toLowerCase().endsWith("/api/v1/internal/adapter-call");
}

export function rewrittenStaticProxyPath(
  rawUrl: string,
  params: Record<string, string | undefined>,
  prefix: string,
  rewritePrefix: string,
  upstreamBaseUrl: string,
): string {
  // Keep this in sync with @fastify/http-proxy 11.4.4's generateRewritePrefix
  // and fromParameters: an empty rewrite falls back to upstream.pathname, and
  // parameterized route prefixes are expanded from request.params.
  const pathname = rawUrl.split("?", 1)[0] ?? rawUrl;
  let effectiveRewritePrefix = rewritePrefix || (upstreamBaseUrl ? new URL(upstreamBaseUrl).pathname : "/");
  if (!prefix.endsWith("/") && effectiveRewritePrefix.endsWith("/")) {
    effectiveRewritePrefix = effectiveRewritePrefix.slice(0, -1);
  }
  let destination = pathname;
  if (prefix.includes(":")) {
    const requestedPathElements = pathname.split("/");
    const prefixPathWithVariables = prefix.split("/")
      .map((_, index) => requestedPathElements[index])
      .join("/");
    let rewritePrefixWithVariables = effectiveRewritePrefix;
    for (const [name, value] of Object.entries(params)) {
      rewritePrefixWithVariables = rewritePrefixWithVariables.replace(`:${name}`, String(value));
    }
    if (destination.startsWith(prefixPathWithVariables)) {
      destination = destination.replace(prefixPathWithVariables, rewritePrefixWithVariables);
    }
  } else if (destination.startsWith(prefix)) {
    destination = destination.replace(prefix, effectiveRewritePrefix);
  }
  return destination || "/";
}

export function rewriteStaticProxyRequestHeaders(
  rawUrl: string,
  params: Record<string, string | undefined>,
  prefix: string,
  rewritePrefix: string,
  upstreamBaseUrl: string,
  headers: Record<string, string | string[] | undefined>,
  options?: { suppressTrustedOrigin?: boolean },
): typeof headers {
  let suppressSecret: boolean;
  try {
    const targetPath = rewrittenStaticProxyPath(rawUrl, params, prefix, rewritePrefix, upstreamBaseUrl);
    // reply-from resolves relative source paths against its configured base URL.
    // Classify the same final pathname, including any base pathname, independent
    // of the logical serviceId alias used by the static upstream declaration.
    const source = targetPath.length > 1 && targetPath.startsWith("//") ? `.${targetPath}` : targetPath;
    const destination = new URL(source, upstreamBaseUrl);
    suppressSecret = isInternalAdapterCallPath(destination.pathname);
  } catch {
    suppressSecret = true;
  }
  const suppressOrigin = options?.suppressTrustedOrigin === true;
  const hasStateSecret = Object.keys(headers).some(
    (name) => name.toLowerCase() === "x-state-secret",
  );
  const hasOrigin = suppressOrigin && Object.keys(headers).some(
    (name) => name.toLowerCase() === "origin",
  );
  if (!suppressSecret && !hasStateSecret && !hasOrigin) {return headers;}
  const forwarded = { ...headers };
  for (const name of Object.keys(forwarded)) {
    const lower = name.toLowerCase();
    if (
      lower === "x-state-secret" ||
      (suppressSecret && lower === "x-internal-secret") ||
      (suppressOrigin && lower === "origin")
    ) {
      delete forwarded[name];
    }
  }
  return forwarded;
}

export interface StateDaemonProxySecretOptions {
  serviceId: string;
  stateDaemonSecret?: string;
  authEnabled: boolean;
  method: string;
  authContext?: { permissions: readonly string[]; source?: string };
}

/**
 * Attaches the host-managed `x-state-secret` header for `state-daemon` static
 * proxy requests when authorized. Expects {@link rewriteStaticProxyRequestHeaders}
 * to have already stripped any client-supplied `x-state-secret`.
 */
export function attachStateDaemonSecretHeader(
  headers: Record<string, string | string[] | undefined>,
  options: StateDaemonProxySecretOptions,
): Record<string, string | string[] | undefined> {
  if (options.serviceId !== "state-daemon" || !options.stateDaemonSecret) {
    return headers;
  }
  const method = options.method.toUpperCase();
  const requiredPermission =
    method === "GET" || method === "HEAD"
      ? PERMISSIONS.PLATFORM_SETTINGS_READ
      : PERMISSIONS.PLATFORM_SETTINGS_WRITE;
  const isPatCaller = options.authContext?.source === "api-token";
  const authorized =
    (!options.authEnabled && !isPatCaller) ||
    Boolean(options.authContext && permissionSetAllows(options.authContext.permissions, requiredPermission));
  if (!authorized) {
    return headers;
  }
  return {
    ...headers,
    "x-state-secret": options.stateDaemonSecret,
  };
}

function projectRoutingEnvelope(error: unknown): ErrorEnvelope | undefined {
  return error instanceof ProjectRoutingError
    ? error.envelope
    : error && typeof error === "object" && "envelope" in error && isErrorEnvelope(error.envelope)
      ? error.envelope
      : undefined;
}

function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  error: unknown,
  projectId: string,
  serviceId: string,
): FastifyReply {
  const envelope = projectRoutingEnvelope(error);
  if (envelope) {
    const status = isErrorCode(envelope.code)
      ? getCatalogEntry(envelope.code)?.httpStatus ?? 500
      : 500;
    return reply.code(status).send(createUxFailureResult(envelope));
  }
  request.kbLogger?.error("Project routing failed", error);
  const failure = createErrorEnvelope("KB_PROJECT_RUNTIME_START_FAILED", {
    details: { projectId, serviceId },
    correlationId: String(request.id),
    cause: "The project service runtime could not be resolved.",
  });
  return reply.code(502).send(createUxFailureResult(failure));
}

function forward(
  request: FastifyRequest,
  upstream: ProjectUpstream,
  suppressTrustedOrigin: boolean,
  suppressGatewayInternalSecret: boolean,
  path: string,
  timeoutMs: number,
  signal: AbortSignal,
  bufferedBody?: Buffer,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) {return;}
      settled = true;
      clearTimeout(timeout);
      reject(error);
    };
    const upstreamRequest = httpRequest(
      {
        host: upstream.host,
        port: upstream.port,
        ...(upstream.socketPath ? { socketPath: upstream.socketPath } : {}),
        method: request.method,
        path,
        headers: buildRequestHeaders(request, upstream, suppressTrustedOrigin, suppressGatewayInternalSecret),
      },
      (response) => {
        if (settled) {
          response.destroy();
          return;
        }
        settled = true;
        clearTimeout(timeout);
        upstreamRequest.setTimeout(0);
        resolve(response);
      },
    );
    const timeout = setTimeout(() => {
      const error = Object.assign(new Error("Project upstream request timed out"), { code: "KB_RUNTIME_TIMEOUT" });
      upstreamRequest.destroy(error);
    }, timeoutMs);
    upstreamRequest.once("error", fail);
    signal.addEventListener("abort", () => upstreamRequest.destroy(new Error("Project request cancelled")), { once: true });
    // A client that goes away must not leave the runtime holding the request.
    request.raw.once("close", () => {
      if (!request.raw.complete) {
        upstreamRequest.destroy();
      }
    });
    if (bufferedBody !== undefined) {
      upstreamRequest.end(bufferedBody);
    } else {
      request.raw.pipe(upstreamRequest);
    }
  });
}

export interface ProjectRoutingRbacOptions {
  readonly pdp?: IPolicyDecisionPoint;
  readonly internalSecret?: string;
  readonly eventBus?: IEventBus;
  readonly users?: Pick<UsersStore, "getById">;
  readonly sessions?: Pick<SessionsStore, "hasActiveFamily">;
  readonly apiTokens?: Pick<ApiTokensStore, "findActiveById">;
  readonly catalog?: IEntityRegistry;
  readonly getManifests?: () => readonly { pluginId: string; manifest: ManifestV3 }[];
  /** Controls whether external MCP requests in `local` mode require a valid PAT. Default: `'required'`. */
  readonly localMcpAuth?: "optional" | "required";
  /** Optional host project routing used for passive non-starting lookups (e.g. execution/workers). */
  readonly projectRouting?: ProjectRouting;
}

function isUnifiedPdp(pdp?: IPolicyDecisionPoint): pdp is UnifiedPolicyDecisionPoint {
  return Boolean(pdp && "enumerateScopedPermissions" in pdp && typeof pdp.enumerateScopedPermissions === "function");
}

function normalizeMountBasePath(basePath: string): string {
  const withLeadingSlash = basePath.startsWith("/") ? basePath : `/${basePath}`;
  const stripped = withLeadingSlash.replace(/^\/(?:api\/)?v1(?=\/|$)/, "");
  const collapsed = stripped.replace(/\/+/g, "/").replace(/\/+$/, "");
  return collapsed || "/";
}

function decodePathSegments(pathname: string): string {
  const parts = pathname.split("/").filter(Boolean).map((seg) => {
    try {
      return decodeURIComponent(seg);
    } catch {
      return seg;
    }
  });
  return parts.length > 0 ? `/${parts.join("/")}` : "/";
}

function isUnderMountBase(actualPath: string, mountBase: string): boolean {
  if (mountBase === "/") {
    return false;
  }
  return actualPath === mountBase || actualPath.startsWith(`${mountBase}/`);
}

interface MountedPluginRouteEntry {
  readonly pluginId: string;
  readonly manifest: ManifestV3;
  readonly restBase: string;
  readonly sseBase: string;
  readonly wsBase: string;
}

function buildMountedPluginRouteIndex(
  manifests: readonly { pluginId: string; manifest: ManifestV3 }[],
): MountedPluginRouteEntry[] {
  return manifests.map((entry) => ({
    pluginId: entry.manifest.id || entry.pluginId,
    manifest: entry.manifest,
    restBase: normalizeMountBasePath(resolvePluginBasePath(entry.manifest, "rest", "/v1")),
    sseBase: normalizeMountBasePath(resolvePluginBasePath(entry.manifest, "sse", "/v1")),
    wsBase: normalizeMountBasePath(resolvePluginBasePath(entry.manifest, "ws", "/v1")),
  }));
}

function matchMountedBase(
  entries: readonly MountedPluginRouteEntry[],
  actualPath: string,
  pickBases: (entry: MountedPluginRouteEntry) => readonly string[],
): { entry: MountedPluginRouteEntry; base: string; subPath: string } | undefined {
  let best: { entry: MountedPluginRouteEntry; base: string; subPath: string } | undefined;
  for (const entry of entries) {
    for (const rawBase of pickBases(entry)) {
      const base = normalizeMountBasePath(rawBase);
      if (!isUnderMountBase(actualPath, base)) {
        continue;
      }
      if (!best || base.length > best.base.length) {
        const sub = actualPath.slice(base.length);
        best = { entry, base, subPath: sub ? (sub.startsWith("/") ? sub : `/${sub}`) : "/" };
      }
    }
  }
  return best;
}

const REST_PLATFORM_PLUGIN_SUBROUTES = new Set(["registry", "health", "refresh"]);

function extractProjectPluginIdFromSuffix(
  suffixPath: string,
  manifests?: readonly { pluginId: string; manifest: ManifestV3 }[],
  kind: "ws" | "sse" = "sse",
): string | undefined {
  const actualPath = decodePathSegments(suffixPath);
  if (manifests && manifests.length > 0) {
    const index = buildMountedPluginRouteIndex(manifests);
    const matched = matchMountedBase(
      index,
      actualPath,
      kind === "ws"
        ? (entry) => [entry.wsBase]
        : (entry) => [entry.restBase, entry.sseBase],
    );
    if (matched) {
      return matched.entry.pluginId;
    }
  }
  const parts = suffixPath.split("/").filter(Boolean);
  if ((parts[0] === "plugins" || (parts[0] === "ws" && parts[1] === "plugins"))) {
    const startIdx = parts[0] === "ws" ? 2 : 1;
    const first = parts[startIdx];
    if (!first) {return undefined;}
    if (parts[0] === "plugins" && parts.length === 2 && REST_PLATFORM_PLUGIN_SUBROUTES.has(decodeURIComponent(first))) {
      return undefined;
    }
    if (first.startsWith("@") && parts[startIdx + 1]) {
      return `${decodeURIComponent(first)}/${decodeURIComponent(parts[startIdx + 1]!)}`;
    }
    return decodeURIComponent(first);
  }
  return undefined;
}

function matchManifestPathPattern(pattern: string, actualPath: string): boolean {
  const normPattern = "/" + pattern.replace(/^\/+|\/+$/g, "");
  const normActual = "/" + actualPath.replace(/^\/+|\/+$/g, "");
  if (normPattern === normActual) {return true;}
  const pParts = normPattern.split("/");
  const aParts = normActual.split("/");
  if (pParts.length !== aParts.length) {return false;}
  for (let i = 0; i < pParts.length; i += 1) {
    const p = pParts[i]!;
    if (p.startsWith(":")) {continue;}
    if (p !== aParts[i]) {return false;}
  }
  return true;
}

type ManifestResolution =
  | { readonly ok: true; readonly manifests: readonly { pluginId: string; manifest: ManifestV3 }[] }
  | { readonly ok: false; readonly reason: "catalog_unavailable" };

function resolvePluginSurfaceRequiredPermissions(
  manifestResolution: ManifestResolution,
  pluginId: string | undefined,
  suffixPath: string,
  kind: "ws" | "sse",
  enforceCatalog: boolean,
  method = "GET",
):
  | { ok: true; pluginId?: string; requiredPermissions: string[] }
  | { ok: false; status: 403 | 503; permission?: string; reason: "catalog_unavailable" | "surface_not_found" } {
  if (!enforceCatalog) {
    return { ok: true, ...(pluginId ? { pluginId } : {}), requiredPermissions: [] };
  }
  if (!manifestResolution.ok) {
    if (!pluginId) {
      return { ok: true, requiredPermissions: [] };
    }
    return { ok: false, status: 503, reason: "catalog_unavailable" };
  }

  const actualPath = decodePathSegments(suffixPath);
  const index = buildMountedPluginRouteIndex(manifestResolution.manifests);
  const wsMatch = kind === "ws"
    ? matchMountedBase(index, actualPath, (entry) => [entry.wsBase])
    : undefined;
  const sseMatch = kind === "sse"
    ? matchMountedBase(index, actualPath, (entry) => [entry.sseBase])
    : undefined;
  const restMatch = kind === "sse"
    ? matchMountedBase(index, actualPath, (entry) => [entry.restBase])
    : undefined;
  const primaryMatch = wsMatch ?? restMatch ?? sseMatch;
  const resolvedPluginId = primaryMatch?.entry.pluginId ?? pluginId;

  if (!resolvedPluginId) {
    return { ok: true, requiredPermissions: [] };
  }

  const tier1 = pluginAccessPermissionId(resolvedPluginId);
  const entry = primaryMatch?.entry ?? index.find(
    (m) => m.pluginId === resolvedPluginId || m.manifest.id === resolvedPluginId,
  );
  if (!entry) {
    return { ok: false, status: 403, permission: tier1, reason: "surface_not_found" };
  }

  const required = new Set<string>([tier1]);
  let matched = false;
  const normalizedMethod = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();

  if (kind === "ws") {
    const subPath = wsMatch
      ? wsMatch.subPath
      : (() => {
          const parts = suffixPath.split("/").filter(Boolean);
          const startIdx = parts[0] === "ws" ? 2 : 1;
          const pluginSegments = parts[startIdx]?.startsWith("@") ? 2 : 1;
          return decodePathSegments(parts.slice(startIdx + pluginSegments).join("/"));
        })();
    const channels = entry.manifest.ws?.channels ?? [];
    for (const ch of channels) {
      const chPath = ch.path.startsWith("/") ? ch.path : `/${ch.path}`;
      const fullWithBase = `${entry.wsBase}${chPath}`;
      if (matchManifestPathPattern(chPath, subPath) || matchManifestPathPattern(fullWithBase, actualPath)) {
        matched = true;
        for (const perm of getSurfaceRequiredPermissions(ch)) {
          required.add(resolvePluginPermissionId(entry.manifest.id, perm));
        }
      }
    }
  } else {
    if (sseMatch && (normalizedMethod === "GET" || normalizedMethod === "HEAD")) {
      const streams = entry.manifest.sse?.streams ?? [];
      for (const st of streams) {
        const stPath = st.path.startsWith("/") ? st.path : `/${st.path}`;
        if (matchManifestPathPattern(stPath, sseMatch.subPath)) {
          matched = true;
          for (const perm of getSurfaceRequiredPermissions(st)) {
            required.add(resolvePluginPermissionId(entry.manifest.id, perm));
          }
        }
      }
    }
    if (restMatch) {
      const routes = entry.manifest.rest?.routes ?? [];
      for (const rt of routes) {
        const rtMethod = rt.method.toUpperCase();
        if (rtMethod !== normalizedMethod) {
          continue;
        }
        const rtPath = rt.path.startsWith("/") ? rt.path : `/${rt.path}`;
        if (matchManifestPathPattern(rtPath, restMatch.subPath)) {
          matched = true;
          for (const perm of getSurfaceRequiredPermissions(rt)) {
            required.add(resolvePluginPermissionId(entry.manifest.id, perm));
          }
        }
      }
      if (
        !matched &&
        (normalizedMethod === "GET" || normalizedMethod === "HEAD") &&
        entry.manifest.studio &&
        (restMatch.subPath === "/remoteEntry.js" ||
          restMatch.subPath.startsWith("/widgets/") ||
          restMatch.subPath.startsWith("/assets/") ||
          restMatch.subPath.startsWith("/locales/"))
      ) {
        matched = true;
      }
    }
    if (!matched && (normalizedMethod === "GET" || normalizedMethod === "HEAD")) {
      const normalizedActualPath = actualPath.startsWith("/") ? actualPath : `/${actualPath}`;
      const pluginAssetPrefix = `/plugins/${entry.pluginId}/`;
      if (normalizedActualPath.startsWith(pluginAssetPrefix)) {
        const remainder = normalizedActualPath.slice(pluginAssetPrefix.length);
        if (
          (remainder.startsWith("widgets/") && Boolean(entry.manifest.studio)) ||
          remainder.startsWith("locales/") ||
          remainder === "readme" ||
          remainder === "changelog"
        ) {
          matched = true;
        }
      }
    }
  }

  if (!matched) {
    return { ok: false, status: 403, permission: tier1, reason: "surface_not_found" };
  }
  return { ok: true, pluginId: entry.pluginId, requiredPermissions: [...required] };
}

/**
 * Registers `ALL /api/v1/projects/:projectId/:serviceId/*`. The service id is
 * checked before resolving its project-specific connection.
 * Call after the global auth hooks and before `app.ready()`.
 */
export async function registerProjectRoutes(
  app: FastifyInstance,
  services: readonly ProjectServiceDeclaration[],
  projectTransport: Pick<IServiceTransport, "resolveProjectService">,
  timeoutMs = 30_000,
  originTrust: ProjectOriginTrustOptions = { publicUrl: process.env.GATEWAY_PUBLIC_URL, authEnabled: true },
  websocketServer?: Server,
  rbacOptions?: ProjectRoutingRbacOptions,
): Promise<void> {
  validateProjectServiceDeclarations(services);
  await app.register(async function projectRoutes(scope) {
    const pendingWebSocketLeases = new WeakMap<
      FastifyRequest,
      { upstream: ProjectServiceConnectionInfo; release(): void; requiredPermissions: string[] }
    >();
    if (websocketServer) {
      await scope.register(fastifyWebsocket, {
        options: {
          server: websocketServer,
          maxPayload: 16 * 1024 * 1024,
          handleProtocols(protocols) { return protocols.values().next().value ?? false; },
        },
        preClose(done) {
          for (const client of this.websocketServer.clients) { client.terminate(); }
          websocketServer.removeAllListeners("upgrade");
          this.websocketServer.close(done);
        },
      });
      scope.addHook("onResponse", (request, _reply, done) => {
        const lease = pendingWebSocketLeases.get(request);
        if (lease) {
          pendingWebSocketLeases.delete(request);
          lease.release();
        }
        done();
      });
    }
    // The body is streamed to the runtime as-is: no parsing, no size cap here.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_request, payload, done) => {
      done(null, payload);
    });

    const resolveManifests = (): ManifestResolution => {
      if (rbacOptions?.getManifests) {
        try {
          return { ok: true, manifests: rbacOptions.getManifests() };
        } catch {
          return { ok: false, reason: "catalog_unavailable" };
        }
      }
      if (rbacOptions?.catalog) {
        try {
          return { ok: true, manifests: rbacOptions.catalog.snapshot().manifests };
        } catch {
          return { ok: false, reason: "catalog_unavailable" };
        }
      }
      return { ok: false, reason: "catalog_unavailable" };
    };
    let inflightCatalogRefresh: Promise<void> | undefined;
    let lastCatalogRefreshAt = 0;
    const CATALOG_REFRESH_COOLDOWN_MS = 2_000;
    const refreshCatalogIfSupported = async (): Promise<boolean> => {
      const catalog = rbacOptions?.catalog;
      if (!catalog || typeof catalog.refresh !== "function") {
        return false;
      }
      const now = Date.now();
      if (!inflightCatalogRefresh && now - lastCatalogRefreshAt < CATALOG_REFRESH_COOLDOWN_MS) {
        return false;
      }
      if (!inflightCatalogRefresh) {
        inflightCatalogRefresh = Promise.resolve()
          .then(() => catalog.refresh())
          .finally(() => {
            lastCatalogRefreshAt = Date.now();
            inflightCatalogRefresh = undefined;
          });
      }
      try {
        await inflightCatalogRefresh;
        return true;
      } catch {
        return false;
      }
    };
    type ManifestEntry = { pluginId: string; manifest: ManifestV3 };
    const projectManifestCache = new Map<string, { manifests: readonly ManifestEntry[]; fetchedAt: number }>();
    const inflightProjectManifests = new Map<string, Promise<readonly ManifestEntry[]>>();
    const PROJECT_MANIFEST_CACHE_MS = 2_000;
    const mergeManifests = (
      base: readonly ManifestEntry[],
      override: readonly ManifestEntry[],
    ): ManifestEntry[] => {
      const byId = new Map<string, ManifestEntry>();
      for (const entry of base) { byId.set(entry.pluginId, entry); }
      for (const entry of override) { byId.set(entry.pluginId, entry); }
      return [...byId.values()];
    };
    const fetchProjectRestManifests = async (projectId: string): Promise<readonly ManifestEntry[]> => {
      if (!services.some((candidate) => candidate.serviceId === "rest")) {
        return [];
      }
      const cached = projectManifestCache.get(projectId);
      if (cached && Date.now() - cached.fetchedAt < PROJECT_MANIFEST_CACHE_MS) {
        return cached.manifests;
      }
      let inflight = inflightProjectManifests.get(projectId);
      if (!inflight) {
        inflight = (async () => {
          let upstream: ProjectServiceConnectionInfo | undefined;
          try {
            upstream = await projectTransport.resolveProjectService(projectId, "rest");
            if (!upstream) { return []; }
            const parsedUrl = new URL(upstream.baseUrl);
            const path = `${upstream.pathPrefix ?? ""}/api/v1/plugins/registry`;
            const headers: IncomingHttpHeaders = {
              ...(upstream.headers ?? {}),
              ...(rbacOptions?.internalSecret
                ? forwardedIdentityHeaders(LOCAL_ADMIN_CONTEXT, rbacOptions.internalSecret)
                : {}),
              host: upstream.socketPath ? parsedUrl.host : parsedUrl.hostname,
              accept: "application/json",
            };
            const rawBody = await new Promise<string>((resolve, reject) => {
              const req = httpRequest(
                upstream!.socketPath
                  ? { socketPath: upstream!.socketPath, method: "GET", path, headers }
                  : {
                      hostname: parsedUrl.hostname,
                      port: Number(parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80)),
                      method: "GET",
                      path,
                      headers,
                    },
                (res) => {
                  if ((res.statusCode ?? 500) < 200 || (res.statusCode ?? 500) >= 300) {
                    res.resume();
                    reject(new Error(`Project registry returned HTTP ${res.statusCode}`));
                    return;
                  }
                  const chunks: Buffer[] = [];
                  res.on("data", (chunk: Buffer) => chunks.push(chunk));
                  res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
                },
              );
              req.setTimeout(5_000, () => {
                req.destroy(new Error("Project registry fetch timed out"));
              });
              req.once("error", reject);
              req.end();
            });
            const parsed = JSON.parse(rawBody) as {
              ok?: boolean;
              data?: { manifests?: unknown };
              manifests?: unknown;
            };
            const rawManifests = Array.isArray(parsed?.data?.manifests)
              ? parsed.data.manifests
              : Array.isArray(parsed?.manifests)
                ? parsed.manifests
                : [];
            const manifests: ManifestEntry[] = [];
            for (const item of rawManifests) {
              if (!item || typeof item !== "object") { continue; }
              const record = item as { pluginId?: unknown; manifest?: unknown };
              const manifest = record.manifest as ManifestV3 | undefined;
              if (
                typeof record.pluginId === "string" &&
                manifest &&
                typeof manifest === "object" &&
                manifest.schema === "kb.plugin/3"
              ) {
                manifests.push({ pluginId: record.pluginId, manifest });
              }
            }
            projectManifestCache.set(projectId, { manifests, fetchedAt: Date.now() });
            return manifests;
          } catch {
            return [];
          } finally {
            upstream?.release?.();
          }
        })().finally(() => {
          inflightProjectManifests.delete(projectId);
        });
        inflightProjectManifests.set(projectId, inflight);
      }
      return inflight;
    };
    const enforcePluginCatalog = originTrust.authEnabled !== false && isUnifiedPdp(rbacOptions?.pdp);
    const enforcePluginCatalogForRequest = (auth: AuthContext | undefined, isPat = false): boolean =>
      (enforcePluginCatalog || isPat || auth?.source === "api-token") && isUnifiedPdp(rbacOptions?.pdp);

    const authorizeAndStampProjectIdentity = async (
      request: FastifyRequest<{ Params: { projectId: string; serviceId: string } }>,
      projectId: string,
      serviceId: string,
      targetPluginId?: string,
      extraRequiredPermissions: readonly string[] = [],
      anyOfRequiredPermissions: readonly string[] = [],
    ): Promise<{ ok: true; requiredPermissions: string[]; anyOfRequiredPermissions: string[] } | { ok: false; permission: string; status?: 401 | 403 | 503 }> => {
      if (originTrust.authEnabled === false && serviceId === "mcp") {
        const localMcpAuth = rbacOptions?.localMcpAuth ?? "required";
        if (localMcpAuth === "required" && request.authContext?.source !== "api-token") {
          return { ok: false, permission: "mcp-token", status: 401 };
        }
      }
      const isPatCaller =
        request.principal?.kind === "pat" || request.authContext?.source === "api-token";
      if (isPatCaller && !rbacOptions?.internalSecret) {
        return { ok: false, permission: "internal-forwarding", status: 503 };
      }
      if ((originTrust.authEnabled === false && !isPatCaller) || !isUnifiedPdp(rbacOptions?.pdp)) {
        if (isPatCaller && !isUnifiedPdp(rbacOptions?.pdp)) {
          return { ok: false, permission: PERMISSIONS.PROJECTS_READ };
        }
        if (originTrust.authEnabled === false && request.authContext && rbacOptions?.internalSecret) {
          const localAuth: AuthContext = {
            ...request.authContext,
            projectId,
          };
          request.authContext = localAuth;
          stripForwardedIdentityHeaders(request.headers);
          Object.assign(
            request.headers,
            forwardedIdentityHeaders(localAuth, rbacOptions.internalSecret),
          );
        }
        return { ok: true, requiredPermissions: [], anyOfRequiredPermissions: [] };
      }
      const auth = request.authContext;
      if (!auth) {
        return { ok: false, permission: PERMISSIONS.PROJECTS_READ };
      }
      if (
        serviceId === "mcp" &&
        (auth.source === "host-runner" ||
          (auth.type === "machine" &&
            auth.source !== "platform-app" &&
            auth.source !== "automation" &&
            (!auth.projectId || auth.projectId === projectId)))
      ) {
        return { ok: true, requiredPermissions: [], anyOfRequiredPermissions: [] };
      }

      const principal = request.principal ?? authContextToPrincipal(auth, {
        sessionFamilyId: request.userAuthContext?.familyId,
      });

      // H5: Enforce explicit PAT project-scope constraint BEFORE service forwarding.
      if (
        principal.kind === "pat" &&
        principal.allowedProjectIds !== null &&
        !principal.allowedProjectIds.includes(projectId)
      ) {
        return { ok: false, permission: PERMISSIONS.PROJECTS_READ };
      }

      // Separate project-scope eligibility (not excluded, visible/accessible, within PAT scope)
      // from `projects:read` metadata permission so a constrained PAT holding ONLY `workflows:read`
      // on `project-open-a` (`S-401.6`) reaches Workflow for canonical permission enforcement.
      const scoped = await rbacOptions.pdp.enumerateScopedPermissions(principal, { projectId });
      if (scoped.permissions.length === 0) {
        return { ok: false, permission: PERMISSIONS.PROJECTS_READ };
      }

      const requiredSet = new Set<string>(extraRequiredPermissions);
      if (targetPluginId) {
        requiredSet.add(pluginAccessPermissionId(targetPluginId));
      }
      const requiredPermissions = [...requiredSet];
      for (const perm of requiredPermissions) {
        if (!permissionSetAllows(scoped.permissions, perm)) {
          return { ok: false, permission: perm };
        }
      }
      const anyOfList = [...new Set<string>(anyOfRequiredPermissions)];
      if (anyOfList.length > 0 && !anyOfList.some((perm) => permissionSetAllows(scoped.permissions, perm))) {
        return { ok: false, permission: anyOfList[0]! };
      }

      const projectAuth: AuthContext = {
        ...auth,
        projectId,
        permissions: scoped.permissions,
        policyRevision: scoped.policyRevision,
        ...(scoped.authorityValidUntil !== undefined
          ? { authorityValidUntil: scoped.authorityValidUntil }
          : {}),
      };
      request.authContext = projectAuth;
      if (rbacOptions.internalSecret) {
        const forwardedAuth: AuthContext =
          principal.kind === "human" && principal.sessionFamilyId
            ? { ...projectAuth, tokenId: principal.sessionFamilyId }
            : projectAuth;
        stripForwardedIdentityHeaders(request.headers);
        Object.assign(
          request.headers,
          forwardedIdentityHeaders(forwardedAuth, rbacOptions.internalSecret),
        );
      }
      return { ok: true, requiredPermissions, anyOfRequiredPermissions: anyOfList };
    };

    const attachLiveRevocationWatcher = (
      request: FastifyRequest,
      projectId: string,
      targetPluginId: string | undefined,
      requiredPermissions: readonly string[],
      onRevoked: () => void,
      anyOfRequiredPermissions: readonly string[] = [],
    ): (() => void) | undefined => {
      const isPatCaller =
        request.principal?.kind === "pat" || request.authContext?.source === "api-token";
      if ((originTrust.authEnabled === false && !isPatCaller) || !isUnifiedPdp(rbacOptions?.pdp) || !request.authContext) {
        return undefined;
      }
      const authSnapshot = request.authContext;
      const userSnap = request.userAuthContext;
      const principal = request.principal ?? authContextToPrincipal(authSnapshot, {
        sessionFamilyId: userSnap?.familyId,
      });
      const immutableRequired = new Set<string>(requiredPermissions);
      if (targetPluginId) {
        immutableRequired.add(pluginAccessPermissionId(targetPluginId));
      }
      let terminated = false;

      const recheck = async () => {
        if (terminated) {return;}
        if (authSnapshot.type === "user" && rbacOptions.users) {
          const liveUser = await rbacOptions.users.getById(authSnapshot.userId);
          if (!liveUser || liveUser.status !== "active") {
            terminated = true;
            onRevoked();
            return;
          }
          if (
            userSnap &&
            (userSnap.source === "cookie" || userSnap.source === "bearer") &&
            rbacOptions.sessions &&
            !(await rbacOptions.sessions.hasActiveFamily(userSnap.familyId, authSnapshot.userId))
          ) {
            terminated = true;
            onRevoked();
            return;
          }
          if (
            userSnap?.source === "api-token" &&
            rbacOptions.apiTokens &&
            !(await rbacOptions.apiTokens.findActiveById(
              userSnap.familyId,
              authSnapshot.namespaceId,
              undefined,
              originTrust.authEnabled === false ? "local" : "secured",
            ))
          ) {
            terminated = true;
            onRevoked();
            return;
          }
        }
        if (!isUnifiedPdp(rbacOptions.pdp)) {return;}
        const scoped = await rbacOptions.pdp.enumerateScopedPermissions(principal, { projectId });
        if (scoped.permissions.length === 0) {
          terminated = true;
          onRevoked();
          return;
        }
        // H7: Re-verify ALL immutable required permissions (Tier-1 + Tier-2 capabilities!).
        for (const reqPerm of immutableRequired) {
          if (!permissionSetAllows(scoped.permissions, reqPerm)) {
            terminated = true;
            onRevoked();
            return;
          }
        }
        if (
          anyOfRequiredPermissions.length > 0 &&
          !anyOfRequiredPermissions.some((reqPerm) => permissionSetAllows(scoped.permissions, reqPerm))
        ) {
          terminated = true;
          onRevoked();
          return;
        }
      };

      const unsub = rbacOptions.eventBus?.subscribe<{ tenantId?: string }>(
        RBAC_UPDATED_TOPIC,
        async (evt) => {
          if (!evt?.tenantId || evt.tenantId === authSnapshot.namespaceId) {
            await recheck();
          }
        },
      );
      const timer = setInterval(() => {
        void recheck();
      }, 500);
      timer.unref?.();

      return () => {
        terminated = true;
        clearInterval(timer);
        unsub?.();
      };
    };

    const projectHandler = async (request: FastifyRequest<{ Params: { projectId: string; serviceId: string } }>, reply: FastifyReply) => {
        const { projectId, serviceId } = request.params;
        if (!projectId.trim()) {
          const error = createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
            message: "A project ID is required for project service routing.",
            hint: "Include a registered project ID in `/api/v1/projects/<project-id>/...`, then retry.",
            correlationId: String(request.id),
          });
          return reply.code(400).send(createUxFailureResult(error));
        }

        const rawUrlForAuth = request.raw.url ?? request.url;
        const pathnameForAuth = rawUrlForAuth.split("?", 1)[0] ?? rawUrlForAuth;
        const suffixForAuth = pathnameForAuth.split("/").slice(6).join("/");
        const execWorkersOp =
          serviceId === "rest" && request.method === "GET" && suffixForAuth === "execution/workers"
            ? "get"
            : serviceId === "rest" && request.method === "POST" && suffixForAuth === "execution/workers/warm"
              ? "warm"
              : serviceId === "rest" &&
                  request.method === "POST" &&
                  /^execution\/workers\/[^/]+\/recycle$/.test(suffixForAuth)
                ? "recycle"
                : null;
        let sseSurfacePerms: ReturnType<typeof resolvePluginSurfaceRequiredPermissions>;
        let fallbackPluginId: string | undefined;
        if (execWorkersOp !== null) {
          fallbackPluginId = undefined;
          sseSurfacePerms = {
            ok: true,
            requiredPermissions: [
              execWorkersOp === "get"
                ? PERMISSIONS.PLATFORM_SETTINGS_READ
                : PERMISSIONS.PLATFORM_SETTINGS_WRITE,
            ],
          };
        } else {
          let manifestResolutionForAuth = resolveManifests();
          fallbackPluginId = extractProjectPluginIdFromSuffix(
            suffixForAuth,
            manifestResolutionForAuth.ok ? manifestResolutionForAuth.manifests : undefined,
            "sse",
          );
          const isPatForCatalog =
            request.principal?.kind === "pat" || request.authContext?.source === "api-token";
          const enforceCatalogForSse = enforcePluginCatalogForRequest(request.authContext, isPatForCatalog);
          sseSurfacePerms = resolvePluginSurfaceRequiredPermissions(
            manifestResolutionForAuth,
            fallbackPluginId,
            suffixForAuth,
            "sse",
            enforceCatalogForSse,
            request.method,
          );
          if (!sseSurfacePerms.ok && sseSurfacePerms.reason === "surface_not_found") {
            if (await refreshCatalogIfSupported()) {
              manifestResolutionForAuth = resolveManifests();
              fallbackPluginId = extractProjectPluginIdFromSuffix(
                suffixForAuth,
                manifestResolutionForAuth.ok ? manifestResolutionForAuth.manifests : undefined,
                "sse",
              );
              sseSurfacePerms = resolvePluginSurfaceRequiredPermissions(
                manifestResolutionForAuth,
                fallbackPluginId,
                suffixForAuth,
                "sse",
                enforceCatalogForSse,
                request.method,
              );
            }
          }
          if (
            !sseSurfacePerms.ok &&
            sseSurfacePerms.reason === "surface_not_found" &&
            serviceId === "rest" &&
            enforceCatalogForSse
          ) {
            const projectManifests = await fetchProjectRestManifests(projectId);
            if (projectManifests.length > 0) {
              const baseManifests = manifestResolutionForAuth.ok ? manifestResolutionForAuth.manifests : [];
              const mergedManifests = mergeManifests(baseManifests, projectManifests);
              manifestResolutionForAuth = { ok: true, manifests: mergedManifests };
              fallbackPluginId = extractProjectPluginIdFromSuffix(
                suffixForAuth,
                mergedManifests,
                "sse",
              );
              sseSurfacePerms = resolvePluginSurfaceRequiredPermissions(
                manifestResolutionForAuth,
                fallbackPluginId,
                suffixForAuth,
                "sse",
                enforceCatalogForSse,
                request.method,
              );
            }
          }
        }
        if (!sseSurfacePerms.ok) {
          if (sseSurfacePerms.status === 503) {
            const error = createErrorEnvelope("KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE", {
              message: "Plugin catalog is unavailable; cannot authorize plugin route.",
              correlationId: String(request.id),
            });
            return reply.code(503).send(createUxFailureResult(error));
          }
          const error = createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: sseSurfacePerms.permission ?? pluginAccessPermissionId(fallbackPluginId ?? "") },
            message: `Plugin surface "${suffixForAuth}" is not registered in the plugin catalog.`,
            correlationId: String(request.id),
          });
          return reply.code(403).send(createUxFailureResult(error));
        }
        const isRestLogsRoute =
          serviceId === "rest" && (suffixForAuth === "logs" || suffixForAuth.startsWith("logs/"));
        const anyOfSurfacePerms = isRestLogsRoute
          ? [PERMISSIONS.LOGS_READ, PERMISSIONS.AUDIT_READ]
          : [];
        const targetPluginId = sseSurfacePerms.pluginId ?? fallbackPluginId;
        const authz = await authorizeAndStampProjectIdentity(
          request,
          projectId,
          serviceId,
          targetPluginId,
          sseSurfacePerms.requiredPermissions,
          anyOfSurfacePerms,
        );
        if (!authz.ok) {
          if (authz.status === 401) {
            const error = createErrorEnvelope("KB_AUTH_REQUIRED", {
              message: "External MCP requires a valid scoped personal API token (KB_MCP_TOKEN).",
              hint: "Mint a project-scoped token via Studio (Connect external agent / API Tokens) or `kb auth tokens`.",
              correlationId: String(request.id),
            });
            return reply.code(401).send(createUxFailureResult(error));
          }
          const error = createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: authz.permission },
            message: `Caller lacks required permission "${authz.permission}" on project "${projectId}".`,
            correlationId: String(request.id),
          });
          return reply.code(403).send(createUxFailureResult(error));
        }
        const suppressTrustedOrigin = isTrustedGatewayOrigin({
          origin: typeof request.headers.origin === "string" ? request.headers.origin : undefined,
          host: typeof request.raw.headers.host === "string" ? request.raw.headers.host : undefined,
          peerAddress: request.raw.socket.remoteAddress,
          localPort: request.raw.socket.localPort,
        }, originTrust);
        const service = services.find((candidate) => candidate.serviceId === serviceId);
        if (!service) {
          const error = createErrorEnvelope("KB_PROJECT_SERVICE_NOT_FOUND", {
            details: { path: request.url, projectId, serviceId },
            correlationId: String(request.id),
          });
          return reply.code(404).send(createUxFailureResult(error));
        }

        const rawUrl = request.raw.url ?? request.url;
        const pathname = rawUrl.split("?", 1)[0] ?? rawUrl;
        const pathParts = pathname.split("/");
        const suffixPath = pathParts.slice(6).join("/");
        const query = rawUrl.includes("?") ? `?${rawUrl.split("?").slice(1).join("?")}` : "";
        const suffix = `/${suffixPath}${query}`;
        const isHealthRequest = request.method === "GET" && suffixPath === "health";
        const sendRuntimeFailure = (reason: string): FastifyReply => {
          const error = createErrorEnvelope("KB_PROJECT_RUNTIME_START_FAILED", {
            details: { projectId, serviceId },
            correlationId: String(request.id),
            cause: reason,
          });
          return reply.code(502).send(createUxFailureResult(error));
        };
        const sendHealthFailure = (reason: string): FastifyReply =>
          sendRuntimeFailure(reason);

        let upstream: ProjectServiceConnectionInfo | undefined;
        let bufferedBody: Buffer | undefined;
        const passiveRouting = rbacOptions?.projectRouting;
        let expectedRuntimeGeneration: string | undefined;

        if (execWorkersOp === "warm" || execWorkersOp === "recycle") {
          const rawHeader = request.headers["x-kb-runtime-generation"];
          let headerGen: string | undefined;
          if (rawHeader !== undefined) {
            if (typeof rawHeader !== "string" || rawHeader.trim().length === 0) {
              const invalid = createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
                message: "x-kb-runtime-generation header must be a non-empty string.",
                correlationId: String(request.id),
              });
              return reply.code(400).send(createUxFailureResult(invalid));
            }
            headerGen = rawHeader.trim();
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;
          const MAX_CONTROL_BODY_BYTES = 16 * 1024;
          for await (const chunk of request.raw) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > MAX_CONTROL_BODY_BYTES) {
              const invalid = createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
                message: "Request body exceeds maximum size for execution worker control endpoint.",
                correlationId: String(request.id),
              });
              return reply.code(400).send(createUxFailureResult(invalid));
            }
            chunks.push(buf);
          }
          bufferedBody = Buffer.concat(chunks);
          let bodyGen: string | undefined;
          if (bufferedBody.length > 0) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(bufferedBody.toString("utf8"));
            } catch {
              const invalid = createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
                message: "Request body must be valid JSON.",
                correlationId: String(request.id),
              });
              return reply.code(400).send(createUxFailureResult(invalid));
            }
            if (parsed !== null) {
              if (typeof parsed !== "object" || Array.isArray(parsed)) {
                const invalid = createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
                  message: "Request body must be a JSON object.",
                  correlationId: String(request.id),
                });
                return reply.code(400).send(createUxFailureResult(invalid));
              }
              if ("runtimeGeneration" in parsed) {
                const val = (parsed as { runtimeGeneration?: unknown }).runtimeGeneration;
                if (val !== undefined && val !== null) {
                  if (typeof val !== "string" || val.trim().length === 0) {
                    const invalid = createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
                      message: "runtimeGeneration must be a non-empty string.",
                      correlationId: String(request.id),
                    });
                    return reply.code(400).send(createUxFailureResult(invalid));
                  }
                  bodyGen = val.trim();
                }
              }
            }
          }

          if (headerGen !== undefined && bodyGen !== undefined && headerGen !== bodyGen) {
            const conflict = createErrorEnvelope("WORKER_STATE_CONFLICT", {
              message: "x-kb-runtime-generation header conflicts with body runtimeGeneration.",
              correlationId: String(request.id),
              details: { projectId, expectedRuntimeGeneration: headerGen, runtimeGeneration: bodyGen },
            });
            return reply.code(409).send(createUxFailureResult(conflict));
          }
          expectedRuntimeGeneration = headerGen ?? bodyGen;
        }

        if (
          execWorkersOp !== null &&
          passiveRouting?.acquireIfReady &&
          (execWorkersOp === "get" ||
            execWorkersOp === "recycle" ||
            (execWorkersOp === "warm" && expectedRuntimeGeneration !== undefined))
        ) {
          let passive: Awaited<ReturnType<NonNullable<ProjectRouting["acquireIfReady"]>>>;
          try {
            passive = await passiveRouting.acquireIfReady(projectId);
          } catch (error) {
            return sendError(reply, request, error, projectId, serviceId);
          }
          if (passive.status !== "ready") {
            if (execWorkersOp === "get") {
              return reply.code(200).send({
                ok: true,
                data: {
                  schema: "kb.execution.workers/1",
                  ts: new Date().toISOString(),
                  projectId,
                  runtimeState: passive.runtimeState,
                  runtimeGeneration: null,
                  mode: "unavailable",
                  healthy: false,
                  summary: {
                    total: 0,
                    idle: 0,
                    busy: 0,
                    draining: 0,
                    starting: 0,
                    stopped: 0,
                    queued: 0,
                    treeUnverified: 0,
                    workersRecycled: 0,
                    workerCrashes: 0,
                    acquireTimeouts: 0,
                    queueFullRejections: 0,
                  },
                  limits: null,
                  stats: null,
                  lastStartFailure: null,
                  workers: [],
                },
              });
            }
            const conflict = createErrorEnvelope("WORKER_STATE_CONFLICT", {
              message: `Project runtime is currently ${passive.runtimeState}; refresh workers before retrying.`,
              correlationId: String(request.id),
              details: { projectId, runtimeState: passive.runtimeState },
            });
            return reply.code(409).send(createUxFailureResult(conflict));
          }
          upstream = {
            baseUrl: `http://${passive.upstream.host}:${passive.upstream.port}`,
            pathPrefix: `/${serviceId}`,
            headers: passive.upstream.headers,
            release: passive.upstream.release,
            ...(passive.upstream.socketPath ? { socketPath: passive.upstream.socketPath } : {}),
          };
        } else {
          try {
            upstream = await projectTransport.resolveProjectService(projectId, serviceId);
          } catch (error) {
            if (isHealthRequest && !projectRoutingEnvelope(error)) {
              return sendHealthFailure("The project service runtime could not be acquired.");
            }
            return sendError(reply, request, error, projectId, serviceId);
          }
        }
        if (!upstream) {
          if (isHealthRequest) {return sendHealthFailure("The project service runtime address is unavailable.");}
          return sendError(reply, request, new ProjectRoutingError(createErrorEnvelope(
            "KB_HOST_SERVICE_ADDRESS_MISSING",
            { details: { service: serviceId, project: projectId }, correlationId: String(request.id) },
          )), projectId, serviceId);
        }

        // The service's public prefix is removed; the declared internal base is restored.
        const serviceBase = service.rewritePrefix === "/" ? "" : service.rewritePrefix;
        const path = isHealthRequest
          ? `${upstream.pathPrefix ?? ""}${service.healthCheck}`
          : `${upstream.pathPrefix ?? ""}${serviceBase}${suffix}`;

        let released = false;
        const release = () => {
          if (released) {return;}
          released = true;
          upstream?.release?.();
        };
        const abortController = new AbortController();
        reply.raw.once("close", () => {
          if (!reply.raw.writableEnded) {abortController.abort();}
        });
        let response: IncomingMessage;
        try {
          response = await forward(request, {
            host: upstream.socketPath ? new URL(upstream.baseUrl).host : new URL(upstream.baseUrl).hostname,
            port: Number(new URL(upstream.baseUrl).port || 80),
            ...(upstream.socketPath ? { socketPath: upstream.socketPath } : {}),
            headers: upstream.headers ?? {},
            release,
          },
          suppressTrustedOrigin,
          isInternalAdapterCallPath(path),
          path,
          timeoutMs,
          abortController.signal,
          bufferedBody,
        );
        } catch (error) {
          release();
          if (isHealthRequest) {
            const reason = error instanceof Error ? error.message : String(error);
            return sendHealthFailure(reason);
          }
          if (error && typeof error === "object" && "code" in error && error.code === "KB_RUNTIME_TIMEOUT") {
            const envelope = createErrorEnvelope("KB_RUNTIME_TIMEOUT", {
              details: { timeoutMs: String(timeoutMs), serviceId },
              correlationId: String(request.id),
            });
            const status = isErrorCode(envelope.code) ? getCatalogEntry(envelope.code)?.httpStatus : undefined;
            if (status === undefined) {
              return sendRuntimeFailure(
                `The project runtime timeout error ${envelope.code} has no catalogued HTTP status.`,
              );
            }
            return reply.code(status).send(createUxFailureResult(envelope));
          }
          if (abortController.signal.aborted) {return reply;}
          request.kbLogger?.warn("Project runtime unreachable", {
            projectId,
            error: error instanceof Error ? error.message : String(error),
          });
          return sendRuntimeFailure(
            "The project service runtime could not be reached.",
          );
        }
        response.once("close", release);
        response.once("end", release);

        if ((response.statusCode ?? 502) >= 400) {
          for (const [name, value] of Object.entries(response.headers)) {
            const lowerName = name.toLowerCase();
            if (
              value !== undefined &&
              !HOP_BY_HOP.has(lowerName) &&
              !STRIPPED_UPSTREAM_CORS.has(lowerName) &&
              lowerName !== "content-length" &&
              lowerName !== "content-type"
            ) {
              reply.header(name, value);
            }
          }
          const chunks: Buffer[] = [];
          for await (const chunk of response) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const rawBody = Buffer.concat(chunks);
          const body = rawBody.toString("utf8");
          if (isHealthRequest) {
            return sendHealthFailure(
              `The declared health endpoint returned HTTP ${response.statusCode ?? 502}.`,
            );
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(body);
          } catch {
            parsed = undefined;
          }
          const isJsonRpcError =
            serviceId === "mcp" &&
            parsed !== null &&
            typeof parsed === "object" &&
            "jsonrpc" in parsed &&
            parsed.jsonrpc === "2.0" &&
            "error" in parsed &&
            parsed.error !== null &&
            typeof parsed.error === "object" &&
            "code" in parsed.error &&
            typeof parsed.error.code === "number";
          if (isJsonRpcError) {
            const upstreamStatus = response.statusCode ?? 502;
            const contentType = response.headers["content-type"];
            reply.header("content-type", typeof contentType === "string" ? contentType : "application/json");
            return reply.code(upstreamStatus).send(rawBody);
          }
          const hasErrorPayload = parsed !== null && typeof parsed === "object" && "error" in parsed
            && parsed.error !== null && typeof parsed.error === "object" && "code" in parsed.error;
          if (hasErrorPayload) {
            const upstreamStatus = response.statusCode ?? 502;
            const failure = normalizeHttpFailure(parsed, {
              correlationId: String(request.id),
              statusCode: upstreamStatus,
            });
            return reply.code(upstreamStatus).send(failure);
          }
          const upstreamStatus = response.statusCode ?? 502;
          const route = `${request.method} ${path.split("?", 1)[0]}`;
          const correlationId = String(request.id);
          const error = upstreamStatus === 404
            ? createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
                details: { upstreamStatus: String(upstreamStatus) },
                correlationId,
              })
            : upstreamStatus === 400
              ? createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
                  correlationId,
                })
              : upstreamStatus === 401
                ? createErrorEnvelope("KB_AUTH_REQUIRED", {
                    details: { gatewayUrl: gatewayRequestUrl(request) },
                    correlationId,
                  })
                : upstreamStatus === 403
                  ? createErrorEnvelope("KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE", {
                      details: { requestStage: route, httpStatus: String(upstreamStatus) },
                      correlationId,
                    })
                  : createErrorEnvelope("KB_RUNTIME_COMMAND_FAILED", {
                      templateValues: { binary: "kb" },
                      details: { upstreamStatus: String(upstreamStatus), route },
                      correlationId,
                    });
          return reply.code(upstreamStatus).send(createUxFailureResult(error));
        }

        if (isHealthRequest) {
          const chunks: Buffer[] = [];
          for await (const chunk of response) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          let payload: unknown;
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            return sendHealthFailure("The declared health endpoint did not return JSON.");
          }
          if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
            return sendHealthFailure("The declared health endpoint did not return a health object.");
          }
          const health = payload as Record<string, unknown>;
          if (health.status === "unhealthy" || health.ready === false) {
            return sendHealthFailure("The declared health endpoint did not report a healthy status.");
          }
          return reply.code(200).send(createUxSuccessResult(payload));
        }

        for (const [name, value] of Object.entries(response.headers)) {
          const lowerName = name.toLowerCase();
          if (value !== undefined && !HOP_BY_HOP.has(lowerName) && !STRIPPED_UPSTREAM_CORS.has(lowerName)) {
            reply.header(name, value);
          }
        }
        const upstreamContentType = String(response.headers["content-type"] ?? "").toLowerCase();
        if (upstreamContentType.includes("text/event-stream")) {
          const stopWatch = attachLiveRevocationWatcher(
            request,
            projectId,
            targetPluginId,
            authz.requiredPermissions,
            () => {
              abortController.abort();
              response.destroy();
              if (!reply.raw.writableEnded) {
                reply.raw.end();
              }
            },
            authz.anyOfRequiredPermissions,
          );
          if (stopWatch) {
            response.once("close", stopWatch);
            response.once("end", stopWatch);
            reply.raw.once("close", stopWatch);
          }
        }
        return reply.code(response.statusCode ?? 502).send(response);
      };

    const registerProjectRoute = (url: string, supportsWebSocket: boolean) => {
      const common = {
        url,
        schema: { hide: true },
        handler: projectHandler,
      };
      if (supportsWebSocket && websocketServer) {
        scope.route<{ Params: { projectId: string; serviceId: string } }>({
          ...common,
          method: "GET",
          preHandler: async (request, reply) => {
            if (request.headers.upgrade?.toLowerCase() !== "websocket") {return;}
            if (!request.authContext) {
              return reply.code(401).send({ ok: false, error: { code: "KB_AUTH_REQUIRED", message: "Authentication is required." } });
            }
            if (request.authContext.source === "host-runner" || request.authContext.source === "platform-app") {
              return reply.code(403).send({ ok: false, error: { code: "KB_AUTH_FORBIDDEN", message: "Credential source cannot open project WebSocket connections." } });
            }
            const rawUrl = request.raw.url ?? request.url;
            const wsRoute = projectPluginWebSocketPath(rawUrl, request.params.projectId, request.params.serviceId);
            if (!wsRoute) {
              return reply.code(404).send({ ok: false, error: { code: "KB_PROJECT_SERVICE_NOT_FOUND", message: "Project WebSocket route was not found." } });
            }
            const wsSuffix = wsRoute.path.replace(/^\/+/, "");
            let wsManifestResolution = resolveManifests();
            let fallbackWsPluginId = extractProjectPluginIdFromSuffix(
              wsSuffix,
              wsManifestResolution.ok ? wsManifestResolution.manifests : undefined,
              "ws",
            );
            const isPatForWs =
              request.principal?.kind === "pat" || request.authContext.source === "api-token";
            const enforceCatalogForWs = enforcePluginCatalogForRequest(request.authContext, isPatForWs);
            let wsSurfacePerms = resolvePluginSurfaceRequiredPermissions(
              wsManifestResolution,
              fallbackWsPluginId,
              wsSuffix,
              "ws",
              enforceCatalogForWs,
              "GET",
            );
            if (!wsSurfacePerms.ok && wsSurfacePerms.reason === "surface_not_found") {
              if (await refreshCatalogIfSupported()) {
                wsManifestResolution = resolveManifests();
                fallbackWsPluginId = extractProjectPluginIdFromSuffix(
                  wsSuffix,
                  wsManifestResolution.ok ? wsManifestResolution.manifests : undefined,
                  "ws",
                );
                wsSurfacePerms = resolvePluginSurfaceRequiredPermissions(
                  wsManifestResolution,
                  fallbackWsPluginId,
                  wsSuffix,
                  "ws",
                  enforceCatalogForWs,
                  "GET",
                );
              }
            }
            if (
              !wsSurfacePerms.ok &&
              wsSurfacePerms.reason === "surface_not_found" &&
              request.params.serviceId === "rest" &&
              enforceCatalogForWs
            ) {
              const projectManifests = await fetchProjectRestManifests(request.params.projectId);
              if (projectManifests.length > 0) {
                const baseManifests = wsManifestResolution.ok ? wsManifestResolution.manifests : [];
                const mergedManifests = mergeManifests(baseManifests, projectManifests);
                wsManifestResolution = { ok: true, manifests: mergedManifests };
                fallbackWsPluginId = extractProjectPluginIdFromSuffix(
                  wsSuffix,
                  mergedManifests,
                  "ws",
                );
                wsSurfacePerms = resolvePluginSurfaceRequiredPermissions(
                  wsManifestResolution,
                  fallbackWsPluginId,
                  wsSuffix,
                  "ws",
                  enforceCatalogForWs,
                  "GET",
                );
              }
            }
            if (!wsSurfacePerms.ok) {
              if (wsSurfacePerms.status === 503) {
                return reply.code(503).send({
                  ok: false,
                  error: createErrorEnvelope("KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE", {
                    message: "Plugin catalog is unavailable; cannot authorize plugin WebSocket.",
                    correlationId: String(request.id),
                  }),
                });
              }
              return reply.code(403).send({
                ok: false,
                error: createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                  details: { permission: wsSurfacePerms.permission ?? pluginAccessPermissionId(fallbackWsPluginId ?? "") },
                  message: `Plugin WebSocket surface "${wsSuffix}" is not registered in the plugin catalog.`,
                  correlationId: String(request.id),
                }),
              });
            }
            const wsPluginId = wsSurfacePerms.pluginId ?? fallbackWsPluginId;
            const wsAuthz = await authorizeAndStampProjectIdentity(
              request,
              request.params.projectId,
              request.params.serviceId,
              wsPluginId,
              wsSurfacePerms.requiredPermissions,
            );
            if (!wsAuthz.ok) {
              if (wsAuthz.status === 503) {
                return reply.code(503).send({
                  ok: false,
                  error: createErrorEnvelope("KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE", {
                    message: "Cannot forward delegated PAT identity without internal forwarding secret.",
                    correlationId: String(request.id),
                  }),
                });
              }
              return reply.code(wsAuthz.status ?? 403).send({
                ok: false,
                error: createErrorEnvelope(
                  wsAuthz.status === 401 ? "KB_AUTH_REQUIRED" : "KB_AUTH_FORBIDDEN",
                  {
                    details: { permission: wsAuthz.permission },
                    correlationId: String(request.id),
                  },
                ),
              });
            }
            const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
            if (request.userAuthContext?.source === "cookie" && !origin) {
              return reply.code(403).send({ ok: false, error: { code: "KB_AUTH_FORBIDDEN", message: "A trusted Origin is required for cookie-authenticated WebSocket connections." } });
            }
            if (origin && !isTrustedGatewayOrigin({
              origin,
              host: typeof request.raw.headers.host === "string" ? request.raw.headers.host : undefined,
              peerAddress: request.raw.socket.remoteAddress,
              localPort: request.raw.socket.localPort,
            }, originTrust)) {
              return reply.code(403).send({ ok: false, error: { code: "KB_AUTH_FORBIDDEN", message: "The WebSocket Origin is not trusted." } });
            }
            const service = services.find((candidate) => candidate.serviceId === request.params.serviceId);
            if (!service || service.serviceId !== "rest") {
              return reply.code(404).send({ ok: false, error: { code: "KB_PROJECT_SERVICE_NOT_FOUND", message: "Project WebSocket service was not found." } });
            }
            let upstream: ProjectServiceConnectionInfo | undefined;
            try {
              upstream = await projectTransport.resolveProjectService(request.params.projectId, service.serviceId);
            } catch (error) {
              return sendError(reply, request, error, request.params.projectId, service.serviceId);
            }
            if (!upstream) {
              return sendError(reply, request, new ProjectRoutingError(createErrorEnvelope(
                "KB_HOST_SERVICE_ADDRESS_MISSING",
                { details: { service: service.serviceId, project: request.params.projectId }, correlationId: String(request.id) },
              )), request.params.projectId, service.serviceId);
            }
            let released = false;
            const release = (): void => {
              if (released) {return;}
              released = true;
              upstream.release?.();
            };
            if (request.raw.socket.destroyed) {
              release();
              return;
            }
            pendingWebSocketLeases.set(request, {
              upstream,
              release,
              requiredPermissions: wsAuthz.requiredPermissions,
            });
            request.raw.socket.once("close", () => {
              pendingWebSocketLeases.delete(request);
              release();
            });
          },
          wsHandler: async (client, request) => {
            const route = projectPluginWebSocketPath(request.raw.url ?? request.url, request.params.projectId, request.params.serviceId);
            if (!route) { client.close(1008, "Project WebSocket route not found"); return; }
            const service = services.find((candidate) => candidate.serviceId === request.params.serviceId);
            if (!service || service.serviceId !== "rest") { client.close(1008, "Project WebSocket service not found"); return; }
            const pending = pendingWebSocketLeases.get(request);
            pendingWebSocketLeases.delete(request);
            if (!pending) {client.close(1011, "Project WebSocket lease unavailable"); return;}

            const clientSocket = client as unknown as WebSocket;
            const projectUpstream = pending.upstream;
            const leaseSignal =
              "signal" in projectUpstream && projectUpstream.signal instanceof AbortSignal
                ? projectUpstream.signal
                : undefined;
            let projectWs: WebSocket | undefined;
            let clientClosed = false;
            const onAbortEarly = (): void => {
              clientClosed = true;
              if (clientSocket.readyState === WebSocket.OPEN) {
                clientSocket.close(1012, "Service Restart");
              }
              pending.release();
            };
            if (leaseSignal?.aborted) {
              onAbortEarly();
              return;
            }
            const stopWsWatchRef: { current?: () => void } = {};
            const onLeaseAbort = (): void => {
              clientClosed = true;
              stopWsWatchRef.current?.();
              if (clientSocket.readyState === WebSocket.OPEN) {
                clientSocket.close(1012, "Service Restart");
              }
              projectWs?.terminate();
              release();
            };
            const release = (): void => {
              leaseSignal?.removeEventListener("abort", onLeaseAbort);
              pending.release();
            };
            leaseSignal?.addEventListener("abort", onLeaseAbort, { once: true });
            const wsManifests = resolveManifests();
            const wsPluginId = extractProjectPluginIdFromSuffix(
              route.path.replace(/^\/+/, ""),
              wsManifests.ok ? wsManifests.manifests : undefined,
              "ws",
            );
            const stopWsWatch = attachLiveRevocationWatcher(
              request,
              request.params.projectId,
              wsPluginId,
              pending.requiredPermissions,
              () => {
                if (clientSocket.readyState === WebSocket.OPEN) {
                  clientSocket.close(1008, "Access revoked");
                }
                projectWs?.terminate();
                release();
              },
            );
            stopWsWatchRef.current = stopWsWatch;
            clientSocket.once("close", () => {
              clientClosed = true;
              stopWsWatch?.();
              projectWs?.terminate();
              release();
            });
            clientSocket.once("error", () => {
              clientClosed = true;
              stopWsWatch?.();
              projectWs?.terminate();
              release();
            });

            try {
              if (clientClosed || clientSocket.readyState !== WebSocket.OPEN) {release(); return;}
              const serviceBase = service.rewritePrefix === "/" ? "" : service.rewritePrefix;
              const targetPath = `${projectUpstream.pathPrefix ?? ""}${serviceBase}${route.path}${route.query ? `?${route.query}` : ""}`;
              const target = new URL(targetPath, projectUpstream.baseUrl);
              target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
              const identityHeaders: Record<string, string> = {};
              for (const name of FORWARDED_IDENTITY_HEADER_NAMES) {
                const value = request.headers[name];
                if (typeof value === "string") { identityHeaders[name] = value; }
              }
              const protocols = clientSocket.protocol ? [clientSocket.protocol] : [];
              projectWs = new WebSocket(target, protocols, {
                headers: {
                  ...identityHeaders,
                  ...projectUpstream.headers,
                  "x-request-id": String(request.id),
                  "x-trace-id": typeof request.headers["x-trace-id"] === "string" ? request.headers["x-trace-id"] : String(request.id),
                },
                handshakeTimeout: 10_000,
                maxPayload: 16 * 1024 * 1024,
              });
              clientSocket.pause();
              pumpBidirectional(clientSocket, projectWs, request.kbLogger ?? {
                info: (message: string, meta?: Record<string, unknown>) => request.log.info(meta, message),
                warn: (message: string, meta?: Record<string, unknown>) => request.log.warn(meta, message),
              });
              projectWs.once("open", () => {
                clientSocket.resume();
              });
              projectWs.once("close", release);
              projectWs.once("error", () => {
                if (clientSocket.readyState === WebSocket.OPEN) {clientSocket.close(1011, "Project WebSocket unavailable");}
                release();
              });
              projectWs.once("unexpected-response", (upstreamRequest, response) => {
                request.log.warn({ statusCode: response.statusCode }, "Project WebSocket upstream rejected the upgrade");
                response.destroy();
                upstreamRequest.destroy();
                projectWs?.terminate();
                if (clientSocket.readyState === WebSocket.OPEN) {clientSocket.close(1011, "Project WebSocket unavailable");}
                release();
              });
            } catch (error) {
              release();
              request.kbLogger?.warn("Project WebSocket upstream could not be resolved", {
                error: error instanceof Error ? error.message : String(error),
              });
              if (clientSocket.readyState === WebSocket.OPEN) {clientSocket.close(1011, "Project WebSocket unavailable");}
            }
          },
        });
        scope.route<{ Params: { projectId: string; serviceId: string } }>({ ...common, method: ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"] });
        return;
      }
      scope.route<{ Params: { projectId: string; serviceId: string } }>({
        ...common,
        // HEAD is exposed by Fastify for the GET route and reaches the same handler.
        method: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      });
    };
    registerProjectRoute(`${PROJECT_ROUTE_PREFIX}/:projectId/:serviceId`, false);
    registerProjectRoute(`${PROJECT_ROUTE_PREFIX}/:projectId/:serviceId/*`, true);
  });
}

interface ProjectWebSocketRoute {
  path: string;
  query: string;
}

function projectPluginWebSocketPath(
  rawUrl: string,
  projectId: string,
  serviceId: string,
): ProjectWebSocketRoute | undefined {
  if (serviceId !== "rest") {return undefined;}
  const queryIndex = rawUrl.indexOf("?");
  const pathname = queryIndex < 0 ? rawUrl : rawUrl.slice(0, queryIndex);
  if (pathname.split("/").some((part) => part === "." || part === "..")) {return undefined;}
  const prefix = `${PROJECT_ROUTE_PREFIX}/${projectId}/rest`;
  if (!pathname.startsWith(`${prefix}/ws/plugins/`)) {return undefined;}
  if (!/^\/api\/v1\/projects\/[A-Za-z0-9_-]+\/rest\/ws\/plugins\/[A-Za-z0-9._~@-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(pathname)) {return undefined;}
  const query = queryIndex < 0 ? "" : rawUrl.slice(queryIndex + 1);
  const search = new URLSearchParams(query);
  search.delete("access_token");
  return { path: pathname.slice(prefix.length), query: search.toString() };
}
