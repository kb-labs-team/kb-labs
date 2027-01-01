import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import fastifyHttpProxy from "@fastify/http-proxy";
import { PERMISSIONS, pluginAccessPermissionId } from "@kb-labs/core-contracts";
import { createCatalogErrorEnvelope, type CatalogErrorRequest } from "@kb-labs/core-platform";
import {
  attachStateDaemonSecretHeader,
  registerProjectRoutes,
  rewriteStaticProxyRequestHeaders,
} from "../project-routing.js";
import { registerGatewayUxBoundary } from "../ux-boundary.js";
import { NoOpLogger } from "@kb-labs/core-platform/noop";
import type { ProjectOriginTrustOptions } from "../project-origin.js";

const PROJECT_SERVICES = [{ serviceId: "rest", rewritePrefix: "/api/v1", healthCheck: "/health" }];

function catalogueText(request: CatalogErrorRequest): { message: string; hint: string } {
  const envelope = createCatalogErrorEnvelope(request);
  return { message: envelope.message, hint: envelope.hint };
}

describe("registerProjectRoutes", () => {
  let upstream: Server | undefined;
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    await new Promise<void>((resolve) => {
      if (!upstream) {
        resolve();
        return;
      }
      upstream.closeAllConnections();
      upstream.close(() => resolve());
    });
    upstream = undefined;
    app = undefined;
  });

  it("rejects duplicate or invalid service namespaces at Gateway assembly", async () => {
    app = Fastify();
    const transport = { resolveProjectService: async () => undefined };
    await expect(registerProjectRoutes(app, [
      { serviceId: "rest", rewritePrefix: "/api/v1", healthCheck: "/health" },
      { serviceId: "rest", rewritePrefix: "/api/v2", healthCheck: "/health" },
    ], transport)).rejects.toThrow(/duplicate project service id/i);
    await expect(registerProjectRoutes(app, [
      { serviceId: "rest/api", rewritePrefix: "/api/v1", healthCheck: "/health" },
    ], transport)).rejects.toThrow(/invalid project service id/i);
  });

  async function setup(transport: (port: number) => { resolveProjectService: (projectId: string, serviceId: string) => Promise<{ baseUrl: string; pathPrefix?: string; headers: Record<string, string>; release: () => void } | undefined> }, upstreamReply?: { statusCode: number; body: string; contentType?: string; headers?: Record<string, string>; stall?: boolean; stream?: boolean } | Array<{ statusCode: number; body: string; contentType?: string; headers?: Record<string, string>; stall?: boolean; stream?: boolean }>, services = PROJECT_SERVICES, timeoutMs = 30_000, originTrust: ProjectOriginTrustOptions = { authEnabled: true }, trustProxy = false) {
    const seen: Array<{ url?: string; headers: Record<string, unknown>; body: string }> = [];
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
        const reply = Array.isArray(upstreamReply) ? upstreamReply[seen.length - 1] : upstreamReply;
        if (reply?.stall) {return;}
        if (reply?.stream) {
          res.writeHead(reply.statusCode, { "content-type": "text/event-stream" });
          res.write("data: open\\n\\n");
          return;
        }
        res.writeHead(reply?.statusCode ?? 202, {
          "x-up": "1",
          "content-type": reply?.contentType ?? "application/json",
          ...reply?.headers,
        });
        res.end(reply?.body ?? '"ok"');
      });
    });
    await new Promise<void>((resolve) => {
      upstream!.listen(0, "127.0.0.1", resolve);
    });
    const port = (upstream.address() as { port: number }).port;
    app = Fastify({ trustProxy });
    await registerProjectRoutes(app, services, transport(port), timeoutMs, originTrust);
    await app.ready();
    return seen;
  }

  it("rewrites the service namespace, replaces control headers and releases once", async () => {
    let released = 0;
    const seen = await setup((port) => ({
      resolveProjectService: async (id, serviceId) => {
        expect(id).toBe("prj_a");
        expect(serviceId).toBe("rest");
        return {
          baseUrl: `http://127.0.0.1:${port}`,
          pathPrefix: "/rest",
          headers: { "x-kb-runtime-token": "real" },
          release: () => {
            released += 1;
          },
        };
      },
    }));

    const res = await app!.inject({
      method: "POST",
      url: "/api/v1/projects/prj_a/rest/analytics/events?x=1",
      headers: { "x-kb-runtime-token": "forged", "content-type": "application/json" },
      payload: '{"a":1}',
    });

    expect(res.statusCode).toBe(202);
    expect(res.headers["x-up"]).toBe("1");
    expect(seen[0]?.url).toBe("/rest/api/v1/analytics/events?x=1");
    expect(seen[0]?.headers["x-kb-runtime-token"]).toBe("real");
    expect(seen[0]?.body).toBe('{"a":1}');
    expect(released).toBe(1);
  });

  // case: S-323.2
  it("rejects an empty project ID before resolving the project service", async () => {
    let resolveCalls = 0;
    const seen = await setup((port) => ({
      resolveProjectService: async () => {
        resolveCalls += 1;
        return {
          baseUrl: `http://127.0.0.1:${port}`,
          pathPrefix: "/rest",
          headers: {},
          release: () => undefined,
        };
      },
    }));

    const response = await app!.inject({
      method: "POST",
      url: "/api/v1/projects//rest/internal/adapter-call",
      headers: { "content-type": "application/json" },
      payload: "{}",
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      ok: false,
      error: {
        code: "KB_RUNTIME_INPUT_INVALID",
        hint: expect.stringContaining("project ID"),
        correlationId: expect.any(String),
      },
    });
    expect(resolveCalls).toBe(0);
    expect(seen).toHaveLength(0);
  });

  // case: S-323.1
  it("does not forward Gateway identity secret to the REST internal adapter-call route", async () => {
    const seen = await setup((port) => ({
      resolveProjectService: async () => ({
        baseUrl: `http://127.0.0.1:${port}`,
        pathPrefix: "/rest",
        headers: {
          "x-kb-runtime-token": "runtime-secret",
          "x-internal-secret": "trusted-project-route-secret",
        },
        release: () => undefined,
      }),
    }));

    for (const route of [
      "/api/v1/projects/prj_a/rest/internal/adapter-call",
      "/api/v1/projects/prj_a/rest//internal/%61dapter-call",
      "/api/v1/projects/prj_a/rest/internal/../internal/adapter-call",
    ]) {
      const response = await app!.inject({
        method: "POST",
        url: route,
        headers: {
          "x-internal-secret": "gateway-internal-secret",
          "x-kb-auth-user-id": "member-1",
          "content-type": "application/json",
        },
        payload: "{}",
      });

      expect(response.statusCode, `${route}: ${response.body}; upstream=${JSON.stringify(seen.at(-1))}`).toBe(202);
      expect(seen.at(-1)?.headers["x-internal-secret"], route).toBeUndefined();
      expect(seen.at(-1)?.headers["x-kb-runtime-token"], route).toBe("runtime-secret");
    }

    const ordinary = await app!.inject({
      method: "GET",
      url: "/api/v1/projects/prj_a/rest/analytics/events",
      headers: { "x-internal-secret": "gateway-internal-secret", "x-kb-auth-source": "browser-session" },
    });
    expect(ordinary.statusCode).toBe(202);
    expect(seen.at(-1)?.headers["x-kb-auth-source"]).toBe("browser-session");
    expect(seen.at(-1)?.headers["x-internal-secret"]).toBe("trusted-project-route-secret");
  });

  // case: S-323.1
  it("filters the generated secret on the actual static HTTP proxy after prefix rewrite", async () => {
    const seen: Array<{ url: string; secret?: string }> = [];
    upstream = createServer((request, response) => {
      const secret = request.headers["x-internal-secret"];
      seen.push({ url: request.url ?? "", secret: typeof secret === "string" ? secret : undefined });
      response.writeHead(secret ? 200 : 403, { "content-type": "application/json" });
      response.end(JSON.stringify(secret ? { ok: true } : { ok: false, error: { code: "KB_AUTH_FORBIDDEN" } }));
    });
    await new Promise<void>((resolve) => {
      upstream!.listen(0, "127.0.0.1", resolve);
    });
    const port = (upstream.address() as { port: number }).port;
    app = Fastify();
    const prefix = "/api/v1/rest";
    const rewritePrefix = "/api/v1";
    await app.register(fastifyHttpProxy, {
      upstream: `http://127.0.0.1:${port}`,
      prefix,
      rewritePrefix,
      replyOptions: {
        rewriteRequestHeaders: (request, headers) => rewriteStaticProxyRequestHeaders(
          request.raw.url ?? request.url,
          request.params as Record<string, string | undefined>,
          prefix,
          rewritePrefix,
          `http://127.0.0.1:${port}`,
          headers,
        ),
      },
    });
    await app.ready();

    const aliases = [
      "/api/v1/rest/internal/adapter-call",
      "/api/v1/rest/internal/%61dapter-call",
      "/api/v1/rest/%69nternal/adapter-call",
      "/api/v1/rest//internal/adapter-call",
      "/api/v1/rest/internal/../internal/adapter-call",
      "/api/v1/rest/internal%2Fadapter-call",
    ];
    for (const path of aliases) {
      const previousCount = seen.length;
      const response = await app.inject({
        method: "POST",
        url: path,
        headers: { "x-internal-secret": "gateway-internal-secret", "content-type": "application/json" },
        payload: "{}",
      });
      expect([403, 404], path).toContain(response.statusCode);
      if (seen.length > previousCount) {
        expect(seen.at(-1)?.secret, path).toBeUndefined();
      }
    }

    const ordinary = await app.inject({
      method: "GET",
      url: "/api/v1/rest/health",
      headers: { "x-internal-secret": "gateway-internal-secret" },
    });
    expect(ordinary.statusCode).toBe(200);
    expect(seen.at(-1)).toEqual({ url: "/api/v1/health", secret: "gateway-internal-secret" });
  });

  // case: S-323.1
  it("uses the resolved http-proxy destination for parameterized, relative, and empty rewrite prefixes", async () => {
    const seen: Array<{ url: string; secret?: string }> = [];
    upstream = createServer((request, response) => {
      const secret = request.headers["x-internal-secret"];
      seen.push({ url: request.url ?? "", secret: typeof secret === "string" ? secret : undefined });
      response.writeHead(secret ? 200 : 403, { "content-type": "application/json" });
      response.end(JSON.stringify(secret ? { ok: true } : { ok: false, error: { code: "KB_AUTH_FORBIDDEN" } }));
    });
    await new Promise<void>((resolve) => {
      upstream!.listen(0, "127.0.0.1", resolve);
    });
    const port = (upstream.address() as { port: number }).port;
    const proxyConfigs = [
      {
        prefix: "/api/v1/:tenant/rest",
        rewritePrefix: "/api/v1",
        upstream: `http://127.0.0.1:${port}`,
        path: "/api/v1/acme/rest/internal/adapter-call",
      },
      {
        prefix: "/api/v1/rest",
        rewritePrefix: "",
        upstream: `http://127.0.0.1:${port}/api/v1`,
        path: "/api/v1/rest/internal/adapter-call",
      },
      {
        prefix: "/api/v1/:tenant/rest",
        rewritePrefix: "v1",
        upstream: `http://127.0.0.1:${port}/api/`,
        path: "/api/v1/acme/rest/internal/adapter-call",
      },
      {
        prefix: "/api/v1/rest",
        rewritePrefix: "",
        upstream: `http://127.0.0.1:${port}/api/v1/`,
        path: "/api/v1/rest/internal/adapter-call",
      },
    ];

    for (const config of proxyConfigs) {
      const proxyApp = Fastify();
      await proxyApp.register(fastifyHttpProxy, {
        upstream: config.upstream,
        prefix: config.prefix,
        rewritePrefix: config.rewritePrefix,
        replyOptions: {
          rewriteRequestHeaders: (request, headers) => rewriteStaticProxyRequestHeaders(
            request.raw.url ?? request.url,
            request.params as Record<string, string | undefined>,
            config.prefix,
            config.rewritePrefix,
            config.upstream,
            headers,
          ),
        },
      });
      await proxyApp.ready();
      try {
        const response = await proxyApp.inject({
          method: "POST",
          url: config.path,
          headers: { "x-internal-secret": "gateway-internal-secret", "content-type": "application/json" },
          payload: "{}",
        });
        expect(response.statusCode, config.path).toBe(403);
        expect(seen.at(-1)).toEqual({ url: "/api/v1/internal/adapter-call", secret: undefined });
      } finally {
        await proxyApp.close();
      }
    }
  });

  it("strips client-supplied x-state-secret headers on static proxy routes", () => {
    const rewritten = rewriteStaticProxyRequestHeaders(
      "/api/v1/rest/health",
      {},
      "/api/v1/rest",
      "/api/v1",
      "http://127.0.0.1:5050",
      {
        "X-State-Secret": "spoofed-state-secret",
        "x-other-header": "keep-me",
      },
    );
    expect(rewritten["X-State-Secret"]).toBeUndefined();
    expect(rewritten["x-state-secret"]).toBeUndefined();
    expect(rewritten["x-other-header"]).toBe("keep-me");
  });

  // case: S-381.1
  it("attaches x-state-secret for state-daemon only in local mode or for authorized secured requests", () => {
    const rewrite = (options: {
      serviceId: string;
      stateDaemonSecret?: string;
      authEnabled: boolean;
      method: string;
      authContext?: { permissions: readonly string[] };
    }) => {
      const stripped = rewriteStaticProxyRequestHeaders(
        "/api/v1/state/namespace/key",
        {},
        "/api/v1/state",
        "/state",
        "http://127.0.0.1:7777",
        {
          "X-State-Secret": "spoofed-client-secret",
          "x-other-header": "keep-me",
        },
      );
      return attachStateDaemonSecretHeader(stripped, options);
    };

    const secret = "host-state-secret";

    // Local mode always attaches the configured secret and drops the spoofed one.
    const localResult = rewrite({
      serviceId: "state-daemon",
      stateDaemonSecret: secret,
      authEnabled: false,
      method: "GET",
    });
    expect(localResult["X-State-Secret"]).toBeUndefined();
    expect(localResult["x-state-secret"]).toBe(secret);
    expect(localResult["x-other-header"]).toBe("keep-me");

    // Secured mode attaches for READ on GET/HEAD (case-insensitive).
    for (const method of ["GET", "HEAD", "get", "head"]) {
      const allowed = rewrite({
        serviceId: "state-daemon",
        stateDaemonSecret: secret,
        authEnabled: true,
        method,
        authContext: { permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ] },
      });
      expect(allowed["X-State-Secret"], method).toBeUndefined();
      expect(allowed["x-state-secret"], method).toBe(secret);
    }

    // Secured mode attaches for WRITE on mutating methods (case-insensitive).
    for (const method of ["PUT", "POST", "DELETE", "PATCH", "put"]) {
      const allowed = rewrite({
        serviceId: "state-daemon",
        stateDaemonSecret: secret,
        authEnabled: true,
        method,
        authContext: { permissions: [PERMISSIONS.PLATFORM_SETTINGS_WRITE] },
      });
      expect(allowed["X-State-Secret"], method).toBeUndefined();
      expect(allowed["x-state-secret"], method).toBe(secret);
    }

    // Secured mode omits x-state-secret when authContext is missing.
    const missingAuth = rewrite({
      serviceId: "state-daemon",
      stateDaemonSecret: secret,
      authEnabled: true,
      method: "GET",
    });
    expect(missingAuth["X-State-Secret"]).toBeUndefined();
    expect(missingAuth["x-state-secret"]).toBeUndefined();

    // Secured mode omits x-state-secret when caller lacks PLATFORM_SETTINGS_READ on GET/HEAD.
    for (const method of ["GET", "HEAD"]) {
      const deniedRead = rewrite({
        serviceId: "state-daemon",
        stateDaemonSecret: secret,
        authEnabled: true,
        method,
        authContext: { permissions: [PERMISSIONS.PLATFORM_SETTINGS_WRITE] },
      });
      expect(deniedRead["X-State-Secret"], method).toBeUndefined();
      expect(deniedRead["x-state-secret"], method).toBeUndefined();
    }

    // Secured mode omits x-state-secret when caller lacks PLATFORM_SETTINGS_WRITE on mutating methods.
    for (const method of ["PUT", "POST", "DELETE", "PATCH"]) {
      const deniedWrite = rewrite({
        serviceId: "state-daemon",
        stateDaemonSecret: secret,
        authEnabled: true,
        method,
        authContext: { permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ] },
      });
      expect(deniedWrite["X-State-Secret"], method).toBeUndefined();
      expect(deniedWrite["x-state-secret"], method).toBeUndefined();
    }

    // Non-state-daemon upstreams never receive x-state-secret.
    const otherUpstream = rewrite({
      serviceId: "rest",
      stateDaemonSecret: secret,
      authEnabled: false,
      method: "GET",
      authContext: { permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ] },
    });
    expect(otherUpstream["X-State-Secret"]).toBeUndefined();
    expect(otherUpstream["x-state-secret"]).toBeUndefined();

    // Unconfigured secret never attaches x-state-secret.
    const unconfigured = rewrite({
      serviceId: "state-daemon",
      stateDaemonSecret: undefined,
      authEnabled: false,
      method: "GET",
    });
    expect(unconfigured["X-State-Secret"]).toBeUndefined();
    expect(unconfigured["x-state-secret"]).toBeUndefined();
  });

  it("mounts a service-relative workflow operation under the declared API prefix exactly once", async () => {
    const seen = await setup((port) => ({
      resolveProjectService: async () => ({
        baseUrl: `http://127.0.0.1:${port}`,
        pathPrefix: '',
        headers: {},
        release: () => undefined,
      }),
    }), { statusCode: 200, body: '{"ok":true,"data":{"enabled":true}}' }, [
      { serviceId: 'workflow', rewritePrefix: '/api/v1', healthCheck: '/health' },
    ]);

    const response = await app!.inject({
      method: 'POST',
      url: '/api/v1/projects/prj_a/workflow/crons/journey-cron/enable',
    });

    expect(response.statusCode).toBe(200);
    expect(seen[0]?.url).toBe('/api/v1/crons/journey-cron/enable');
  });

  // case: S-022.2
  it("suppresses only the exact configured Gateway origin on the private project hop", async () => {
    const workflowServices = [{ serviceId: "workflow", rewritePrefix: "/api/v1", healthCheck: "/health" }];
    const seen = await setup((port) => ({
      resolveProjectService: async () => ({
        baseUrl: `http://127.0.0.1:${port}`,
        pathPrefix: "",
        headers: { "x-kb-runtime-token": "runtime-secret" },
        release: () => undefined,
      }),
    }), undefined, workflowServices, 30_000, {
      publicUrl: "https://studio.example.test:8443",
      authEnabled: true,
    }, true);

    const run = (origin?: string, host = "studio.example.test:8443", forwarded?: { host: string; proto: string }) => app!.inject({
      method: "POST",
      url: "/api/v1/projects/prj_a/workflow/workflows/greet/runs",
      headers: {
        host,
        ...(origin === undefined ? {} : { origin }),
        ...(forwarded ? { "x-forwarded-host": forwarded.host, "x-forwarded-proto": forwarded.proto } : {}),
        referer: "https://studio.example.test:8443/p/workflows/definitions/greet",
        "content-type": "application/json",
      },
      payload: JSON.stringify({ inputs: { name: "Ada" } }),
    });

    expect((await run("https://studio.example.test:8443")).statusCode).toBe(202);
    expect(seen[0]?.headers.origin).toBeUndefined();
    expect(seen[0]?.url).toBe("/api/v1/workflows/greet/runs");
    expect(seen[0]?.headers.referer).toBe("https://studio.example.test:8443/p/workflows/definitions/greet");
    expect(seen[0]?.headers["x-kb-runtime-token"]).toBe("runtime-secret");

    expect((await run("https://studio.example.test:8444")).statusCode).toBe(202);
    expect(seen[1]?.headers.origin).toBe("https://studio.example.test:8444");

    expect((await run("https://studio.example.test:8443", "tenant.example.test:8443")).statusCode).toBe(202);
    expect(seen[2]?.headers.origin).toBe("https://studio.example.test:8443");

    expect((await run("null")).statusCode).toBe(202);
    expect(seen[3]?.headers.origin).toBe("null");

    expect((await run(
      "https://studio.example.test:8443",
      "tenant.example.test:8443",
      { host: "studio.example.test:8443", proto: "https" },
    )).statusCode).toBe(202);
    expect(seen[4]?.headers.origin).toBe("https://studio.example.test:8443");

    expect((await run()).statusCode).toBe(202);
    expect(seen[5]?.headers.origin).toBeUndefined();
  });

  it("routes the MCP service root without requiring a trailing slash", async () => {
    const seen = await setup((port) => ({
      resolveProjectService: async () => ({
        baseUrl: `http://127.0.0.1:${port}`,
        pathPrefix: "/mcp",
        headers: {},
        release: () => undefined,
      }),
    }), undefined, [{ serviceId: "mcp", rewritePrefix: "/", healthCheck: "/health" }]);

    const response = await app!.inject({ method: "POST", url: "/api/v1/projects/prj_a/mcp", payload: "{}" });

    expect(response.statusCode).toBe(202);
    expect(seen[0]?.url).toBe("/mcp/");
  });

  it("forwards the MCP service wire fixture through the project route byte-for-byte", async () => {
    const fixturePath = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../e2e/fixtures/journey/project-mcp-responses.json");
    const wireReplies: Array<{ step: string; status: number; headers: Record<string, string>; body: string }> =
      JSON.parse(await readFile(fixturePath, "utf8"));
    const seen = await setup((port) => ({
      resolveProjectService: async () => ({
        baseUrl: `http://127.0.0.1:${port}`,
        pathPrefix: "/mcp",
        headers: {},
        release: () => undefined,
      }),
    }), wireReplies.map(({ status, headers, body }) => ({
      statusCode: status,
      body,
      headers,
    })), [{ serviceId: "mcp", rewritePrefix: "/", healthCheck: "/health" }]);

    for (let index = 0; index < wireReplies.length; index += 1) {
      const reply = wireReplies[index]!;
      const response = await app!.inject({
        method: "POST",
        url: "/api/v1/projects/prj_fixture/mcp",
        headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
        payload: JSON.stringify({ jsonrpc: "2.0", id: index + 1, method: "test" }),
      });
      expect(response.statusCode).toBe(reply.status);
      for (const [name, value] of Object.entries(reply.headers)) {
        expect(response.headers[name]).toBe(value);
      }
      expect(response.rawPayload.toString("utf8")).toBe(reply.body);
    }
    expect(seen).toHaveLength(wireReplies.length);
  });

  // case: S-045.1
  it("preserves MCP Streamable HTTP 406 JSON-RPC error instead of rewriting to 500 KB_RUNTIME_UNEXPECTED", async () => {
    const mcpErrorBody = JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Not Acceptable: Client must accept both application/json and text/event-stream",
      },
      id: null,
    });
    upstream = createServer((_req, res) => {
      res.writeHead(406, { "content-type": "application/json" });
      res.end(mcpErrorBody);
    });
    await new Promise<void>((resolve) => {
      upstream!.listen(0, "127.0.0.1", resolve);
    });
    const port = (upstream.address() as { port: number }).port;
    app = Fastify();
    registerGatewayUxBoundary(app, new NoOpLogger());
    await registerProjectRoutes(
      app,
      [{ serviceId: "mcp", rewritePrefix: "/", healthCheck: "/health" }],
      {
        resolveProjectService: async () => ({
          baseUrl: `http://127.0.0.1:${port}`,
          pathPrefix: "/mcp",
          headers: {},
          release: () => undefined,
        }),
      },
    );
    await app.ready();

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/projects/prj_fixture/mcp",
      headers: { "content-type": "application/json", accept: "application/json" },
      payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });

    expect(response.statusCode, response.body).toBe(406);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.body).toBe(mcpErrorBody);
  });

  // case: S-192.1
  it("returns the catalogued not-found error for an undeclared service without acquiring a runtime", async () => {
    let acquired = false;
    await setup(() => ({
      resolveProjectService: async () => {
        acquired = true;
        throw new Error("unknown service should not acquire a runtime");
      },
    }));

    const res = await app!.inject({
      method: "GET",
      url: "/api/v1/projects/prj_a/unknown-service/health",
    });

    expect(res.statusCode).toBe(404);
    const expectedText = catalogueText({ code: "KB_PROJECT_SERVICE_NOT_FOUND", details: {
      projectId: "prj_a",
      serviceId: "unknown-service",
    } });
    expect(res.json()).toMatchObject({
      ok: false,
      error: {
        code: "KB_PROJECT_SERVICE_NOT_FOUND",
        ...expectedText,
      },
    });
    expect(acquired).toBe(false);
  });

  // case: S-045.1
  it("returns an actionable MCP service envelope and releases when the runtime is unreachable", async () => {
    let released = 0;
    await setup(() => ({
      resolveProjectService: async () => ({ baseUrl: "http://127.0.0.1:1", pathPrefix: "/mcp", headers: {}, release: () => { released += 1; } }),
    }), undefined, [{ serviceId: "mcp", rewritePrefix: "/", healthCheck: "/health" }]);

    const res = await app!.inject({ method: "POST", url: "/api/v1/projects/p/mcp", payload: '{"jsonrpc":"2.0","id":1,"method":"initialize"}' });
    const expectedText = catalogueText({ code: "KB_PROJECT_RUNTIME_START_FAILED", details: {
      projectId: "p",
      serviceId: "mcp",
    } });

    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({
      ok: false,
      error: {
        code: "KB_PROJECT_RUNTIME_START_FAILED",
        ...expectedText,
        correlationId: expect.any(String),
      },
    });
    expect(released).toBe(1);
  });

  // case: S-045.1
  it("returns the same route envelope when project runtime resolution fails", async () => {
    await setup(() => ({
      resolveProjectService: async () => { throw new Error("private resolver detail"); },
    }), undefined, [{ serviceId: "mcp", rewritePrefix: "/", healthCheck: "/health" }]);

    const response = await app!.inject({ method: "POST", url: "/api/v1/projects/p/mcp", payload: "{}" });
    const expectedText = catalogueText({ code: "KB_PROJECT_RUNTIME_START_FAILED", details: {
      projectId: "p",
      serviceId: "mcp",
    } });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      ok: false,
      error: {
        code: "KB_PROJECT_RUNTIME_START_FAILED",
        ...expectedText,
        correlationId: expect.any(String),
      },
    });
    expect(response.body).not.toContain("private resolver detail");
  });

  // case: S-045.1
  it("keeps catalogued project transport errors in the shared UX envelope", async () => {
    await setup(() => ({ resolveProjectService: async () => undefined }));

    const response = await app!.inject({
      method: "POST",
      url: "/api/v1/projects/p/rest/resource",
      payload: "{}",
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      ok: false,
      error: { code: "KB_HOST_SERVICE_ADDRESS_MISSING" },
    });
  });

  // case: PC-002.3, PC-002.8, S-124.11, S-124.13
  it("routes project health through the declared endpoint and wraps the payload", async () => {
    const seen = await setup((port) => ({
      resolveProjectService: async () => ({
        baseUrl: `http://127.0.0.1:${port}`,
        pathPrefix: "/rest",
        headers: {},
        release: () => undefined,
      }),
    }), { statusCode: 200, body: '{"schema":"kb.health/1","status":"healthy"}' });

    const response = await app!.inject({ method: "GET", url: "/api/v1/projects/prj_a/rest/health" });

    expect(seen[0]?.url).toBe("/rest/health");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, data: { schema: "kb.health/1", status: "healthy" } });
  });

  // case: PC-002.8
  it("preserves the declared service health payload when it reports degraded", async () => {
    await setup((port) => ({
      resolveProjectService: async () => ({
        baseUrl: `http://127.0.0.1:${port}`,
        pathPrefix: "/rest",
        headers: {},
        release: () => undefined,
      }),
    }), { statusCode: 200, body: '{"schema":"kb.health/1","status":"degraded"}' });

    const response = await app!.inject({ method: "GET", url: "/api/v1/projects/prj_a/rest/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, data: { schema: "kb.health/1", status: "degraded" } });
  });

  // case: S-226.1
  it("returns one actionable catalogued failure for unhealthy project health", async () => {
    await setup((port) => ({
      resolveProjectService: async () => ({
        baseUrl: `http://127.0.0.1:${port}`,
        pathPrefix: "/rest",
        headers: {},
        release: () => undefined,
      }),
    }), { statusCode: 200, body: '{"schema":"kb.health/1","status":"unhealthy"}' });

    const response = await app!.inject({ method: "GET", url: "/api/v1/projects/prj_a/rest/health" });
    const expectedText = catalogueText({ code: "KB_PROJECT_RUNTIME_START_FAILED", details: {
      projectId: "prj_a",
      serviceId: "rest",
    } });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      ok: false,
      error: {
        code: "KB_PROJECT_RUNTIME_START_FAILED",
        ...expectedText,
      },
    });
  });

  // case: S-226.1
  it("returns one actionable catalogued failure when declared project health is unreachable", async () => {
    await setup(() => ({
      resolveProjectService: async () => ({
        baseUrl: "http://127.0.0.1:1",
        pathPrefix: "/rest",
        headers: {},
        release: () => undefined,
      }),
    }));

    const response = await app!.inject({ method: "GET", url: "/api/v1/projects/prj_a/rest/health" });
    const expectedText = catalogueText({ code: "KB_PROJECT_RUNTIME_START_FAILED", details: {
      projectId: "prj_a",
      serviceId: "rest",
    } });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      ok: false,
      error: {
        code: "KB_PROJECT_RUNTIME_START_FAILED",
        ...expectedText,
      },
    });
  });

  // case: S-221.2
  it("times out a stalled upstream and releases its lease once", async () => {
    let released = 0;
    await setup(() => ({
      resolveProjectService: async () => ({ baseUrl: `http://127.0.0.1:${(upstream!.address() as { port: number }).port}`, pathPrefix: "/rest", headers: {}, release: () => { released += 1; } }),
    }), { statusCode: 200, body: "", stall: true }, PROJECT_SERVICES, 20);

    const response = await app!.inject({ method: "GET", url: "/api/v1/projects/p/rest/slow" });

    expect(response.statusCode).toBe(504);
    expect(response.json()).toMatchObject({ ok: false, error: { code: "KB_RUNTIME_TIMEOUT" } });
    expect(released).toBe(1);
  });

  it("aborts a streaming upstream when the downstream client closes and releases once", async () => {
    let released = 0;
    let upstreamClosed = false;
    let resolveRelease!: () => void;
    const releasedLease = new Promise<void>((resolve) => { resolveRelease = resolve; });
    let resolveUpstreamClose!: () => void;
    const closedUpstream = new Promise<void>((resolve) => { resolveUpstreamClose = resolve; });
    upstream = createServer((req, res) => {
      res.on("close", () => { upstreamClosed = true; resolveUpstreamClose(); });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: open\\n\\n");
      });
      req.resume();
    });
    await new Promise<void>((resolve) => { upstream!.listen(0, "127.0.0.1", resolve); });
    const port = (upstream.address() as { port: number }).port;
    app = Fastify();
    await registerProjectRoutes(app, PROJECT_SERVICES, { resolveProjectService: async () => ({
      baseUrl: `http://127.0.0.1:${port}`, pathPrefix: "/rest", headers: {}, release: () => { released += 1; resolveRelease(); },
    }) });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") {throw new Error("Expected TCP listener");}
    await new Promise<void>((resolve, reject) => {
      const downstream = httpRequest({ host: "127.0.0.1", port: address.port, path: "/api/v1/projects/p/rest/events" }, (response) => {
        response.once("data", () => {
          downstream.destroy();
          resolve();
        });
      });
      downstream.once("error", (error) => {
        if (error.message === "socket hang up") {resolve();}
        else {reject(error);}
      });
      downstream.end();
    });
    await Promise.all([releasedLease, closedUpstream]);
    expect(released).toBe(1);
    expect(upstreamClosed).toBe(true);
  });

  // case: S-203.2
  it("wraps a non-envelope upstream 404 as a typed resource-not-found failure", async () => {
    await setup(() => ({
      resolveProjectService: async () => ({ baseUrl: `http://127.0.0.1:${(upstream!.address() as { port: number }).port}`, pathPrefix: "/rest", headers: {}, release: () => undefined }),
    }), { statusCode: 404, body: '{"error":"Not Found"}' });

    const res = await app!.inject({ method: "GET", url: "/api/v1/projects/p/rest/api/v1/plugins/agents/sessions" });

    expect(res.statusCode).toBe(404);
    const expectedText = catalogueText({ code: "KB_RUNTIME_RESOURCE_NOT_FOUND", details: {} });
    expect(res.json()).toMatchObject({
      ok: false,
      error: {
        code: "KB_RUNTIME_RESOURCE_NOT_FOUND",
        ...expectedText,
        details: { upstreamStatus: "404" },
        correlationId: expect.any(String),
      },
    });
  });

  // case: S-203.2
  it("wraps a non-envelope upstream 403 without inventing a permission detail", async () => {
    await setup((port) => ({
      resolveProjectService: async () => ({ baseUrl: `http://127.0.0.1:${port}`, pathPrefix: "/rest", headers: {}, release: () => undefined }),
    }), { statusCode: 403, body: '{"error":"Forbidden"}' });

    if (!app) {throw new Error("project routing app was not initialized");}
    const res = await app.inject({ method: "GET", url: "/api/v1/projects/p/rest/api/v1/private" });

    expect(res.statusCode).toBe(403);
    const expectedText = catalogueText({ code: "KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE", details: {} });
    expect(res.json()).toMatchObject({
      ok: false,
      error: {
        code: "KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE",
        ...expectedText,
        details: { requestStage: "GET /rest/api/v1/api/v1/private", httpStatus: "403" },
        correlationId: expect.any(String),
      },
    });
  });

  // case: S-022.5
  it("wraps an unstructured workflow 500 as a catalogued command failure", async () => {
    await setup(() => ({
      resolveProjectService: async () => ({
        baseUrl: `http://127.0.0.1:${(upstream!.address() as { port: number }).port}`,
        pathPrefix: "",
        headers: {},
        release: () => undefined,
      }),
    }), { statusCode: 500, body: "UPSTREAM_PRIVATE_FAILURE", contentType: "text/plain" }, [
      { serviceId: "workflow", rewritePrefix: "/api/v1", healthCheck: "/health" },
    ]);

    const response = await app!.inject({
      method: "POST",
      url: "/api/v1/projects/prj_a/workflow/workflows/graph-view-demo/runs?access_token=UPSTREAM_PRIVATE_QUERY",
      payload: {},
    });

    const body = response.json();
    expect(response.statusCode).toBe(500);
    expect(body).toMatchObject({
      ok: false,
      error: {
        code: "KB_RUNTIME_COMMAND_FAILED",
        details: {
          route: "POST /api/v1/workflows/graph-view-demo/runs",
          upstreamStatus: "500",
        },
        correlationId: expect.any(String),
      },
    });
    expect(body.error.message).toEqual(expect.any(String));
    expect(body.error.hint).toEqual(expect.any(String));
    expect(response.body).not.toContain("UPSTREAM_PRIVATE_FAILURE");
    expect(response.body).not.toContain("UPSTREAM_PRIVATE_QUERY");
    expect(response.body).not.toContain("KB_RUNTIME_DIAGNOSTIC_CONTRACT_VIOLATION");
  });

  // case: S-203.2
  it.each([
    {
      upstreamStatus: 400,
      expectedCode: "KB_RUNTIME_INPUT_INVALID",
      expectedDetails: undefined,
    },
    {
      upstreamStatus: 401,
      expectedCode: "KB_AUTH_REQUIRED",
      expectedDetails: { gatewayUrl: "http://localhost:80" },
    },
    {
      upstreamStatus: 403,
      expectedCode: "KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE",
      expectedDetails: { requestStage: "GET /rest/api/v1/resource", httpStatus: "403" },
    },
    {
      upstreamStatus: 404,
      expectedCode: "KB_RUNTIME_RESOURCE_NOT_FOUND",
      expectedDetails: { upstreamStatus: "404" },
    },
    {
      upstreamStatus: 502,
      expectedCode: "KB_RUNTIME_COMMAND_FAILED",
      expectedDetails: { upstreamStatus: "502", route: "GET /rest/api/v1/resource" },
    },
  ])("preserves upstream HTTP $upstreamStatus with a catalog-compliant envelope", async ({ upstreamStatus, expectedCode, expectedDetails }) => {
    await setup((port) => ({
      resolveProjectService: async () => ({
        baseUrl: `http://127.0.0.1:${port}`,
        pathPrefix: "/rest",
        headers: {},
        release: () => undefined,
      }),
    }), { statusCode: upstreamStatus, body: "plain upstream failure", contentType: "text/plain" });

    const response = await app!.inject({
      method: "GET",
      url: "/api/v1/projects/prj_a/rest/resource",
    });

    const body = response.json();
    expect(response.statusCode).toBe(upstreamStatus);
    expect(response.body).not.toContain("KB_RUNTIME_DIAGNOSTIC_CONTRACT_VIOLATION");
    expect(body).toMatchObject({
      ok: false,
      error: {
        code: expectedCode,
        correlationId: expect.any(String),
        ...(expectedDetails ? { details: expectedDetails } : {}),
      },
    });
    if (expectedDetails === undefined) {
      expect(body.error.details).toBeUndefined();
    }
  });

  // case: S-226.1
  it("returns KB_PROJECT_RUNTIME_START_FAILED without contract violations when project health returns HTTP >= 400", async () => {
    await setup((port) => ({
      resolveProjectService: async () => ({
        baseUrl: `http://127.0.0.1:${port}`,
        pathPrefix: "/rest",
        headers: {},
        release: () => undefined,
      }),
    }), { statusCode: 503, body: "Service Unavailable", contentType: "text/plain" });

    const response = await app!.inject({
      method: "GET",
      url: "/api/v1/projects/prj_a/rest/health",
    });

    expect(response.statusCode).toBe(502);
    expect(response.body).not.toContain("KB_RUNTIME_DIAGNOSTIC_CONTRACT_VIOLATION");
    expect(response.json()).toMatchObject({
      ok: false,
      error: {
        code: "KB_PROJECT_RUNTIME_START_FAILED",
        details: { projectId: "prj_a", serviceId: "rest" },
        cause: "The declared health endpoint returned HTTP 503.",
        correlationId: expect.any(String),
      },
    });
  });

  it("allows REST platform plugin subroutes and Studio widget/locale/doc assets while preserving plugin RBAC", async () => {
    const manifest = {
      schema: "kb.plugin/3" as const,
      id: "@scope/name",
      version: "1.0.0",
      display: { name: "Scope Name" },
      rest: {
        basePath: "/v1/plugins/short",
        routes: [{ method: "GET" as const, path: "/ping", handler: "./ping.js#default" }],
      },
      studio: {
        version: 2 as const,
        remoteName: "scopeNamePlugin",
        pages: [{ id: "scope.home", title: "Home", route: "/p/short/home", entry: "./Home" }],
      },
    } satisfies import("@kb-labs/plugin-contracts").ManifestV3;
    const seen: string[] = [];
    upstream = createServer((req, res) => {
      seen.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => {
      upstream!.listen(0, "127.0.0.1", resolve);
    });
    const port = (upstream.address() as { port: number }).port;

    const grantedPerms = new Set<string>([pluginAccessPermissionId("@scope/name")]);
    app = Fastify();
    app.addHook("onRequest", async (req) => {
      const userId = String(req.headers["x-test-user"] ?? "allowed");
      req.authContext = {
        type: "user",
        userId,
        namespaceId: "tenant-a",
        tier: "enterprise",
        source: "browser-session",
        permissions: userId === "allowed" ? [...grantedPerms] : [],
      };
    });
    await registerProjectRoutes(
      app,
      PROJECT_SERVICES,
      {
        resolveProjectService: async () => ({
          baseUrl: `http://127.0.0.1:${port}`,
          pathPrefix: "/rest",
          headers: {},
          release: () => undefined,
        }),
      },
      30_000,
      { authEnabled: true },
      undefined,
      {
        getManifests: () => [{ pluginId: "@scope/name", manifest }],
        pdp: {
          can: async ({ permission }: { permission: string }) => permission === PERMISSIONS.PROJECTS_READ,
          enumeratePermissions: async ({ userId }: { userId: string }) =>
            userId === "allowed"
              ? [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId("@scope/name")]
              : [PERMISSIONS.PROJECTS_READ],
          enumerateScopedPermissions: async (principal: { userId?: string }) => ({
            permissions:
              principal.userId === "allowed"
                ? [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId("@scope/name")]
                : [PERMISSIONS.PROJECTS_READ],
            policyRevision: 1,
          }),
          evaluate: async (input: { principal: { userId?: string }; permission: string }) => {
            const perms =
              input.principal.userId === "allowed"
                ? [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId("@scope/name")]
                : [PERMISSIONS.PROJECTS_READ];
            const allow = perms.includes(input.permission);
            return { allow, effect: allow ? "allow" : "deny", reason: allow ? "granted" : "missing", policyRevision: 1 };
          },
        } as unknown as import("@kb-labs/gateway-auth").UnifiedPolicyDecisionPoint,
      },
    );
    await app.ready();

    // Platform subroutes under /plugins/* are not treated as plugin IDs
    for (const req of [
      { method: "GET" as const, url: "/api/v1/projects/prj_a/rest/plugins/registry" },
      { method: "GET" as const, url: "/api/v1/projects/prj_a/rest/plugins/health" },
      { method: "POST" as const, url: "/api/v1/projects/prj_a/rest/plugins/refresh" },
    ]) {
      const res = await app.inject({ ...req, headers: { "x-test-user": "allowed" } });
      expect(res.statusCode, `${req.method} ${req.url}`).toBe(200);
    }

    // Platform-hosted plugin assets/locales/docs under /plugins/@scope/name/* succeed for callers with plugin access
    for (const suffix of [
      "widgets/mf-manifest.json",
      "widgets/remoteEntry.js",
      "widgets/static/js/chunk.js",
      "locales/en",
      "readme",
      "changelog",
    ]) {
      const okRes = await app.inject({
        method: "GET",
        url: `/api/v1/projects/prj_a/rest/plugins/@scope/name/${suffix}`,
        headers: { "x-test-user": "allowed" },
      });
      expect(okRes.statusCode, `allowed ${suffix}`).toBe(200);

      const deniedRes = await app.inject({
        method: "GET",
        url: `/api/v1/projects/prj_a/rest/plugins/@scope/name/${suffix}`,
        headers: { "x-test-user": "denied" },
      });
      expect(deniedRes.statusCode, `denied ${suffix}`).toBe(403);
    }
    expect(seen.length).toBe(9);
  });

  it("refreshes a stale plugin catalog once on surface_not_found while still rejecting unknown plugins", async () => {
    const qualityManifest = {
      schema: "kb.plugin/3" as const,
      id: "@kb-labs/quality",
      version: "1.0.0",
      display: { name: "Quality" },
      rest: {
        basePath: "/v1/plugins/quality",
        routes: [{ method: "GET" as const, path: "/health", handler: "./health.js#default" }],
      },
    } satisfies import("@kb-labs/plugin-contracts").ManifestV3;
    let manifests: Array<{ pluginId: string; manifest: typeof qualityManifest }> = [];
    let refreshCount = 0;
    const catalog = {
      snapshot: () => ({ manifests, diagnostics: [] }),
      refresh: async () => {
        refreshCount += 1;
        manifests = [{ pluginId: "@kb-labs/quality", manifest: qualityManifest }];
      },
    };

    upstream = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"score":100,"grade":"A"}');
    });
    await new Promise<void>((resolve) => {
      upstream!.listen(0, "127.0.0.1", resolve);
    });
    const port = (upstream.address() as { port: number }).port;

    app = Fastify();
    app.addHook("onRequest", async (req) => {
      req.authContext = {
        type: "user",
        userId: "admin",
        namespaceId: "tenant-a",
        tier: "enterprise",
        source: "browser-session",
        permissions: ["*"],
      };
    });
    await registerProjectRoutes(
      app,
      PROJECT_SERVICES,
      {
        resolveProjectService: async () => ({
          baseUrl: `http://127.0.0.1:${port}`,
          pathPrefix: "/rest",
          headers: {},
          release: () => undefined,
        }),
      },
      30_000,
      { authEnabled: true },
      undefined,
      {
        catalog: catalog as unknown as import("@kb-labs/plugin-contracts").IEntityRegistry,
        pdp: {
          can: async () => true,
          enumeratePermissions: async () => ["*"],
          enumerateScopedPermissions: async () => ({
            permissions: ["*"],
            policyRevision: 1,
          }),
          evaluate: async () => ({
            allow: true,
            effect: "allow",
            reason: "wildcard",
            policyRevision: 1,
          }),
        } as unknown as import("@kb-labs/gateway-auth").UnifiedPolicyDecisionPoint,
      },
    );
    await app.ready();

    const okRes = await app.inject({
      method: "GET",
      url: "/api/v1/projects/prj_a/rest/plugins/quality/health",
    });
    expect(okRes.statusCode).toBe(200);
    expect(refreshCount).toBe(1);

    const missingRes = await app.inject({
      method: "GET",
      url: "/api/v1/projects/prj_a/rest/plugins/nonexistent/health",
    });
    expect(missingRes.statusCode).toBe(403);
    expect(refreshCount).toBe(1);
  });

  it("discovers project-scoped plugins from the project REST registry on surface_not_found while preserving RBAC", async () => {
    const qualityManifest = {
      schema: "kb.plugin/3" as const,
      id: "@kb-labs/quality",
      version: "1.0.0",
      display: { name: "Quality" },
      rest: {
        basePath: "/v1/plugins/quality",
        routes: [{ method: "GET" as const, path: "/health", handler: "./health.js#default" }],
      },
    } satisfies import("@kb-labs/plugin-contracts").ManifestV3;

    let registryFetches = 0;
    let leaseReleases = 0;
    upstream = createServer((req, res) => {
      if (req.url === "/rest/api/v1/plugins/registry") {
        registryFetches += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          data: { manifests: [{ pluginId: "@kb-labs/quality", manifest: qualityManifest }] },
        }));
        return;
      }
      if (req.url === "/rest/api/v1/plugins/quality/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"score":98,"grade":"A"}');
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end('{"ok":false}');
    });
    await new Promise<void>((resolve) => {
      upstream!.listen(0, "127.0.0.1", resolve);
    });
    const port = (upstream.address() as { port: number }).port;

    app = Fastify();
    app.addHook("onRequest", async (req) => {
      const userId = String(req.headers["x-test-user"] ?? "allowed");
      req.authContext = {
        type: "user",
        userId,
        namespaceId: "tenant-a",
        tier: "enterprise",
        source: "browser-session",
        permissions: userId === "allowed"
          ? [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId("@kb-labs/quality")]
          : [PERMISSIONS.PROJECTS_READ],
      };
    });
    await registerProjectRoutes(
      app,
      PROJECT_SERVICES,
      {
        resolveProjectService: async () => ({
          baseUrl: `http://127.0.0.1:${port}`,
          pathPrefix: "/rest",
          headers: {},
          release: () => {
            leaseReleases += 1;
          },
        }),
      },
      30_000,
      { authEnabled: true },
      undefined,
      {
        catalog: {
          snapshot: () => ({ manifests: [], diagnostics: [] }),
          refresh: async () => undefined,
        } as unknown as import("@kb-labs/plugin-contracts").IEntityRegistry,
        pdp: {
          can: async ({ permission }: { permission: string }) => permission === PERMISSIONS.PROJECTS_READ,
          enumeratePermissions: async ({ userId }: { userId: string }) =>
            userId === "allowed"
              ? [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId("@kb-labs/quality")]
              : [PERMISSIONS.PROJECTS_READ],
          enumerateScopedPermissions: async (principal: { userId?: string }) => ({
            permissions:
              principal.userId === "allowed"
                ? [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId("@kb-labs/quality")]
                : [PERMISSIONS.PROJECTS_READ],
            policyRevision: 1,
          }),
          evaluate: async () => ({
            allow: true,
            effect: "allow",
            reason: "test",
            policyRevision: 1,
          }),
        } as unknown as import("@kb-labs/gateway-auth").UnifiedPolicyDecisionPoint,
      },
    );
    await app.ready();

    const allowedRes = await app.inject({
      method: "GET",
      url: "/api/v1/projects/prj_a/rest/plugins/quality/health",
      headers: { "x-test-user": "allowed" },
    });
    expect(allowedRes.statusCode).toBe(200);
    expect(registryFetches).toBe(1);

    const deniedRes = await app.inject({
      method: "GET",
      url: "/api/v1/projects/prj_a/rest/plugins/quality/health",
      headers: { "x-test-user": "denied" },
    });
    expect(deniedRes.statusCode).toBe(403);
    expect(registryFetches).toBe(1);

    const missingRes = await app.inject({
      method: "GET",
      url: "/api/v1/projects/prj_a/rest/plugins/nonexistent/health",
      headers: { "x-test-user": "allowed" },
    });
    expect(missingRes.statusCode).toBe(403);
    expect(registryFetches).toBe(1);
    expect(leaseReleases).toBe(2);
  });

  it("strips upstream CORS headers from proxied project responses", async () => {
    const server = createServer((req, res) => {
      const status = req.url?.includes("missing") ? 404 : 200;
      res.writeHead(status, {
        "content-type": status === 404 ? "text/plain" : "application/javascript",
        "access-control-allow-origin": "http://localhost:3000",
        "access-control-allow-credentials": "true",
        "access-control-allow-headers": "authorization",
        "access-control-allow-methods": "GET, POST",
        "access-control-expose-headers": "x-custom",
        "cache-control": "private, no-store",
      });
      res.end(status === 404 ? "not found" : "export default {};");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }
    const localApp = Fastify();
    localApp.addHook("onRequest", async (request) => {
      request.authContext = {
        type: "machine",
        userId: "local-admin",
        namespaceId: "local",
        tier: "enterprise",
        permissions: ["*"],
      };
    });
    await registerProjectRoutes(
      localApp,
      PROJECT_SERVICES,
      {
        resolveProjectService: async () => ({
          baseUrl: `http://127.0.0.1:${address.port}`,
          pathPrefix: "/rest",
          headers: {},
          release: () => undefined,
        }),
      },
      30_000,
      { authEnabled: false },
    );
    await localApp.ready();

    try {
      for (const path of ["remoteEntry.js", "missing.js"]) {
        const res = await localApp.inject({
          method: "GET",
          url: `/api/v1/projects/prj_a/rest/plugins/test/widgets/${path}`,
          headers: { origin: "http://localhost:3000" },
        });
        expect(res.statusCode).toBe(path === "missing.js" ? 404 : 200);
        expect(res.headers["access-control-allow-origin"]).toBeUndefined();
        expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
        expect(res.headers["access-control-allow-headers"]).toBeUndefined();
        expect(res.headers["access-control-allow-methods"]).toBeUndefined();
        expect(res.headers["access-control-expose-headers"]).toBeUndefined();
        expect(res.headers["cache-control"]).toBe("private, no-store");
      }
    } finally {
      await localApp.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it("strips Origin on static proxy only when suppressTrustedOrigin is true", () => {
    const headers = {
      Origin: "http://localhost:4100",
      "content-type": "application/json",
    };

    const preserved = rewriteStaticProxyRequestHeaders(
      "/api/v1/marketplace/packages/disable",
      {},
      "/api/v1/marketplace",
      "/api/v1/marketplace",
      "http://127.0.0.1:4150",
      headers,
    );
    expect(preserved.Origin).toBe("http://localhost:4100");

    const preservedCrossOrigin = rewriteStaticProxyRequestHeaders(
      "/api/v1/marketplace/packages/disable",
      {},
      "/api/v1/marketplace",
      "/api/v1/marketplace",
      "http://127.0.0.1:4150",
      { Origin: "https://evil.example", "content-type": "application/json" },
      { suppressTrustedOrigin: false },
    );
    expect(preservedCrossOrigin.Origin).toBe("https://evil.example");

    const stripped = rewriteStaticProxyRequestHeaders(
      "/api/v1/marketplace/packages/disable",
      {},
      "/api/v1/marketplace",
      "/api/v1/marketplace",
      "http://127.0.0.1:4150",
      headers,
      { suppressTrustedOrigin: true },
    );
    expect(stripped.Origin).toBeUndefined();
    expect(stripped["content-type"]).toBe("application/json");
  });

  // case: S-479.8
  it("enforces logs:read or audit:read at the Gateway edge before resolving project REST log routes", async () => {
    const resolvedProjects: string[] = [];
    upstream = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, data: { logs: [] } }));
    });
    await new Promise<void>((resolve) => {
      upstream!.listen(0, "127.0.0.1", resolve);
    });
    const port = (upstream.address() as { port: number }).port;

    app = Fastify();
    app.addHook("onRequest", async (request) => {
      const userId = String(request.headers["x-test-user"] ?? "anon");
      request.authContext = {
        type: "user",
        userId,
        namespaceId: "tenant-a",
        tier: "enterprise",
        permissions: [],
        source: "browser-session",
      };
    });
    const permsByUser: Record<string, string[]> = {
      "users-only": [PERMISSIONS.USERS_READ, PERMISSIONS.PROJECTS_READ],
      "logs-reader": [PERMISSIONS.LOGS_READ],
      "audit-reader": [PERMISSIONS.AUDIT_READ],
    };
    await registerProjectRoutes(
      app,
      PROJECT_SERVICES,
      {
        resolveProjectService: async (projectId) => {
          resolvedProjects.push(projectId);
          return {
            baseUrl: `http://127.0.0.1:${port}`,
            headers: {},
            release: () => {},
          };
        },
      },
      30_000,
      { authEnabled: true },
      undefined,
      {
        pdp: {
          can: async () => false,
          enumeratePermissions: async ({ userId }: { userId: string }) => permsByUser[userId] ?? [],
          enumerateScopedPermissions: async (principal: { userId?: string }) => ({
            permissions: permsByUser[principal.userId ?? ""] ?? [],
            policyRevision: 1,
          }),
          evaluate: async () => ({ allow: false, effect: "deny", reason: "missing", policyRevision: 1 }),
        } as unknown as import("@kb-labs/gateway-auth").UnifiedPolicyDecisionPoint,
      },
    );
    await app.ready();

    for (const path of [
      "/api/v1/projects/project-beta/rest/logs",
      "/api/v1/projects/project-beta/rest/logs/stats",
      "/api/v1/projects/project-beta/rest/logs/stream",
      "/api/v1/projects/project-beta/rest/logs/missing-id",
    ]) {
      const denied = await app.inject({
        method: "GET",
        url: path,
        headers: { "x-test-user": "users-only" },
      });
      expect(denied.statusCode, path).toBe(403);
      expect(denied.json()).toMatchObject({ ok: false, error: { code: "KB_AUTH_FORBIDDEN" } });
    }
    expect(resolvedProjects).toEqual([]);

    const logsOk = await app.inject({
      method: "GET",
      url: "/api/v1/projects/prj_a/rest/logs",
      headers: { "x-test-user": "logs-reader" },
    });
    expect(logsOk.statusCode).toBe(200);

    const auditOk = await app.inject({
      method: "GET",
      url: "/api/v1/projects/prj_a/rest/logs",
      headers: { "x-test-user": "audit-reader" },
    });
    expect(auditOk.statusCode).toBe(200);
    expect(resolvedProjects).toEqual(["prj_a", "prj_a"]);
  });
});
