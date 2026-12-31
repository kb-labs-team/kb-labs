/**
 * Focused integration test proving `createProjectRuntimeConfig()` registers a
 * fail-closed `setMcpClientFactory` seam for unattended automation calls
 * (Astra v2 P0-4, ADR-0071 / S-442.3).
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  NodeRoutedMcpGuard,
  resetPlatformRuntime,
  type NodeLeaseState,
} from "@kb-labs/core-runtime";
import {
  canonicalizeProjectPath,
  createProjectRegistry,
  deriveProjectId,
  resolveProjectStateDir,
} from "@kb-labs/core-project-registry";
import { getMcpClientFactory, setMcpClientFactory } from "@kb-labs/plugin-runtime";
import { runHost } from "@kb-labs/shared-daemon";
import { createProjectRuntimeConfig, type ProjectRuntimeModule } from "../runtime.js";

const TOKEN = ["test", "runtime", "fixture", "tok"].join("-");
let launcherModuleUrl: string;
let launcherFixtureRoot: string;

beforeAll(async () => {
  launcherFixtureRoot = await mkdtemp(join(tmpdir(), "kb-runtime-mcp-launcher-"));
  const launcherPath = join(launcherFixtureRoot, "bin.js");
  await mkdir(join(launcherFixtureRoot, ".kb"), { recursive: true });
  await writeFile(launcherPath, "");
  await writeFile(
    join(launcherFixtureRoot, ".kb", "kb.config.json"),
    JSON.stringify({ platform: { deployment: { topology: "local" }, adapters: {} } }),
  );
  await writeFile(
    join(launcherFixtureRoot, ".kb-platform-launch.json"),
    JSON.stringify({ launchers: [relative(launcherFixtureRoot, launcherPath)] }),
  );
  launcherModuleUrl = pathToFileURL(launcherPath).href;
});

afterAll(async () => {
  await rm(launcherFixtureRoot, { recursive: true, force: true });
});

afterEach(() => {
  setMcpClientFactory(undefined);
  resetPlatformRuntime();
});

function noopModule(id: string): ProjectRuntimeModule {
  return {
    manifest: {
      schema: "kb.service/1",
      id,
      name: id,
      version: "1.0.0",
      runtime: { entry: "dist/bin.js", healthCheck: "/health" },
      projectApi: { serviceId: id, rewritePrefix: "/api/v1" },
    },
    setup: async (ctx) => {
      const server: Server = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(ctx.port, ctx.host, resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP address");
      }
      await ctx.publishListenAddress({ host: ctx.host, port: address.port });
      return () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        });
    },
  };
}

async function startStubMcpServer() {
  let calls = 0;
  let requests = 0;
  const server = createServer((req, res) => {
    requests += 1;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: number;
        method?: string;
      };
      if (parsed.method === "tools/call") {
        calls += 1;
      }
      if (parsed.id === undefined) {
        res.writeHead(204);
        res.end();
        return;
      }
      const result =
        parsed.method === "initialize"
          ? {
              protocolVersion: "2025-03-26",
              capabilities: {},
              serverInfo: { name: "stub", version: "1.0.0" },
            }
          : parsed.method === "tools/list"
            ? {
                tools: [
                  { name: "get_issue", description: "Read issue", inputSchema: {} },
                  { name: "delete_issue", description: "Delete issue", inputSchema: {} },
                ],
              }
            : { content: [{ type: "text", text: "ok" }] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    getCalls: () => calls,
    getRequests: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function withStartedRuntime<T>(
  options: {
    stubUrl: string;
    builtin?: boolean;
    mcpNodeRoutedGuard?: NodeRoutedMcpGuard;
    resolveMcpServerBinding?: (serverId: string) => {
      readonly projectId?: string;
      readonly assignedNodeId?: string;
    } | undefined;
  },
  fn: (projectId: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "kb-runtime-mcp-guard-"));
  await mkdir(join(dir, ".kb"), { recursive: true });
  await writeFile(
    join(dir, ".kb", "kb.config.json"),
    JSON.stringify({ platform: { deployment: { topology: "local" }, adapters: {} } }),
  );
  const root = await canonicalizeProjectPath(dir);
  const projectId = deriveProjectId(root);
  const kbHome = join(dir, "kb-home");
  await mkdir(kbHome, { recursive: true });

  const saved = new Map<string, string | undefined>();
  const setEnv = (key: string, value: string | undefined): void => {
    if (!saved.has(key)) {
      saved.set(key, process.env[key]);
    }
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  };
  setEnv("HOME", dir);
  setEnv("USERPROFILE", dir);
  setEnv("KB_HOME", kbHome);
  for (const key of ["KB_NET_OFFSET", "KB_SOCKET_PATH", "KB_SOCKET_HASH", "KB_PLATFORM_ROOT", "KB_PROJECT_ID"]) {
    setEnv(key, undefined);
  }
  setEnv("KB_PROJECT_ROOT", root);
  if (options.builtin) {
    setEnv("KB_GATEWAY_URL", options.stubUrl);
    setEnv("KB_MCP_AUTH_MODE", "local");
  }

  const projectStateDir = resolveProjectStateDir(root);
  await mkdir(join(projectStateDir, "agents"), { recursive: true });
  await writeFile(
    join(projectStateDir, "agents", "mcp-servers.json"),
    JSON.stringify({
      servers: [
        {
          id: options.builtin ? "kb-labs" : "jira-private",
          name: "Jira Private",
          transport: "http",
          url: options.builtin ? `${options.stubUrl}/api/v1/projects/${projectId}/mcp` : options.stubUrl,
          enabled: true,
          allowedTools: ["get_issue", "delete_issue"],
        },
      ],
    }),
  );

  await createProjectRegistry({ root: kbHome }).add(root);

  const send = process.send;
  process.send = undefined;
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  const termBefore = new Set(process.listeners("SIGTERM"));
  const intBefore = new Set(process.listeners("SIGINT"));
  resetPlatformRuntime();

  try {
    await runHost(
      await createProjectRuntimeConfig({
        projectRoot: root,
        projectId,
        listen: { host: "127.0.0.1", port: 0 },
        token: TOKEN,
        modules: [noopModule("rest")],
        moduleUrl: launcherModuleUrl,
        mcpNodeRoutedGuard: options.mcpNodeRoutedGuard,
        resolveMcpServerBinding: options.resolveMcpServerBinding,
      }),
    );

    return await fn(projectId);
  } finally {
    const newTerm = process.listeners("SIGTERM").filter((l) => !termBefore.has(l));
    for (const listener of newTerm) {
      (listener as () => void)();
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100);
    });
    for (const listener of process.listeners("SIGTERM").filter((l) => !termBefore.has(l))) {
      process.off("SIGTERM", listener);
    }
    for (const listener of process.listeners("SIGINT").filter((l) => !intBefore.has(l))) {
      process.off("SIGINT", listener);
    }
    exitSpy.mockRestore();
    process.send = send;
    setMcpClientFactory(undefined);
    resetPlatformRuntime();
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
}

describe("project-runtime setMcpClientFactory node-routed guard seam (P0-4 / S-442.3)", () => {
  // case: S-374.11
  it("delegates the authenticated local built-in to Host only for the project operator", async () => {
    const requests: string[] = [];
    const gateway = createServer(async (req, res) => {
      requests.push(req.url ?? "");
      let raw = "";
      for await (const chunk of req) { raw += String(chunk); }
      const body = JSON.parse(raw);
      if (req.url !== "/api/v1/platform/mcp/execute" || req.method !== "POST"
        || req.headers["x-kb-project-runtime-token"] !== TOKEN || req.headers["x-kb-mcp-plugin-id"] !== "@kb-labs/agents"
        || req.headers.authorization || body.serverId !== "kb-labs" || body.method !== "tools/call") {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { result: { content: [{ type: "text", text: body.projectId }] } } }));
    });
    await new Promise<void>(resolve => { gateway.listen(0, "127.0.0.1", resolve); });
    try {
      const address = gateway.address();
      if (!address || typeof address === "string") { throw new Error("Missing gateway address"); }
      await withStartedRuntime({ stubUrl: `http://127.0.0.1:${address.port}`, builtin: true }, async projectId => {
        const factory = getMcpClientFactory()!;
        const input = { pluginId: "@kb-labs/agents", projectId, tenantId: "local", userId: "local-admin" };
        const call = { serverId: "kb-labs", toolName: "get_issue", arguments: {}, requireBuiltin: true };
        await expect(factory({ ...input, allowPersonalServers: false })!.callTool(call)).rejects.toThrow(/built-in/);
        expect(requests).toEqual([]);
        const result = await factory({ ...input, allowPersonalServers: true })!.callTool(call);
        expect(result.content).toEqual([{ type: "text", text: projectId }]);
        expect(requests).toEqual(["/api/v1/platform/mcp/execute"]);
      });
    } finally {
      gateway.closeAllConnections();
      await new Promise<void>(resolve => { gateway.close(() => resolve()); });
    }
  });

  // case: S-442.3
  it("fails closed for unattended automation calls when no guard or context is injected", async () => {
    const stub = await startStubMcpServer();
    try {
      await withStartedRuntime({ stubUrl: stub.url }, async (projectId) => {
        const factory = getMcpClientFactory();
        expect(factory).toBeDefined();

        // Missing automationContext -> blocked immediately with NODE_ROUTE_BINDING_MISMATCH
        const noContextClient = factory!({
          pluginId: "@kb-labs/demo",
          projectId,
          isAutomation: true,
        });
        expect(noContextClient).toBeDefined();
        await expect(
          noContextClient!.callTool({
            serverId: "jira-private",
            toolName: "get_issue",
            arguments: {},
          }),
        ).rejects.toMatchObject({ code: "NODE_ROUTE_BINDING_MISMATCH" });
        await expect(
          noContextClient!.searchTools({ serverId: "jira-private" }),
        ).rejects.toMatchObject({ code: "NODE_ROUTE_BINDING_MISMATCH" });

        // Even with automationContext supplied, default failClosedMcpGuard rejects
        const withContextClient = factory!({
          pluginId: "@kb-labs/demo",
          projectId,
          isAutomation: true,
          automationContext: {
            projectId,
            assignedNodeId: "node_1",
            leaseEpoch: 1,
            grantId: "grant_1",
            grantAllowedTools: ["jira-private:get_issue"],
          },
        });
        await expect(
          withContextClient!.callTool({
            serverId: "jira-private",
            toolName: "get_issue",
            arguments: {},
          }),
        ).rejects.toMatchObject({ code: "NODE_ROUTE_BINDING_MISMATCH" });
        await expect(
          withContextClient!.searchTools({ serverId: "jira-private" }),
        ).rejects.toMatchObject({ code: "NODE_ROUTE_BINDING_MISMATCH" });

        expect(stub.getCalls()).toBe(0);
        expect(stub.getRequests()).toBe(0);
      });
    } finally {
      await stub.close();
    }
  });

  // case: S-442.3
  it("enforces node binding, lease epoch, grant revocation, and tool allowlist when injected", async () => {
    const stub = await startStubMcpServer();
    try {
      let revoked = false;
      let currentLease: NodeLeaseState | null = null;
      const guard = new NodeRoutedMcpGuard({
        leaseVerifier: {
          async getCurrentLease() {
            return currentLease;
          },
        },
        isGrantRevoked: () => revoked,
      });

      let boundProjectId = "";
      await withStartedRuntime(
        {
          stubUrl: stub.url,
          mcpNodeRoutedGuard: guard,
          resolveMcpServerBinding: (serverId) =>
            serverId === "jira-private"
              ? { projectId: boundProjectId, assignedNodeId: "node_1" }
              : undefined,
        },
        async (projectId) => {
          boundProjectId = projectId;
          currentLease = {
            nodeId: "node_1",
            projectId,
            epoch: 5,
            active: true,
          };

          const factory = getMcpClientFactory()!;
          const makeClient = (overrides: {
            assignedNodeId?: string;
            leaseEpoch?: number;
            grantAllowedTools?: readonly string[];
          } = {}) =>
            factory({
              pluginId: "@kb-labs/demo",
              projectId,
              isAutomation: true,
              automationContext: {
                projectId,
                assignedNodeId: overrides.assignedNodeId ?? "node_1",
                leaseEpoch: overrides.leaseEpoch ?? 5,
                grantId: "grant_1",
                grantAllowedTools: overrides.grantAllowedTools ?? ["jira-private:get_issue"],
              },
            })!;

          // Wrong node -> NODE_ROUTE_BINDING_MISMATCH
          await expect(
            makeClient({ assignedNodeId: "node_other" }).callTool({
              serverId: "jira-private",
              toolName: "get_issue",
              arguments: {},
            }),
          ).rejects.toMatchObject({ code: "NODE_ROUTE_BINDING_MISMATCH" });
          await expect(
            makeClient({ assignedNodeId: "node_other" }).searchTools({
              serverId: "jira-private",
            }),
          ).rejects.toMatchObject({ code: "NODE_ROUTE_BINDING_MISMATCH" });

          // Stale lease epoch -> STALE_NODE_LEASE_EPOCH
          await expect(
            makeClient({ leaseEpoch: 4 }).callTool({
              serverId: "jira-private",
              toolName: "get_issue",
              arguments: {},
            }),
          ).rejects.toMatchObject({ code: "STALE_NODE_LEASE_EPOCH" });
          await expect(
            makeClient({ leaseEpoch: 4 }).searchTools({
              serverId: "jira-private",
            }),
          ).rejects.toMatchObject({ code: "STALE_NODE_LEASE_EPOCH" });

          // Disallowed tool -> MCP_TOOL_NOT_AUTHORIZED
          await expect(
            makeClient().callTool({
              serverId: "jira-private",
              toolName: "delete_issue",
              arguments: {},
            }),
          ).rejects.toMatchObject({ code: "MCP_TOOL_NOT_AUTHORIZED" });

          expect(stub.getCalls()).toBe(0);
          expect(stub.getRequests()).toBe(0);

          // Valid discovery succeeds and filters out grant-disallowed tools
          const page = await makeClient().searchTools({ serverId: "jira-private" });
          expect(page.tools.map((tool) => tool.name)).toEqual(["get_issue"]);

          // Valid call succeeds
          const ok = await makeClient().callTool({
            serverId: "jira-private",
            toolName: "get_issue",
            arguments: {},
          });
          expect(ok.content).toEqual([{ type: "text", text: "ok" }]);
          expect(stub.getCalls()).toBe(1);

          // Revoked grant blocks the next discovery and tool call with zero new HTTP requests
          const requestsBeforeRevoke = stub.getRequests();
          revoked = true;
          await expect(
            makeClient().searchTools({ serverId: "jira-private" }),
          ).rejects.toMatchObject({ code: "AUTOMATION_GRANT_REVOKED" });
          await expect(
            makeClient().callTool({
              serverId: "jira-private",
              toolName: "get_issue",
              arguments: {},
            }),
          ).rejects.toMatchObject({ code: "AUTOMATION_GRANT_REVOKED" });
          expect(stub.getCalls()).toBe(1);
          expect(stub.getRequests()).toBe(requestsBeforeRevoke);
        },
      );
    } finally {
      await stub.close();
    }
  });
});
