import { createServer, type Server } from "node:http";
import Fastify, { type FastifyInstance } from "fastify";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ICache, ILogger } from "@kb-labs/core-platform";
import { InMemoryCache } from "@kb-labs/core-platform/inmemory";
import { NoOpLogger } from "@kb-labs/core-platform/noop";
import type { JwtConfig } from "@kb-labs/gateway-auth";
import { attachGatewayWs } from "../ws/gateway-ws.js";
import { createAuthMiddleware } from "../auth/middleware.js";
import { registerProjectRoutes, registerProjectWsRejectionCleanup } from "../project-routing.js";

const PROJECT_SERVICES = [{ serviceId: "rest", rewritePrefix: "/api/v1", healthCheck: "/health" }];
const jwtConfig: JwtConfig = { secret: "test-jwt-secret" };

describe("project WebSocket Gateway relay", () => {
  let app: FastifyInstance | undefined;
  let backend: Server | undefined;
  let backendSockets: WebSocketServer | undefined;
  let projectDispatcher: Server | undefined;

  afterEach(async () => {
    for (const client of backendSockets?.clients ?? []) { client.terminate(); }
    backendSockets?.close();
    await app?.close();
    if (backend) {
      backend.closeAllConnections();
      await new Promise<void>((resolve) => { backend!.close(() => resolve()); });
    }
    app = undefined;
    backend = undefined;
    backendSockets = undefined;
    projectDispatcher = undefined;
  });

  async function setup(options: { secured?: boolean; leaseSignal?: AbortSignal } = {}) {
    const seen: Array<{ url: string | undefined; headers: Record<string, string | string[] | undefined> }> = [];
    backend = createServer();
    backendSockets = new WebSocketServer({ server: backend });
    backendSockets.on("connection", (socket, request) => {
      seen.push({ url: request.url, headers: request.headers });
      const projectId = String(request.headers["x-kb-project-id"] ?? "unknown");
      socket.send(JSON.stringify({ type: "connection:ready", projectId }));
      socket.send(JSON.stringify({ type: "conversation:snapshot", projectId, sessionId: request.url?.split("/").at(-1)?.split("?")[0] }));
      socket.on("message", (data) => {
        socket.send(JSON.stringify({ type: "turn:delta", projectId, data: data.toString() }));
      });
    });
    await new Promise<void>((resolve) => { backend!.listen(0, "127.0.0.1", resolve); });
    const backendPort = (backend.address() as { port: number }).port;
    const cache: ICache = new InMemoryCache();
    const logger = new NoOpLogger() as ILogger;
    app = Fastify({ logger: false });
    registerProjectWsRejectionCleanup(app);
    app.addHook("onRequest", createAuthMiddleware(cache, jwtConfig, {
      authEnabled: options.secured === true,
      internalSecret: "test-gateway-internal-secret",
    }));
    projectDispatcher = createServer();
    const released = new Map<string, number>();
    const resolveProjectService = vi.fn(async (projectId: string, serviceId: string) => {
      if (serviceId !== "rest") {return undefined;}
      return {
        baseUrl: `http://127.0.0.1:${backendPort}`,
        pathPrefix: "/rest",
        headers: { "x-kb-runtime-token": `runtime-${projectId}`, "x-kb-project-id": projectId },
        ...(options.leaseSignal ? { signal: options.leaseSignal } : {}),
        release: () => released.set(projectId, (released.get(projectId) ?? 0) + 1),
      };
    });
    await registerProjectRoutes(app, PROJECT_SERVICES, { resolveProjectService }, 30_000,
      { authEnabled: false }, projectDispatcher);
    await app.ready();
    attachGatewayWs(app.server, cache, jwtConfig, logger, undefined, [], projectDispatcher);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") {throw new Error("Expected a TCP Gateway listener");}
    return { url: `ws://127.0.0.1:${address.port}`, seen, released, resolveProjectService };
  }

  function createFrameReader(socket: WebSocket): () => Promise<string> {
    const queued: string[] = [];
    const waiters: Array<(frame: string) => void> = [];
    socket.on("message", (data) => {
      const frame = data.toString();
      const waiter = waiters.shift();
      if (waiter) {waiter(frame);} else {queued.push(frame);}
    });
    return () => queued.length > 0
      ? Promise.resolve(queued.shift()!)
      : new Promise((resolve) => { waiters.push(resolve); });
  }

  // case: S-337.1
  it("routes live Agents frames through the selected project's REST runtime and holds the lease", async () => {
    const { url, seen, released, resolveProjectService } = await setup();
    const client = new WebSocket(`${url}/api/v1/projects/prj_a/rest/ws/plugins/agents/session/session-a?afterSeq=7`, {
      origin: `http://127.0.0.1:${new URL(url).port}`,
    });
    client.on("error", () => undefined);
    const nextFrame = createFrameReader(client);
    await new Promise<void>((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });
    const ready = JSON.parse(await nextFrame()) as { type: string; projectId: string };
    const snapshot = JSON.parse(await nextFrame()) as { type: string; projectId: string; sessionId: string };
    expect(ready).toEqual({ type: "connection:ready", projectId: "prj_a" });
    expect(snapshot).toMatchObject({ type: "conversation:snapshot", projectId: "prj_a", sessionId: "session-a" });
    expect(seen[0]?.url).toBe("/rest/api/v1/ws/plugins/agents/session/session-a?afterSeq=7");
    expect(seen[0]?.headers["x-kb-auth-user-id"]).toBe("local-admin");
    expect(seen[0]?.headers.cookie).toBeUndefined();
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(seen[0]?.headers.origin).toBeUndefined();
    expect(seen[0]?.headers["x-kb-runtime-token"]).toBe("runtime-prj_a");
    expect(released.get("prj_a") ?? 0).toBe(0);

    client.send("hello from A");
    expect(JSON.parse(await nextFrame())).toEqual({ type: "turn:delta", projectId: "prj_a", data: "hello from A" });
    client.close(1000);
    await new Promise<void>((resolve) => { client.once("close", () => resolve()); });
    await vi.waitFor(() => expect(released.get("prj_a")).toBe(1));
    expect(resolveProjectService).toHaveBeenCalledWith("prj_a", "rest");
  });

  // case: S-337.4
  it("rejects an unauthenticated project WebSocket handshake before runtime resolution", async () => {
    const { url, resolveProjectService } = await setup({ secured: true });
    const client = new WebSocket(`${url}/api/v1/projects/prj_a/rest/ws/plugins/agents/session/session-a`);
    client.on("error", () => undefined);
    const statusCode = await new Promise<number>((resolve, reject) => {
      client.once("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
      client.once("open", () => reject(new Error("Unauthenticated WebSocket unexpectedly upgraded")));
      setTimeout(() => reject(new Error("No Gateway response to unauthenticated WebSocket")), 3000);
    });
    expect(statusCode).toBe(401);
    expect(resolveProjectService).not.toHaveBeenCalled();
  });

  it("rejects a hostile Origin before resolving the project runtime", async () => {
    const { url, resolveProjectService } = await setup();
    const client = new WebSocket(`${url}/api/v1/projects/prj_a/rest/ws/plugins/agents/session/session-a`, {
      origin: "https://attacker.example",
    });
    client.on("error", () => undefined);
    const statusCode = await new Promise<number>((resolve, reject) => {
      client.once("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
      client.once("open", () => reject(new Error("Hostile Origin unexpectedly upgraded")));
      setTimeout(() => reject(new Error("No Gateway response to hostile Origin")), 3000);
    });
    expect(statusCode).toBe(403);
    expect(resolveProjectService).not.toHaveBeenCalled();
  });

  // case: S-426.6
  it("closes an active project WebSocket with 1012 Service Restart and releases the lease when revoked", async () => {
    const controller = new AbortController();
    const { url, released } = await setup({ leaseSignal: controller.signal });
    const client = new WebSocket(`${url}/api/v1/projects/prj_a/rest/ws/plugins/agents/session/session-a`, {
      origin: `http://127.0.0.1:${new URL(url).port}`,
    });
    client.on("error", () => undefined);
    const nextFrame = createFrameReader(client);
    await new Promise<void>((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });
    await nextFrame();
    expect(released.get("prj_a") ?? 0).toBe(0);

    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      client.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    controller.abort(new Error("Service Restart"));

    await expect(closed).resolves.toEqual({ code: 1012, reason: "Service Restart" });
    await vi.waitFor(() => expect(released.get("prj_a")).toBe(1));
  });

  // case: S-426.6
  it("closes immediately with 1012 Service Restart when the lease signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Service Restart"));
    const { url, seen, released } = await setup({ leaseSignal: controller.signal });
    const client = new WebSocket(`${url}/api/v1/projects/prj_a/rest/ws/plugins/agents/session/session-a`, {
      origin: `http://127.0.0.1:${new URL(url).port}`,
    });
    client.on("error", () => undefined);
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      client.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });

    await expect(closed).resolves.toEqual({ code: 1012, reason: "Service Restart" });
    expect(seen).toHaveLength(0);
    await vi.waitFor(() => expect(released.get("prj_a")).toBe(1));
  });
});
