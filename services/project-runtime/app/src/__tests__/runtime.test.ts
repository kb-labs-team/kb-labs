/**
 * The runtime composition through the real `runHost` (real `launchPlatform`,
 * in-memory adapter fallbacks) with two minimal real modules standing in for
 * rest and workflow: what matters here is the wiring (generated loopback
 * ports, project-rooted platform, guard), not the services' own behavior.
 */

import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resetPlatformRuntime } from "@kb-labs/core-runtime";
import {
  canonicalizeProjectPath,
  createProjectRegistry,
  deriveProjectId,
} from "@kb-labs/core-project-registry";
import { runHost } from "@kb-labs/shared-daemon";
import { buildServiceTools, mcpToolName } from "@kb-labs/mcp-app/project-module";
import {
  createProjectRuntimeConfig,
  DEFAULT_PROJECT_MODULES,
  selectProjectServiceDeclarations,
  type ProjectRuntimeModule,
} from "../runtime.js";
import {
  RUNTIME_HEALTH_PATH,
  RUNTIME_TOKEN_HEADER,
  type RuntimeHealth,
} from "../protocol.js";

const TOKEN = "0123456789abcdef0123456789abcdef";
let launcherModuleUrl: string;
let launcherFixtureRoot: string;

beforeAll(async () => {
  launcherFixtureRoot = await mkdtemp(join(tmpdir(), "kb-runtime-launcher-"));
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

describe("project MCP service tools", () => {
  it("projects tools from enabled shipped service manifests and removes them when workflow is disabled", () => {
    const enabledManifests = DEFAULT_PROJECT_MODULES.map((module) => module.manifest);
    const enabledNames = buildServiceTools(enabledManifests).map((tool) => tool.name);
    expect(enabledNames).toContain(mcpToolName("workflow", "workflow run"));

    const disabledManifests = enabledManifests.filter((manifest) => manifest.id !== "workflow");
    const disabledNames = buildServiceTools(disabledManifests).map((tool) => tool.name);
    expect(disabledNames).not.toContain(mcpToolName("workflow", "workflow run"));
    expect(disabledNames.some((name) => name.startsWith("workflow__"))).toBe(false);
  });

  // case: S-348.4
  it("selects only the requested optional project modules while keeping REST available", async () => {
    const config = async (components: readonly ("workflow" | "mcp" | "studio")[]) =>
      createProjectRuntimeConfig({
        projectRoot: launcherFixtureRoot,
        projectId: "prj_test",
        listen: { host: "127.0.0.1", port: 0 },
        token: TOKEN,
        moduleUrl: launcherModuleUrl,
        components,
      });

    for (const [components, expected] of [
      [[], ["rest"]],
      [["workflow"], ["rest", "workflow"]],
      [["mcp"], ["rest", "mcp"]],
      [["studio"], ["rest"]],
      [["workflow", "mcp", "studio"], ["rest", "workflow", "mcp"]],
    ] as const) {
      const runtime = await config(components);
      expect(runtime.modules.map((module) => module.id).filter((id) => id !== "guard").sort())
        .toEqual([...expected].sort());
      expect(selectProjectServiceDeclarations(components).map((service) => service.serviceId).sort())
        .toEqual([...expected].sort());
    }
  });

  // case: S-045.11
  it("serves the generated service catalog without workflow when its manifest is omitted", async () => {
    const modules = DEFAULT_PROJECT_MODULES.filter((module) => module.manifest.id !== "workflow");
    const manifests = modules.map((module) => module.manifest);
    const expectedServiceNames = buildServiceTools(manifests).map((tool) => tool.name).sort();
    const servicePrefixes = DEFAULT_PROJECT_MODULES.map((module) =>
      mcpToolName(module.manifest.id, ""),
    );
    const workflowPrefix = mcpToolName("workflow", "");
    const running = await startRuntime({ modules, env: { KB_MCP_AUTH_MODE: "local", KB_MCP_LOCAL_AUTH: "optional" } });

    try {
      const response = await fetch(`${running.base}/mcp/`, {
        method: "POST",
        headers: {
          [RUNTIME_TOKEN_HEADER]: TOKEN,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      });
      expect(response.status).toBe(200);
      const responseText = await response.text();
      const frame = responseText.split("\ndata: ")[1]?.trim();
      expect(frame).toBeDefined();
      const rpcResult = JSON.parse(frame ?? "{}");
      const tools = rpcResult.result.tools as Array<{ name: string }>;
      const servedServiceNames = tools
        .map((tool) => tool.name)
        .filter((name) => servicePrefixes.some((prefix) => name.startsWith(prefix)))
        .sort();

      expect(servedServiceNames).toEqual(expectedServiceNames);
      expect(tools.some((tool) => tool.name.startsWith(workflowPrefix))).toBe(false);
    } finally {
      await running.stop();
    }
  });
});

describe("project MCP calls over the HTTP service transport", () => {
  // case: S-045.2
  it("sends empty and filtered GET tool calls without a request body", async () => {
    const service: ProjectRuntimeModule = {
      manifest: {
        schema: "kb.service/1",
        id: "catalog",
        name: "Catalog",
        version: "1.0.0",
        runtime: { entry: "dist/bin.js", healthCheck: "/health" },
        projectApi: { serviceId: "catalog", rewritePrefix: "/api/v1" },
        commands: [
          {
            kind: "service", name: "catalog health", description: "Health", scope: "project",
            jsonTest: {}, category: "catalog", flags: {},
            route: { method: "GET", path: "/health", mount: "service-root" },
          },
          {
            kind: "service", name: "catalog list", description: "List", scope: "project",
            jsonTest: {}, category: "catalog", flags: { filter: { type: "string" } },
            route: { method: "GET", path: "/items", mount: "project-api" },
          },
        ],
      },
      setup: async (ctx) => {
        const server: Server = createServer(async (req, res) => {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {chunks.push(Buffer.from(chunk));}
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString() }));
        });
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(ctx.port, ctx.host, resolve);
        });
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("Catalog test service did not bind a TCP address");
        }
        await ctx.publishListenAddress({ host: ctx.host, port: address.port });
        return () => new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        });
      },
    };
    const mcp = DEFAULT_PROJECT_MODULES.find((module) => module.manifest.projectApi?.serviceId === "mcp");
    expect(mcp).toBeDefined();
    const running = await startRuntime({ modules: [service, mcp!], env: { KB_MCP_AUTH_MODE: "local", KB_MCP_LOCAL_AUTH: "optional" } });
    try {
      for (const params of [
        { name: "catalog__catalog_health", arguments: {} },
        { name: "catalog__catalog_list", arguments: { filter: "recent" } },
      ]) {
        const response = await fetch(`${running.base}/mcp/`, {
          method: "POST",
          headers: {
            [RUNTIME_TOKEN_HEADER]: TOKEN,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
        });
        expect(response.status).toBe(200);
        const responseText = await response.text();
        const frame = responseText.split("\ndata: ")[1]?.trim();
        expect(frame).toBeDefined();
        const rpcResult = JSON.parse(frame ?? "{}");
        const serviceResult = JSON.parse(rpcResult.result.content[0].text);
        expect(serviceResult.body).toBe("");
        if (params.name === "catalog__catalog_list") {
          expect(serviceResult.url).toBe("/api/v1/items?filter=recent");
        }
      }
    } finally {
      await running.stop();
    }
  });
});

/** A module that answers with what it was given: its port, host and project root. */
function echoModule(id: string, observedPorts: number[] = []): ProjectRuntimeModule {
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
      observedPorts.push(ctx.port);
      let actualPort = ctx.port;
      const server: Server = createServer((req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            module: id,
            projectRoot: ctx.projectRoot,
            port: actualPort,
            host: ctx.host,
            url: req.url,
            projectHeader: req.headers["x-kb-project-id"] ?? null,
          }),
        );
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(ctx.port, ctx.host, resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Echo module did not bind a TCP address");
      }
      actualPort = address.port;
      await ctx.publishListenAddress({ host: ctx.host, port: actualPort });
      return () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        });
    },
  };
}

interface Running {
  base: string;
  root: string;
  projectId: string;
  stop(): Promise<number>;
}

const cleanups: Array<() => Promise<void>> = [];

async function startRuntime(options: {
  /** Environment the platform sees, on top of the isolated one. */
  env?: Record<string, string>;
  modules?: readonly ProjectRuntimeModule[];
  executionMode?: "in-process";
  prepareProject?: (root: string) => Promise<void>;
  onReady?: (address: { host: string; port: number }) => Promise<void> | void;
} = {}): Promise<Running> {
  const dir = await mkdtemp(join(tmpdir(), "kb-runtime-config-"));
  await mkdir(join(dir, ".kb"), { recursive: true });
  let guardPort: number | undefined;
  await writeFile(
    join(dir, ".kb", "kb.config.json"),
    JSON.stringify({
      platform: {
        deployment: { topology: "local" },
        adapters: {},
        ...(options.executionMode ? { execution: { mode: options.executionMode } } : {}),
      },
    }),
  );
  const root = await canonicalizeProjectPath(dir);
  await options.prepareProject?.(root);
  const kbHome = join(dir, "kb-home");
  await mkdir(kbHome, { recursive: true });
  await createProjectRegistry({ root: kbHome }).add(root);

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
  for (const [key, value] of Object.entries(options.env ?? {})) {
    setEnv(key, value);
  }
  // Vitest workers have an IPC channel, which launchPlatform reads as "sandbox child".
  const send = process.send;
  process.send = undefined;

  const codes: number[] = [];
  const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
    codes.push(typeof code === "number" ? code : 0);
    return undefined as never;
  });
  const termBefore = new Set(process.listeners("SIGTERM"));
  const intBefore = new Set(process.listeners("SIGINT"));
  resetPlatformRuntime();

  const cleanup = async (): Promise<void> => {
    resetPlatformRuntime();
    exitSpy.mockRestore();
    process.send = send;
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(dir, { recursive: true, force: true });
  };

  try {
    await runHost(
      await createProjectRuntimeConfig({
        projectRoot: root,
        projectId: deriveProjectId(root),
        listen: { host: "127.0.0.1", port: 0 },
        token: TOKEN,
        modules: options.modules ?? [echoModule("rest"), echoModule("workflow")],
        onReady: async (address) => {
          guardPort = address.port;
          await options.onReady?.(address);
        },
        moduleUrl: launcherModuleUrl,
      }),
    );
  } catch (error) {
    await cleanup();
    throw error;
  }

  if (!guardPort) {
    await cleanup();
    throw new Error("project runtime did not publish its bound guard address");
  }

  const handlers = process.listeners("SIGTERM").filter((l) => !termBefore.has(l));
  let stopped: Promise<number> | undefined;
  const running: Running = {
    base: `http://127.0.0.1:${guardPort}`,
    root,
    projectId: deriveProjectId(root),
    stop() {
      stopped ??= (async () => {
        for (const handler of handlers) {
          process.removeListener("SIGTERM", handler);
          await Reflect.apply(handler, process, []);
        }
        const deadline = Date.now() + 15_000;
        while (codes.length === 0 && Date.now() < deadline) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 20);
          });
        }
        for (const listener of process.listeners("SIGINT")) {
          if (!intBefore.has(listener)) {
            process.removeListener("SIGINT", listener);
          }
        }
        await cleanup();
        if (codes.length === 0) {
          throw new Error("runtime did not exit after SIGTERM");
        }
        return codes[0]!;
      })();
      return stopped;
    },
  };
  cleanups.push(() => running.stop().then(() => undefined));
  return running;
}

describe("project runtime composition (real runHost, minimal modules)", () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup().catch(() => undefined)));
  });

  it("serves every module through the guard, on the project it was started for", async () => {
    const running = await startRuntime();
    const headers = { [RUNTIME_TOKEN_HEADER]: TOKEN };

    const rest = (await (await fetch(`${running.base}/rest/api/v1/x?y=1`, { headers })).json()) as Record<string, unknown>;
    const workflow = (await (await fetch(`${running.base}/workflow/runs`, { headers })).json()) as Record<string, unknown>;

    expect(await realpath(rest.projectRoot as string)).toBe(running.root);
    expect(await realpath(workflow.projectRoot as string)).toBe(running.root);
    expect(rest).toMatchObject({ module: "rest", url: "/api/v1/x?y=1", projectHeader: running.projectId });
    expect(workflow).toMatchObject({ module: "workflow", url: "/runs" });
    // Distinct ephemeral loopback ports, not the well-known ones.
    expect(rest.host).toBe("127.0.0.1");
    expect(workflow.host).toBe("127.0.0.1");
    expect(rest.port).not.toBe(workflow.port);
    for (const port of [rest.port, workflow.port]) {
      expect([4000, 5050, 5070, 7777, 7778]).not.toContain(port);
    }
  });

  it("reports itself healthy only once every module is up", async () => {
    const running = await startRuntime();

    const response = await fetch(`${running.base}${RUNTIME_HEALTH_PATH}`, {
      headers: { [RUNTIME_TOKEN_HEADER]: TOKEN },
    });

    expect(response.status).toBe(200);
    const health = (await response.json()) as RuntimeHealth;
    expect(health).toMatchObject({
      status: "ok",
      projectId: running.projectId,
      modules: { rest: "up", workflow: "up" },
    });
  });

  it("lets each module choose and publish its own ephemeral loopback port", async () => {
    const observedPorts: number[] = [];
    const running = await startRuntime({ modules: [echoModule("rest", observedPorts)] });

    try {
      expect(observedPorts).toEqual([0]);
      const response = await fetch(`${running.base}${RUNTIME_HEALTH_PATH}`, {
        headers: { [RUNTIME_TOKEN_HEADER]: TOKEN },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ modules: { rest: "up" } });
    } finally {
      await running.stop();
    }
  });

  it("starts the real workflow module with the registered project identity", async () => {
    const running = await startRuntime({ modules: DEFAULT_PROJECT_MODULES });
    const response = await fetch(`${running.base}${RUNTIME_HEALTH_PATH}`, {
      headers: { [RUNTIME_TOKEN_HEADER]: TOKEN },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "ok",
      projectId: running.projectId,
      modules: { rest: "up", workflow: "up", mcp: "up" },
    });
  });

  it("releases the resolve hook after a first-module startup failure", async () => {
    const failingModule: ProjectRuntimeModule = {
      ...echoModule("rest"),
      setup: async () => {
        throw new Error("injected project module startup failure");
      },
    };

    await expect(startRuntime({ modules: [failingModule] })).rejects.toThrow(
      "injected project module startup failure",
    );
    const running = await startRuntime();
    await running.stop();
  });

  it("refuses requests without the secret", async () => {
    const running = await startRuntime();

    expect((await fetch(`${running.base}/rest/x`)).status).toBe(403);
    expect((await fetch(`${running.base}${RUNTIME_HEALTH_PATH}`)).status).toBe(403);
  });

  it("stops the guard and every module on SIGTERM and exits 0", async () => {
    const running = await startRuntime();
    expect(
      (await fetch(`${running.base}${RUNTIME_HEALTH_PATH}`, { headers: { [RUNTIME_TOKEN_HEADER]: TOKEN } })).status,
    ).toBe(200);

    expect(await running.stop()).toBe(0);

    await expect(
      fetch(`${running.base}${RUNTIME_HEALTH_PATH}`, { headers: { [RUNTIME_TOKEN_HEADER]: TOKEN } }),
    ).rejects.toThrow();
  });

  // case: S-124.11
  it("serves the explicit registered project when the platform root differs", async () => {
    const other = await mkdtemp(join(tmpdir(), "kb-runtime-other-"));
    await mkdir(join(other, ".kb"), { recursive: true });
    await writeFile(join(other, ".kb", "kb.config.json"), JSON.stringify({
      platform: { deployment: { topology: "local" }, adapters: {} },
    }));
    try {
      const running = await startRuntime({ env: {
          KB_PROJECT_ROOT: await realpath(other),
          KB_PLATFORM_ROOT: await realpath(other),
      } });
      try {
        const response = await fetch(`${running.base}${RUNTIME_HEALTH_PATH}`, {
          headers: { [RUNTIME_TOKEN_HEADER]: TOKEN },
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          projectId: running.projectId,
          projectRoot: running.root,
        });
      } finally {
        await running.stop();
      }
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  // case: S-124.11
  it("declares the registered project identity on the runtime process config", async () => {
    const project = await mkdtemp(join(tmpdir(), "kb-runtime-identity-"));
    try {
      const root = await canonicalizeProjectPath(project);
      const config = await createProjectRuntimeConfig({
        projectRoot: root,
        projectId: deriveProjectId(root),
        listen: { host: "127.0.0.1", port: 51234 },
        token: TOKEN,
        modules: [],
      });

      expect(config).toMatchObject({
        projectScope: "required",
        projectId: deriveProjectId(root),
        startDir: root,
      });
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });

  // case: S-140.2
  it("keeps concurrent Project Runtime MCP UI results readable and isolated through the real execution backend", async () => {
    const mcpModule = DEFAULT_PROJECT_MODULES.find(
      (module) => module.manifest.projectApi?.serviceId === "mcp",
    );
    expect(mcpModule).toBeDefined();
    const running = await startRuntime({
      modules: [mcpModule!],
      env: { KB_MCP_AUTH_MODE: "local", KB_MCP_LOCAL_AUTH: "optional" },
      executionMode: "in-process",
      prepareProject: async (root) => {
        const pluginRoot = join(root, "plugins", "ui-fixture");
        await mkdir(join(pluginRoot, "dist", "commands"), { recursive: true });
        await writeFile(
          join(root, "pnpm-workspace.yaml"),
          'packages:\n  - "plugins/*"\n',
        );
        await writeFile(
          join(pluginRoot, "package.json"),
          JSON.stringify({
            name: "@fixture/ui-plugin",
            version: "1.0.0",
            type: "module",
            kb: { manifest: "dist/manifest.json" },
          }),
        );
        await writeFile(
          join(pluginRoot, "dist", "manifest.json"),
          JSON.stringify({
            schema: "kb.plugin/3",
            id: "@fixture/ui-plugin",
            version: "1.0.0",
            cli: {
              commands: [
                {
                  path: "capture",
                  describe: "Capture a readable result",
                  handler: "dist/commands/capture.js#execute",
                  operationType: "read",
                  flags: [
                    { name: "label", type: "string", required: true },
                    { name: "delayMs", type: "number", required: false },
                    { name: "json", type: "boolean", required: false },
                  ],
                },
              ],
            },
          }),
        );
        await writeFile(
          join(pluginRoot, "dist", "commands", "capture.js"),
          [
            "export async function execute(ctx, input) {",
            "  const label = input.flags.label;",
            "  await new Promise((resolve) => setTimeout(resolve, input.flags.delayMs));",
            "  ctx.ui.success(`Completed ${label}`, {",
            '    sections: [{ header: "Request", items: [label] }],',
            "  });",
            "  return { label };",
            "}",
          ].join("\n"),
        );
      },
    });

    const call = async (
      id: number,
      label: string,
      delayMs: number,
      json = false,
    ) => {
      const response = await fetch(`${running.base}/mcp/`, {
        method: "POST",
        headers: {
          [RUNTIME_TOKEN_HEADER]: TOKEN,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "fixture-ui-plugin__capture",
            arguments: { label, delayMs, ...(json ? { json: true } : {}) },
          },
        }),
      });
      expect(response.status).toBe(200);
      const frame = (await response.text()).split("\ndata: ")[1]?.trim();
      expect(frame).toBeDefined();
      return JSON.parse(frame ?? "{}").result as {
        isError: boolean;
        content: Array<{ type: string; text: string }>;
        structuredContent: {
          ok: boolean;
          data: string;
          meta: { ui: Array<Record<string, unknown>> };
        };
      };
    };

    try {
      const [first, second] = await Promise.all([
        call(1, "first-request", 30),
        call(2, "second-request", 5),
      ]);

      expect(first.isError).toBe(false);
      expect(second.isError).toBe(false);
      expect(first.content[0]?.text).toContain("Completed first-request");
      expect(first.content[0]?.text).not.toContain("second-request");
      expect(second.content[0]?.text).toContain("Completed second-request");
      expect(second.content[0]?.text).not.toContain("first-request");
      expect(first.structuredContent).toMatchObject({
        ok: true,
        data: expect.stringContaining("Completed first-request"),
        meta: {
          ui: [
            {
              kind: "message",
              level: "success",
              message: "Completed first-request",
              options: {
                sections: [{ header: "Request", items: ["first-request"] }],
              },
            },
          ],
        },
      });
      expect(second.structuredContent).toMatchObject({
        ok: true,
        data: expect.stringContaining("Completed second-request"),
        meta: {
          ui: [
            {
              kind: "message",
              level: "success",
              message: "Completed second-request",
              options: {
                sections: [{ header: "Request", items: ["second-request"] }],
              },
            },
          ],
        },
      });

      const machineResult = await call(3, "json-request", 0, true);
      expect(machineResult.isError).toBe(false);
      expect(JSON.parse(machineResult.content[0]!.text)).toMatchObject({
        ok: true,
        data: { label: "json-request" },
      });
      expect(JSON.parse(machineResult.structuredContent.data)).toMatchObject({
        ok: true,
        data: { label: "json-request" },
      });
      expect(machineResult.structuredContent.meta.ui).toMatchObject([
        {
          kind: "message",
          level: "success",
          message: "Completed json-request",
        },
      ]);
    } finally {
      await running.stop();
    }
  });

  it("refuses to start when KB_SOCKET_PATH would collapse the modules onto one socket", async () => {
    await expect(
      startRuntime({ env: { KB_SOCKET_PATH: join(tmpdir(), "kb-x.sock") } }),
    ).rejects.toThrow(/KB_SOCKET_PATH/);
  });

  // case: S-242.5
  it("triggers worker-pool prewarm non-blocking after onReady without delaying health", async () => {
    let startCalls = 0;
    let resolveStart!: (value: { status: "ready" }) => void;
    let startReturned = false;
    let onReadyCalled = false;
    let onReadySawStartCalled = false;
    const prewarmModule: ProjectRuntimeModule = {
      manifest: DEFAULT_PROJECT_MODULES[0]!.manifest,
      setup: async (ctx) => {
        const srv = createServer((_req, res) => { res.writeHead(200); res.end("ok"); });
        await new Promise<void>((resolve) => { srv.listen(0, "127.0.0.1", resolve); });
        const addr = srv.address();
        if (!addr || typeof addr === "string") { throw new Error("Expected TCP address"); }
        await ctx.publishListenAddress({ host: "127.0.0.1", port: addr.port });
        // Attach a minimal worker-pool backend spy onto the real platform container.
        Object.defineProperty(ctx.platform, "hasExecutionBackend", { configurable: true, get: () => true });
        Object.defineProperty(ctx.platform, "executionBackend", {
          configurable: true,
          get: () => ({
            executionMode: "worker-pool",
            start: () => {
              startCalls += 1;
              return new Promise<{ status: "ready" }>((resolve) => {
                resolveStart = (value) => { startReturned = true; resolve(value); };
              });
            },
          }),
        });
        return () => new Promise<void>((resolve) => { srv.close(() => resolve()); });
      },
    };
    const running = await startRuntime({
      modules: [prewarmModule],
      onReady: async () => { onReadyCalled = true; onReadySawStartCalled = startCalls > 0; },
    });
    try {
      expect(onReadyCalled).toBe(true);
      expect(onReadySawStartCalled).toBe(false);
      expect(startCalls).toBe(1);
      expect(startReturned).toBe(false);
      const health = await fetch(`${running.base}${RUNTIME_HEALTH_PATH}`, {
        headers: { [RUNTIME_TOKEN_HEADER]: TOKEN },
      });
      expect(health.status).toBe(200);
      resolveStart({ status: "ready" });
    } finally {
      await running.stop();
    }
  });
});
