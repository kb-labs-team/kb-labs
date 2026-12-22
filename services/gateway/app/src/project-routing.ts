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
import { FORWARDED_IDENTITY_HEADER_NAMES } from "@kb-labs/gateway-contracts";
import { pumpBidirectional } from "./ws/pump.js";
import { createErrorEnvelope, getCatalogEntry, isErrorCode, isErrorEnvelope, normalizeHttpFailure, type ErrorEnvelope } from "@kb-labs/core-platform";
import { PERMISSIONS } from "@kb-labs/core-contracts";
import type { IServiceTransport, ProjectServiceConnectionInfo } from "@kb-labs/core-platform";
import { validateProjectServiceDeclarations, type ProjectServiceDeclaration } from "@kb-labs/plugin-contracts";
import { createUxFailureResult, createUxSuccessResult } from "@kb-labs/core-platform/ux-result";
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
  const hasStateSecret = Object.keys(headers).some(
    (name) => name.toLowerCase() === "x-state-secret",
  );
  if (!suppressSecret && !hasStateSecret) {return headers;}
  const forwarded = { ...headers };
  for (const name of Object.keys(forwarded)) {
    const lower = name.toLowerCase();
    if (lower === "x-state-secret" || (suppressSecret && lower === "x-internal-secret")) {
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
  authContext?: { permissions: readonly string[] };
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
  const authorized =
    !options.authEnabled ||
    Boolean(options.authContext?.permissions.includes(requiredPermission));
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
    request.raw.pipe(upstreamRequest);
  });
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
): Promise<void> {
  validateProjectServiceDeclarations(services);
  await app.register(async function projectRoutes(scope) {
    const pendingWebSocketLeases = new WeakMap<FastifyRequest, { upstream: ProjectServiceConnectionInfo; release(): void }>();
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
        const sendRuntimeFailure = (
          reason: string,
          upstreamStatus?: number,
        ): FastifyReply => {
          const error = createErrorEnvelope("KB_PROJECT_RUNTIME_START_FAILED", {
            details: {
              projectId,
              serviceId,
              ...(upstreamStatus === undefined ? {} : { upstreamStatus: String(upstreamStatus) }),
            },
            correlationId: String(request.id),
            cause: reason,
          });
          return reply.code(502).send(createUxFailureResult(error));
        };
        const sendHealthFailure = (reason: string, upstreamStatus?: number): FastifyReply =>
          sendRuntimeFailure(reason, upstreamStatus);

        let upstream: ProjectServiceConnectionInfo | undefined;
        try {
          upstream = await projectTransport.resolveProjectService(projectId, serviceId);
        } catch (error) {
          if (isHealthRequest && !projectRoutingEnvelope(error)) {
            return sendHealthFailure("The project service runtime could not be acquired.");
          }
          return sendError(reply, request, error, projectId, serviceId);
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
            if (value !== undefined && !HOP_BY_HOP.has(lowerName) && lowerName !== "content-length" && lowerName !== "content-type") {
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
              response.statusCode,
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
          const code = upstreamStatus === 404 ? "KB_RUNTIME_RESOURCE_NOT_FOUND"
            : upstreamStatus === 400 ? "KB_RUNTIME_INPUT_INVALID"
              : upstreamStatus === 401 ? "KB_AUTH_REQUIRED"
                : upstreamStatus === 403 ? "KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE"
                  : "KB_RUNTIME_COMMAND_FAILED";
          const route = `${request.method} ${path.split("?", 1)[0]}`;
          const error = createErrorEnvelope(code, {
            ...(code === "KB_RUNTIME_COMMAND_FAILED" ? { templateValues: { binary: "kb" } } : {}),
            ...(code === "KB_RUNTIME_INPUT_INVALID"
              ? {}
              : {
                  details: code === "KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE"
                    ? { requestStage: route, httpStatus: String(upstreamStatus) }
                    : code === "KB_RUNTIME_COMMAND_FAILED"
                      ? { upstreamStatus: String(upstreamStatus), route }
                      : { upstreamStatus: String(upstreamStatus) },
                }),
            correlationId: String(request.id),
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
          if (value !== undefined && !HOP_BY_HOP.has(name.toLowerCase())) {
            reply.header(name, value);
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
            if (!projectPluginWebSocketPath(rawUrl, request.params.projectId, request.params.serviceId)) {
              return reply.code(404).send({ ok: false, error: { code: "KB_PROJECT_SERVICE_NOT_FOUND", message: "Project WebSocket route was not found." } });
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
            pendingWebSocketLeases.set(request, { upstream, release });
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
            const release = pending.release;
            let projectWs: WebSocket | undefined;
            let clientClosed = false;
            clientSocket.once("close", () => {
              clientClosed = true;
              projectWs?.terminate();
              release();
            });
            clientSocket.once("error", () => {
              clientClosed = true;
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
