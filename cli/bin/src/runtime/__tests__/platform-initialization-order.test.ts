import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, access, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalizeProjectPath, createProjectRegistry } from "@kb-labs/core-project-registry";
import { registry } from "@kb-labs/cli-commands";
import { workflowGroup } from '../../../../../cli/commands/src/commands/system/workflow.js';
import { createJsonPresenter } from "@kb-labs/cli-runtime";
import type { LoadPlatformConfigResult } from "@kb-labs/core-runtime";

const mocks = vi.hoisted(() => ({
  loadPlatformConfiguration: vi.fn(),
  resolveProjectConfig: vi.fn(),
  initializePlatform: vi.fn(),
}));

vi.mock("../platform-init.js", () => ({
  loadPlatformConfiguration: mocks.loadPlatformConfiguration,
  resolveProjectConfig: mocks.resolveProjectConfig,
  initializePlatform: mocks.initializePlatform,
}));

// Exercise the current workflow handler without relying on a previously built dist.
vi.mock('../../../../../services/workflow/entry/dist/index.js', async () =>
  import('../../../../../services/workflow/entry/src/index.js'));

import { executeCli as executeCliBase, type CliRuntimeOptions } from "../bootstrap.js";
import { createPlatformConfigFixture } from './fixtures/platform-config.js';

const executeCli: typeof executeCliBase = (args, options = {}) => executeCliBase(args, {
  ...options,
  resultWriter: options.resultWriter ?? ((value, pretty = false) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, pretty ? 2 : undefined)}\n`)),
  createJsonPresenter: options.createJsonPresenter ?? (() => createJsonPresenter((value) => console.log(JSON.stringify(value)))),
});

describe("CLI platform configuration, auth, and adapter ordering", () => {
  let isolatedHome: string | undefined;
  let fixtureCatalogs: LoadPlatformConfigResult['catalog'][] = [];
  const originalEnv = { ...process.env };
  const logger = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    child() { return logger; },
  };
  const platform = { logger, getAdapter: () => undefined };

  afterEach(async () => {
    await Promise.all(fixtureCatalogs.map((catalog) => catalog.dispose()));
    fixtureCatalogs = [];
    if (isolatedHome) {await rm(isolatedHome, { recursive: true, force: true });}
    isolatedHome = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {delete process.env[key];}
    }
    Object.assign(process.env, originalEnv);
    vi.clearAllMocks();
  });

  async function isolateEnvironment(): Promise<string> {
    isolatedHome = await canonicalizeProjectPath(await mkdtemp(path.join(os.tmpdir(), "kb-cli-init-order-")));
    process.env.HOME = isolatedHome;
    process.env.KB_HOME = path.join(isolatedHome, ".kb");
    delete process.env.KB_PLATFORM_ROOT;
    delete process.env.KB_PROJECT_ROOT;
    delete process.env.KB_PROJECT_ID;
    delete process.env.KB_NET_OFFSET;
    delete process.env.KB_GATEWAY_URL;
    process.env.KB_LOG_LEVEL = "silent";
    process.env.CLI_VERSION = "2.120.1";
    return isolatedHome;
  }

  async function mockConfig(projectRoot: string, projectScope: 'required' | 'platform' = 'platform', rawConfig: Record<string, unknown> = {
    gateway: { access: { mode: "local" } },
    platform: { deployment: { topology: "local" } },
  }, registeredProject = true) {
    const config = await createPlatformConfigFixture({
      cwd: projectRoot,
      home: isolatedHome!,
      rawConfig,
      projectScope,
      registeredProjects: registeredProject ? [projectRoot] : [],
    });
    fixtureCatalogs.push(config.catalog);
    return {
      ...config,
      platformConfig: { adapters: { storage: "@kb-labs/adapters-fs" } },
    };
  }

  function mockInitialization(): void {
    mocks.initializePlatform.mockImplementation(async (config) => ({ ...config, platform }));
  }

  // case: S-287.1
  it("does not let a project dotenv choose the platform root", async () => {
    const home = await isolateEnvironment();
    const project = path.join(home, "project");
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, ".env"), `KB_PLATFORM_ROOT=${project}\n`);
    const config = await mockConfig(project);
    let observed: string | undefined;
    mocks.loadPlatformConfiguration.mockImplementation(async () => {
      observed = process.env.KB_PLATFORM_ROOT;
      return config;
    });
    mockInitialization();
    await executeCli(["config", "get", "--scope", "platform", "--help"], { cwd: project, registerBuiltinCommands: () => {} });
    expect(observed).toBeUndefined();
    expect(process.env.KB_PLATFORM_ROOT).toBe(config.platformRoot);
  });

  it("loads project config after the gate, then initializes adapters once with the project root", async () => {
    const home = await isolateEnvironment();
    const projectRoot = path.join(home, "registered-project");
    const cwd = projectRoot;
    const platformConfig = await mockConfig(cwd);
    const projectConfig = await mockConfig(projectRoot, 'required');
    const projectId = (await createProjectRegistry({ env: process.env }).get(cwd)).project.id;
    mocks.loadPlatformConfiguration.mockResolvedValue(platformConfig);
    mocks.resolveProjectConfig.mockResolvedValue(projectConfig);
    mockInitialization();

    await executeCli(["config", "show", "--help"], {
      cwd,
      registerBuiltinCommands: () => {},
    });

    expect(mocks.loadPlatformConfiguration).toHaveBeenCalledExactlyOnceWith(cwd, undefined, "platform", { persistCatalogSnapshot: false });
    expect(mocks.resolveProjectConfig).toHaveBeenCalledExactlyOnceWith(cwd, undefined, expect.objectContaining({
      projectId,
      env: process.env,
    }));
    expect(mocks.initializePlatform).toHaveBeenCalledExactlyOnceWith(projectConfig, { skipAdapterInitialization: true, resultWriter: expect.any(Function) });
    expect(mocks.loadPlatformConfiguration.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.resolveProjectConfig.mock.invocationCallOrder[0]!,
    );
    expect(mocks.resolveProjectConfig.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.initializePlatform.mock.invocationCallOrder[0]!,
    );
    // initPlatform receives this projectRoot so built-in defaults resolve to
    // <KB_HOME>/state/<projectId>/ rather than platform-root state.
    expect(mocks.initializePlatform.mock.calls[0]![0].projectRoot).toBe(projectRoot);
  });

  // case: S-198.5
  it('keeps config and the workflow system handler bound to cwd owner A when KB_PROJECT_ID names B', async () => {
    const home = await isolateEnvironment();
    const projectA = path.join(home, 'project-a');
    const projectB = path.join(home, 'project-b');
    await mkdir(projectA);
    await mkdir(projectB);
    const platformConfig = await mockConfig(projectA);
    const projectRegistry = createProjectRegistry({ env: process.env });
    const registeredA = (await projectRegistry.get(projectA)).project;
    const registeredB = (await projectRegistry.add(projectB)).project;
    process.env.KB_PROJECT_ID = registeredB.id;
    const env = process.env;

    const loadedA = await mockConfig(projectA, 'required');
    const loadedB = await mockConfig(projectB, 'required');
    const projectConfigA = {
      ...loadedA,
      sources: { ...loadedA.sources, projectConfig: path.join(home, 'state', registeredA.id, 'config.jsonc') },
    };
    const projectConfigB = {
      ...loadedB,
      sources: { ...loadedB.sources, projectConfig: path.join(home, 'state', registeredB.id, 'config.jsonc') },
    };
    mocks.loadPlatformConfiguration.mockResolvedValue(platformConfig);
    mocks.resolveProjectConfig.mockImplementation(async (_cwd, _moduleUrl, options) =>
      options?.projectId === registeredA.id ? projectConfigA : projectConfigB);
    mockInitialization();

    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      requests.push(String(input));
      return new Response(JSON.stringify({ ok: true, data: { runs: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));
    const createRuntime: NonNullable<CliRuntimeOptions['createRuntime']> = async () => ({
      middleware: { execute: async (_context: unknown, run: () => Promise<number>) => run() },
    } as unknown as Awaited<ReturnType<NonNullable<CliRuntimeOptions['createRuntime']>>>);

    await executeCli(['workflow', 'runs', 'list', '--json'], {
      cwd: projectA,
      env,
      createRuntime,
      createJsonPresenter: () => createJsonPresenter(() => {}),
      registerBuiltinCommands: () => { registry.registerGroup(workflowGroup); },
    });

    expect(mocks.resolveProjectConfig).toHaveBeenCalledExactlyOnceWith(projectA, undefined, expect.objectContaining({
      projectId: registeredA.id,
      env,
    }));
    expect(mocks.initializePlatform).toHaveBeenCalledExactlyOnceWith(projectConfigA, expect.any(Object));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain(`/api/v1/projects/${registeredA.id}/workflow/`);
    expect(requests[0]).not.toContain(registeredB.id);
  });

  // case: S-198.13
  it('reports an actionable error for an explicit Gateway without a trusted project binding', async () => {
    const home = await isolateEnvironment();
    const project = path.join(home, 'project');
    await mkdir(project);
    const platformConfig = await mockConfig(project);
    const projectConfig = await mockConfig(project, 'required');
    mocks.loadPlatformConfiguration.mockResolvedValue(platformConfig);
    mocks.resolveProjectConfig.mockResolvedValue(projectConfig);
    mockInitialization();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const output: unknown[] = [];
    const createRuntime: NonNullable<CliRuntimeOptions['createRuntime']> = async () => ({
      middleware: { execute: async (_context: unknown, run: () => Promise<number>) => run() },
    } as unknown as Awaited<ReturnType<NonNullable<CliRuntimeOptions['createRuntime']>>>);
    const exitCode = await executeCli(['workflow', 'runs', 'list', '--gateway-url', 'http://127.0.0.1:4020', '--json'], {
      cwd: project,
      createRuntime,
      createJsonPresenter: () => createJsonPresenter((value) => output.push(value)),
      resultWriter: (value) => { output.push(value); },
      registerBuiltinCommands: () => { registry.registerGroup(workflowGroup); },
    });
    expect(exitCode).not.toBe(0);
    expect(JSON.stringify(output)).toContain('KB_RUNTIME_WORKFLOW_PROJECT_ID_REQUIRED');
    expect(JSON.stringify(output)).toContain('without the override');
    expect(fetch).not.toHaveBeenCalled();
  });

  // case: S-198.13
  it('rejects an untrusted workflow gateway before attempting secured authentication', async () => {
    const home = await isolateEnvironment();
    const project = path.join(home, 'project');
    const config = await mockConfig(project, 'required', {
      gateway: { access: { mode: 'secured' } },
      platform: { deployment: { topology: 'local' } },
    });
    mocks.loadPlatformConfiguration.mockResolvedValue(config);
    mocks.resolveProjectConfig.mockResolvedValue(config);
    mockInitialization();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const output: unknown[] = [];
    const exitCode = await executeCli(['workflow', 'runs', 'list', '--gateway-url', 'https://untrusted.example.test', '--json'], {
      cwd: project,
      createJsonPresenter: () => createJsonPresenter((value) => output.push(value)),
      resultWriter: (value) => { output.push(value); },
      registerBuiltinCommands: () => { registry.registerGroup(workflowGroup); },
    });
    expect(exitCode).not.toBe(0);
    expect(JSON.stringify(output)).toContain('KB_RUNTIME_WORKFLOW_PROJECT_ID_REQUIRED');
    expect(JSON.stringify(output)).toContain('without the override');
    expect(fetch).not.toHaveBeenCalled();
  });

  // case: S-048.7
  it('uses explicit platform scope before project initialization for config commands', async () => {
    const cwd = await isolateEnvironment();
    const platformConfig = await mockConfig(cwd);
    mocks.loadPlatformConfiguration.mockResolvedValue(platformConfig);
    mockInitialization();

    await executeCli(['config', 'get', '--scope', 'platform', '--help'], { cwd, registerBuiltinCommands: () => {} });

    expect(mocks.resolveProjectConfig).not.toHaveBeenCalled();
    expect(mocks.initializePlatform).toHaveBeenCalledExactlyOnceWith(platformConfig, { skipAdapterInitialization: true, resultWriter: expect.any(Function) });
  });

  // case: S-348.4
  it('uses platform-owned component selection before command discovery and resets singleton visibility between invocations', async () => {
    const cwd = await isolateEnvironment();
    const observed: Array<{ workflow: boolean; mcp: boolean }> = [];

    for (const components of [[], ['workflow'], undefined] as const) {
      const platformConfig = await mockConfig(cwd, 'platform', {
        gateway: { access: { mode: 'local' } },
        platform: components === undefined ? { deployment: { topology: 'local' } } : { deployment: { topology: 'local' }, components },
      });
      mocks.loadPlatformConfiguration.mockResolvedValue(platformConfig);
      mockInitialization();

      await executeCli(['hello', '--help'], {
        cwd,
        registerBuiltinCommands: () => {
          const visible = new Set(registry.listSystemTopLevel().map(({ name }) => name));
          observed.push({ workflow: visible.has('workflow'), mcp: visible.has('mcp') });
        },
      });
    }

    expect(observed).toEqual([
      { workflow: false, mcp: false },
      { workflow: true, mcp: false },
      { workflow: true, mcp: true },
    ]);
    // The invocation-local selection must not leak into direct registry use.
    expect(registry.resolve(['workflow', 'runs', 'list']).type).toBe('system-cmd');
    expect(registry.resolve(['mcp', 'config']).type).toBe('system-cmd');
  });

  // case: S-348.1
  it('reads generated platform.components even when rawPlatformConfig is absent', async () => {
    const cwd = await isolateEnvironment();
    const platformConfig = await mockConfig(cwd, 'platform', {
      gateway: { access: { mode: 'local' } },
      platform: { deployment: { topology: 'local' } },
    });
    platformConfig.rawPlatformConfig = undefined;
    (platformConfig.platformConfig as Record<string, unknown>).components = [];
    mocks.loadPlatformConfiguration.mockResolvedValue(platformConfig);
    mockInitialization();

    let workflowVisible: boolean | undefined;
    await executeCli(['hello', '--help'], {
      cwd,
      registerBuiltinCommands: () => {
        workflowVisible = new Set(registry.listSystemTopLevel().map(({ name }) => name)).has('workflow');
      },
    });
    expect(workflowVisible).toBe(false);
  });

  it("uses the root-resolution project for plugin discovery while initializing adapters from platform config", async () => {
    const home = await isolateEnvironment();
    const projectRoot = path.join(home, "registered-project");
    const cwd = projectRoot;
    const platformConfig = await mockConfig(cwd);
    const registerBuiltinCommands = vi.fn();
    mocks.loadPlatformConfiguration.mockResolvedValue(platformConfig);
    mockInitialization();

    await executeCli(["hello", "--help"], {
      cwd,
      registerBuiltinCommands,
    });

    expect(mocks.initializePlatform).toHaveBeenCalledExactlyOnceWith(platformConfig, { skipAdapterInitialization: false, resultWriter: expect.any(Function) });
    expect(mocks.resolveProjectConfig).not.toHaveBeenCalled();
    expect(registerBuiltinCommands).toHaveBeenCalledWith(expect.objectContaining({ projectRoot }));
  });

  it("resolves an unknown command in a registered project before building its command catalog", async () => {
    const home = await isolateEnvironment();
    const projectRoot = path.join(home, "registered-project");
    const cwd = projectRoot;
    mocks.loadPlatformConfiguration.mockResolvedValue(await mockConfig(projectRoot));
    mocks.resolveProjectConfig.mockResolvedValue(await mockConfig(projectRoot, 'required'));
    mockInitialization();

    await executeCli(["commit", "--help"], {
      cwd,
      registerBuiltinCommands: () => {},
    });

    expect(mocks.resolveProjectConfig).toHaveBeenCalledExactlyOnceWith(cwd, undefined, expect.objectContaining({
      projectId: expect.any(String),
      env: process.env,
    }));
    expect(mocks.initializePlatform).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ projectRoot, projectScope: 'required' }),
      { skipAdapterInitialization: false, resultWriter: expect.any(Function) },
    );
  });

  it("keeps unresolved routes platform-scoped when the cwd is not a registered project", async () => {
    const cwd = await isolateEnvironment();
    const platformConfig = await mockConfig(cwd, 'platform', undefined, false);
    mocks.loadPlatformConfiguration.mockResolvedValue(platformConfig);
    mockInitialization();

    await executeCli(["commit", "--help"], {
      cwd,
      registerBuiltinCommands: () => {},
    });

    expect(mocks.resolveProjectConfig).not.toHaveBeenCalled();
    expect(mocks.initializePlatform).toHaveBeenCalledExactlyOnceWith(platformConfig, { skipAdapterInitialization: false, resultWriter: expect.any(Function) });
  });

  it("provides the installed Gateway address to built-in command registration", async () => {
    const cwd = await isolateEnvironment();
    const gatewayUrl = "http://127.0.0.1:4820";
    await mkdir(path.join(cwd, ".kb", "v2"), { recursive: true });
    await writeFile(path.join(cwd, ".kb", "v2", "receipt.json"), JSON.stringify({
      installationId: "install-test",
      verification: { hostHealthUrl: `${gatewayUrl}/health` },
      plan: { serviceGraph: { platformVersion: "2.120.1" } },
    }));
    mocks.loadPlatformConfiguration.mockResolvedValue(await mockConfig(cwd));
    mockInitialization();
    const registerBuiltinCommands = vi.fn();

    await executeCli(["hello", "--help"], { cwd, registerBuiltinCommands });

    expect(registerBuiltinCommands).toHaveBeenCalledWith(expect.objectContaining({
      env: expect.objectContaining({ KB_GATEWAY_URL: gatewayUrl }),
    }));
    expect(process.env.KB_GATEWAY_URL).toBeUndefined();
  });

  it("passes the resolved Gateway address into the real built-in Marketplace handler", async () => {
    const cwd = await isolateEnvironment();
    delete process.env.KB_GATEWAY_URL;
    const env = { ...process.env };
    delete env.KB_GATEWAY_URL;
    const gatewayUrl = "http://127.0.0.1:4873";
    await createProjectRegistry({ env }).add(cwd);
    mocks.loadPlatformConfiguration.mockResolvedValue(await mockConfig(cwd));
    const platformWithTransport = {
      logger,
      getAdapter: (name: string) => name === "serviceTransport"
        ? { listenAddress: () => ({ host: "127.0.0.1", port: 4873 }) }
        : undefined,
    };
    mocks.initializePlatform.mockImplementation(async (config) => ({ ...config, platform: platformWithTransport }));
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      requests.push(String(input));
      return new Response(JSON.stringify({ ok: true, total: 0, issues: [], provenance: [] }), { status: 200 });
    }));
    const output: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => { output.push(String(line)); });

    const exitCode = await executeCli(["marketplace", "plugins", "doctor", "--scope", "project", "--json"], {
      cwd,
      env,
      registerBuiltinCommands: () => {},
    });

    expect(exitCode, `${output.join("\n")}\nrequests: ${JSON.stringify(requests)}`).toBe(0);
    expect(requests).toEqual([`${gatewayUrl}/api/v1/marketplace/diagnostics?scope=project&projectRoot=${encodeURIComponent(cwd)}`]);
    expect(process.env.KB_GATEWAY_URL).toBeUndefined();
  });

  it("passes the resolved Gateway address into the built-in Workspace Agent handler", async () => {
    const cwd = await isolateEnvironment();
    delete process.env.KB_GATEWAY_URL;
    const env = { ...process.env };
    delete env.KB_GATEWAY_URL;
    const gatewayUrl = "http://127.0.0.1:4873";
    mocks.loadPlatformConfiguration.mockResolvedValue(await mockConfig(cwd));
    const platformWithTransport = {
      logger,
      getAdapter: (name: string) => name === "serviceTransport"
        ? { listenAddress: () => ({ host: "127.0.0.1", port: 4873 }) }
        : undefined,
    };
    mocks.initializePlatform.mockImplementation(async (config) => ({ ...config, platform: platformWithTransport }));
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      requests.push(String(input));
      return new Response(JSON.stringify({ hosts: [] }), { status: 200 });
    }));
    const output: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => { output.push(String(line)); });

    const exitCode = await executeCli(["workspace", "list", "--json"], {
      cwd,
      env,
      registerBuiltinCommands: () => {},
    });

    expect(requests, output.join("\n")).toEqual([`${gatewayUrl}/hosts`]);
    expect(exitCode).toBe(0);
    expect(process.env.KB_GATEWAY_URL).toBeUndefined();
  });

  it("uses --gateway-url as the invocation address without changing process transport", async () => {
    const cwd = await isolateEnvironment();
    const gatewayUrl = "https://team-gateway.example.test";
    mocks.loadPlatformConfiguration.mockResolvedValue(await mockConfig(cwd));
    mockInitialization();
    const registerBuiltinCommands = vi.fn();

    await executeCli(["hello", "--gateway-url", gatewayUrl, "--help"], { cwd, registerBuiltinCommands });

    expect(registerBuiltinCommands).toHaveBeenCalledWith(expect.objectContaining({
      env: expect.objectContaining({ KB_GATEWAY_URL: gatewayUrl }),
    }));
    expect(process.env.KB_GATEWAY_URL).toBeUndefined();
  });

  // case: S-203.16
  it("rejects an invalid Gateway port at the CLI bootstrap boundary", async () => {
    const cwd = await isolateEnvironment();
    delete process.env.KB_GATEWAY_URL;
    process.env.GATEWAY_PORT = "4000oops";
    mocks.loadPlatformConfiguration.mockResolvedValue(await mockConfig(cwd));
    mockInitialization();
    const registerBuiltinCommands = vi.fn();

    const exitCode = await executeCli(["hello"], { cwd, registerBuiltinCommands });

    expect(exitCode).toBe(1);
    expect(registerBuiltinCommands).not.toHaveBeenCalled();
  });

  // case: S-043.6
  it("uses a registered project root for command discovery before an unknown plugin path is dispatched", async () => {
    const home = await isolateEnvironment();
    const projectRoot = path.join(home, "registered-project");
    const cwd = projectRoot;
    const platformConfig = await mockConfig(cwd);
    const registerBuiltinCommands = vi.fn();
    mocks.loadPlatformConfiguration.mockResolvedValue(platformConfig);
    mocks.resolveProjectConfig.mockResolvedValue(await mockConfig(projectRoot, 'required'));
    mockInitialization();

    await executeCli(["commit", "plan", "show"], { cwd, registerBuiltinCommands });

    expect(mocks.resolveProjectConfig).toHaveBeenCalledExactlyOnceWith(cwd, undefined, expect.objectContaining({
      projectId: expect.any(String),
      env: process.env,
    }));
    expect(mocks.initializePlatform).toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot, projectScope: 'required' }),
      { skipAdapterInitialization: false, resultWriter: expect.any(Function) },
    );
    expect(registerBuiltinCommands).toHaveBeenCalledWith(expect.objectContaining({
      platformRoot: platformConfig.platformRoot,
      projectRoot,
    }));
  });

  it("skips adapter construction for global help and version without creating .kb state", async () => {
    const cwd = await isolateEnvironment();
    const platformConfig = await mockConfig(cwd, 'platform', undefined, false);
    await platformConfig.catalog.dispose();
    fixtureCatalogs = fixtureCatalogs.filter((catalog) => catalog !== platformConfig.catalog);
    await rm(process.env.KB_HOME!, { recursive: true, force: true });
    mocks.loadPlatformConfiguration.mockResolvedValue(platformConfig);
    mockInitialization();

    for (const args of [["--help"], ["--version"]]) {
      await executeCli(args, { cwd, registerBuiltinCommands: () => {} });
    }

    expect(mocks.initializePlatform).toHaveBeenCalledTimes(2);
    expect(mocks.initializePlatform).toHaveBeenNthCalledWith(1, platformConfig, { skipAdapterInitialization: true, resultWriter: expect.any(Function) });
    expect(mocks.initializePlatform).toHaveBeenNthCalledWith(2, platformConfig, { skipAdapterInitialization: true, resultWriter: expect.any(Function) });
    expect(mocks.resolveProjectConfig).not.toHaveBeenCalled();
    await expect(access(path.join(cwd, ".kb"))).rejects.toThrow();
    await expect(access(process.env.KB_HOME!)).rejects.toThrow();
  });

  // case: S-003.4
  it("opens the project catalog without persisting snapshot or initializing adapters for global help in a registered project", async () => {
    const cwd = await isolateEnvironment();
    const platformConfig = await mockConfig(cwd, 'platform', undefined, true);
    const projectConfig = await mockConfig(cwd, 'required', undefined, true);
    mocks.loadPlatformConfiguration.mockResolvedValue(platformConfig);
    mocks.resolveProjectConfig.mockResolvedValue(projectConfig);
    mockInitialization();

    await executeCli(["--help"], { cwd, registerBuiltinCommands: () => {} });

    expect(mocks.resolveProjectConfig).toHaveBeenCalledExactlyOnceWith(cwd, undefined, expect.objectContaining({
      env: process.env,
      persistCatalogSnapshot: false,
    }));
    expect(mocks.initializePlatform).toHaveBeenCalledExactlyOnceWith(projectConfig, {
      skipAdapterInitialization: true,
      resultWriter: expect.any(Function),
    });
  });

  // case: S-054.22
  it.each([
    ["config", "set", "platform.adapterOptions.documentDatabase.filename", "database/kb.sqlite"],
    ["config", "get", "platform.adapterOptions.documentDatabase.filename"],
    ["config", "show"],
  ])("skips adapter initialization for %s %s", async (...args) => {
    const cwd = await isolateEnvironment();
    const platformConfig = await mockConfig(cwd, 'platform', undefined, true);
    const projectConfig = await mockConfig(cwd, 'required', undefined, true);
    mocks.loadPlatformConfiguration.mockResolvedValue(platformConfig);
    mocks.resolveProjectConfig.mockResolvedValue(projectConfig);
    mockInitialization();

    await executeCli(args, { cwd, registerBuiltinCommands: () => {} });

    expect(mocks.initializePlatform).toHaveBeenCalledExactlyOnceWith(projectConfig, {
      skipAdapterInitialization: true,
      resultWriter: expect.any(Function),
    });
  });
});
