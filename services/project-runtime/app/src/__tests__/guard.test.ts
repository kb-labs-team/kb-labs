import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createContextLogger } from "@kb-labs/core-platform";
import { NoOpLogger } from "@kb-labs/core-platform/noop";
import { createProjectCommandExecutionProof, matchesProjectCommandExecutionProof, PROJECT_COMMAND_EXECUTION_PROOF_HEADER, reserveLoopbackPorts, type ActiveWorkItem } from "@kb-labs/shared-daemon";
import { createRuntimeGuard, tokenMatches, type RuntimeGuard } from "../guard.js";
import {
  RUNTIME_ACTIVE_WORK_PATH,
  RUNTIME_HEALTH_PATH,
  RUNTIME_PROJECT_HEADER,
  RUNTIME_TOKEN_HEADER,
  type RuntimeHealth,
} from "../protocol.js";

const TOKEN = "0123456789abcdef0123456789abcdef";
const HOST = "127.0.0.1";

interface Seen {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: string;
}

describe("runtime guard", () => {
  const servers: Server[] = [];
  const upgradedModuleSockets = new Set<Duplex>();
  let guard: RuntimeGuard | undefined;

  afterEach(async () => {
    await guard?.close();
    guard = undefined;
    for (const socket of upgradedModuleSockets) { socket.destroy(); }
    upgradedModuleSockets.clear();
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
  });

  async function moduleServer(port: number, seen: Seen[]): Promise<void> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(201, { "content-type": "text/plain", "x-from-module": "yes" });
        res.end("module says hi");
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(port, HOST, resolve);
    });
  }

  async function start(withModule: boolean, listActiveWork: () => Promise<readonly ActiveWorkItem[]> = async () => []): Promise<{ base: string; seen: Seen[] }> {
    const [guardPort, restPort, downPort] = await reserveLoopbackPorts(3);
    const seen: Seen[] = [];
    if (withModule) {
      await moduleServer(restPort!, seen);
    }
    guard = createRuntimeGuard({
      token: TOKEN,
      projectId: "prj_0123456789abcdef",
      projectRoot: "/some/project",
      modules: {
        rest: { host: HOST, port: restPort! },
        // Nothing listens here.
        workflow: { host: HOST, port: downPort! },
      },
      listActiveWork,
      logger: createContextLogger(new NoOpLogger(), {
        applicationId: "guard-test",
        serviceId: "guard-test",
        instanceId: "test",
        layer: "service",
      }),
    });
    await guard.listen({ host: HOST, port: guardPort! });
    return { base: `http://${HOST}:${guardPort}`, seen };
  }

  const authed = { [RUNTIME_TOKEN_HEADER]: TOKEN };

  it("refuses every request without the exact secret", async () => {
    const { base, seen } = await start(true);

    for (const headers of [{}, { [RUNTIME_TOKEN_HEADER]: "wrong" }, { [RUNTIME_TOKEN_HEADER]: `${TOKEN}x` }]) {
      expect((await fetch(`${base}/rest/x`, { headers })).status).toBe(403);
      expect((await fetch(`${base}${RUNTIME_HEALTH_PATH}`, { headers })).status).toBe(403);
      expect((await fetch(`${base}${RUNTIME_ACTIVE_WORK_PATH}`, { headers })).status).toBe(403);
    }
    expect(seen).toEqual([]);
  });

  it("forwards /<module>/<path> with the module prefix stripped, and never forwards the secret", async () => {
    const { base, seen } = await start(true);

    const response = await fetch(`${base}/rest/api/v1/items?limit=2`, {
      method: "POST",
      headers: {
        ...authed,
        [RUNTIME_PROJECT_HEADER]: "prj_forged",
        [PROJECT_COMMAND_EXECUTION_PROOF_HEADER]: "client-forged",
        "content-type": "application/json",
        "x-custom": "kept",
      },
      body: '{"a":1}',
    });

    expect(response.status).toBe(201);
    expect(response.headers.get("x-from-module")).toBe("yes");
    expect(await response.text()).toBe("module says hi");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: "/api/v1/items?limit=2",
      body: '{"a":1}',
    });
    expect(seen[0]?.headers[RUNTIME_TOKEN_HEADER]).toBeUndefined();
    expect(seen[0]?.headers[RUNTIME_PROJECT_HEADER]).toBe("prj_0123456789abcdef");
    const proof = seen[0]?.headers[PROJECT_COMMAND_EXECUTION_PROOF_HEADER];
    expect(typeof proof).toBe("string");
    expect(typeof proof === "string" && proof.split(".")).toHaveLength(3);
    expect(typeof proof === "string" && proof.split(".")[0]).toMatch(/^\d{13}$/);
    expect(typeof proof === "string" && proof.split(".")[2]).toMatch(/^[a-f0-9]{64}$/);
    expect(matchesProjectCommandExecutionProof(TOKEN, proof, { projectId: "prj_0123456789abcdef", method: "POST", path: "/api/v1/items?limit=2" })).toBe(true);
    expect(matchesProjectCommandExecutionProof(TOKEN, proof, { projectId: "prj_0123456789abcdef", method: "POST", path: "/api/v1/other" })).toBe(false);
    expect(createProjectCommandExecutionProof(TOKEN, { projectId: "prj_0123456789abcdef", method: "POST", path: "/api/v1/items?limit=2" })).not.toBe(proof);
    expect(seen[0]?.headers["x-custom"]).toBe("kept");
  });

  it("maps the bare module path to the module root", async () => {
    const { base, seen } = await start(true);

    await fetch(`${base}/rest`, { headers: authed });

    expect(seen[0]?.url).toBe("/");
  }, 30_000);

  it("answers unknown modules with 404 and a down module with 502", async () => {
    const { base } = await start(true);

    expect((await fetch(`${base}/nope/x`, { headers: authed })).status).toBe(404);
    expect((await fetch(`${base}/workflow/x`, { headers: authed })).status).toBe(502);
  });

  it("serves registered active work through the authenticated runtime endpoint", async () => {
    const { base } = await start(true, async () => [{ kind: "workflow", id: "run-17", owningService: "workflow" }]);
    const response = await fetch(`${base}${RUNTIME_ACTIVE_WORK_PATH}`, { headers: authed });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ kind: "workflow", id: "run-17", owningService: "workflow" }]);
  });

  it("reports identity and per-module reachability on the health path", async () => {
    const { base } = await start(true);

    const response = await fetch(`${base}${RUNTIME_HEALTH_PATH}`, { headers: authed });

    // workflow is down in this fixture, so the runtime is degraded (503).
    expect(response.status).toBe(503);
    const body = (await response.json()) as RuntimeHealth;
    expect(body).toMatchObject({
      status: "degraded",
      projectId: "prj_0123456789abcdef",
      projectRoot: "/some/project",
      pid: process.pid,
      modules: { rest: "up", workflow: "down" },
    });
  });

  it("proxies an authenticated project plugin WebSocket upgrade to the REST module", async () => {
    const [guardPort, restPort, downPort] = await reserveLoopbackPorts(3);
    const seen: Seen[] = [];
    const module = createServer();
    module.on("upgrade", (req, socket) => {
      upgradedModuleSockets.add(socket);
      socket.once("close", () => upgradedModuleSockets.delete(socket));
      socket.resume();
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: "" });
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.write(Buffer.from([0x81, 5, ...Buffer.from("ready")]));
    });
    servers.push(module);
    await new Promise<void>((resolve) => { module.listen(restPort, HOST, resolve); });
    guard = createRuntimeGuard({
      token: TOKEN,
      projectId: "prj_0123456789abcdef",
      projectRoot: "/some/project",
      modules: { rest: { host: HOST, port: restPort! }, workflow: { host: HOST, port: downPort! } },
      listActiveWork: async () => [],
      logger: createContextLogger(new NoOpLogger(), {
        applicationId: "guard-test", serviceId: "guard-test", instanceId: "test", layer: "service",
      }),
    });
    await guard.listen({ host: HOST, port: guardPort! });
    const base = `http://${HOST}:${guardPort}`;
    const url = new URL(base);

    const response = await new Promise<string>((resolve, reject) => {
      const socket = connect({ host: url.hostname, port: Number(url.port) });
      let data = "";
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Timed out waiting for proxied WS response: ${data.split("\\r\\n", 1)[0]}`));
      }, 3000);
      socket.on("connect", () => {
        socket.write(
          `GET /rest/api/v1/ws/plugins/agents/session/session-a?afterSeq=7&access_token=must-not-forward HTTP/1.1\r\n` +
            `Host: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${RUNTIME_TOKEN_HEADER}: ${TOKEN}\r\n` +
            `${RUNTIME_PROJECT_HEADER}: prj_0123456789abcdef\r\nX-Internal-Secret: forged-secret\r\n` +
            `X-Kb-Auth-Type: user\r\nX-Kb-Auth-User-Id: user-a\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      socket.on("data", (chunk) => {
        data += chunk.toString("utf8");
        if (data.includes("\r\n\r\n") && data.includes("ready")) {
          clearTimeout(timer);
          socket.destroy();
          resolve(data);
        }
      });
      socket.on("error", (error) => { clearTimeout(timer); reject(error); });
    });

    expect(response.split("\r\n", 1)[0]).toBe("HTTP/1.1 101 Switching Protocols");
    expect(response).toContain("ready");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("/api/v1/ws/plugins/agents/session/session-a?afterSeq=7");
    expect(seen[0]?.headers[RUNTIME_TOKEN_HEADER]).toBeUndefined();
    expect(seen[0]?.headers[RUNTIME_PROJECT_HEADER]).toBe("prj_0123456789abcdef");
    expect(seen[0]?.headers["x-internal-secret"]).toBeUndefined();
    expect(seen[0]?.headers["x-kb-auth-user-id"]).toBe("user-a");
  });

  it("rejects invalid project tokens and non-plugin upgrade paths before the REST module", async () => {
    const { base, seen } = await start(true);
    const url = new URL(base);
    const status = (path: string, token: string, projectId: string): Promise<string> => new Promise((resolve, reject) => {
      const socket = connect({ host: url.hostname, port: Number(url.port) });
      const timer = setTimeout(() => { socket.destroy(); reject(new Error("Timed out waiting for guard rejection")); }, 2000);
      let response = "";
      socket.on("connect", () => socket.write(
        `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          `${RUNTIME_TOKEN_HEADER}: ${token}\r\n${RUNTIME_PROJECT_HEADER}: ${projectId}\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      ));
      socket.on("data", (chunk) => {
        response += chunk.toString("utf8");
        if (response.includes("\r\n")) { clearTimeout(timer); socket.destroy(); resolve(response.split("\r\n", 1)[0] ?? ""); }
      });
      socket.on("error", (error) => { clearTimeout(timer); reject(error); });
    });

    expect(await status("/rest/api/v1/ws/plugins/agents/session/s", "wrong-token", "prj_0123456789abcdef"))
      .toBe("HTTP/1.1 403 Forbidden");
    expect(await status("/rest/api/v1/ws/plugins/agents/session/s", TOKEN, "other-project"))
      .toBe("HTTP/1.1 403 Forbidden");
    expect(await status("/rest/api/v1/events", TOKEN, "prj_0123456789abcdef"))
      .toBe("HTTP/1.1 404 Not Found");
    expect(seen).toEqual([]);
  });
});

describe("tokenMatches", () => {
  it("is true only for the identical string", () => {
    expect(tokenMatches("secret", "secret")).toBe(true);
    expect(tokenMatches("secret", "secreT")).toBe(false);
    expect(tokenMatches("secret", "")).toBe(false);
    expect(tokenMatches("secret", undefined)).toBe(false);
    expect(tokenMatches("secret", ["secret"])).toBe(false);
  });
});
