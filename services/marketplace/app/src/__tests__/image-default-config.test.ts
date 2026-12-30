import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const mocks = vi.hoisted(() => ({
  createServer: vi.fn(),
  MarketplaceService: vi.fn(),
  createExtensionStore: vi.fn(),
}));

vi.mock("@kb-labs/plugin-runtime", () => ({ makeAssemblyHook: vi.fn() }));
vi.mock("@kb-labs/shared-http", () => ({
  getListenOptions: vi.fn(() => ({})),
  publishTcpListenAddress: vi.fn(async () => {}),
}));
vi.mock("@kb-labs/shared-daemon", () => ({ runService: vi.fn() }));
vi.mock("@kb-labs/marketplace-api", () => ({ createServer: mocks.createServer }));
vi.mock("@kb-labs/marketplace-core", () => ({ MarketplaceService: mocks.MarketplaceService }));
vi.mock("@kb-labs/core-extension-store", () => ({ createExtensionStore: mocks.createExtensionStore }));
vi.mock("@kb-labs/marketplace-npm", () => ({
  NpmPackageSource: class NpmPackageSource { constructor(public options: unknown) {} },
  RegistryCatalogClient: class RegistryCatalogClient { constructor(public url: string) {} },
  CompositeRegistryCatalog: class CompositeRegistryCatalog { constructor(public clients: unknown[]) {} },
  RegistryPackageSource: class RegistryPackageSource { constructor(public options: unknown) {} },
}));

const workspaceRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const producerPath = path.join(workspaceRoot, "tools/release/generate-platform-image-default.mjs");
let tempRoot = "";

afterEach(async () => {
  if (tempRoot) {await fs.rm(tempRoot, { recursive: true, force: true });}
  tempRoot = "";
  vi.clearAllMocks();
});

describe("Marketplace image default config", () => {
  // case: S-268.11
  it("resolves generated release sources during Marketplace setup", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "kb-marketplace-image-default-"));
    const configPath = path.join(tempRoot, ".kb", "kb.config.json");
    execFileSync(process.execPath, [producerPath, configPath], { cwd: workspaceRoot });
    const generatedConfig = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      marketplace: { sources: Array<{ kind: string; url: string; signingPublicKey?: string }> };
    };
    mocks.createServer.mockResolvedValue({
      listen: vi.fn(),
      close: vi.fn(),
      server: { address: () => ({ port: 5070 }) },
    });
    mocks.MarketplaceService.mockImplementation(function (options) { return options; });
    mocks.createExtensionStore.mockReturnValue({});

    const { setup } = await import("../bootstrap.js");
    const context = {
      logger: { info: vi.fn(), redactSensitiveValues: (value: string) => value },
      port: 5070,
      host: "127.0.0.1",
      publishListenAddress: vi.fn(),
      platformRoot: tempRoot,
      netOffset: 0,
      platform: {},
      runtime: {},
    } as unknown as Parameters<typeof setup>[0];
    await expect(setup(context)).resolves.toBeTypeOf("function");

    expect(generatedConfig.marketplace.sources.map(({ kind, url }) => ({ kind, url }))).toEqual([
      { kind: "registry", url: "https://api.kblabs.ru/api/v1/registry" },
      { kind: "npm", url: "https://registry.npmjs.org" },
    ]);
    expect(mocks.MarketplaceService).toHaveBeenCalledWith(expect.objectContaining({
      sources: [
        expect.objectContaining({ options: expect.objectContaining({
          registryUrl: generatedConfig.marketplace.sources[0]?.url,
          signingPublicKey: generatedConfig.marketplace.sources[0]?.signingPublicKey,
        }) }),
        expect.objectContaining({ options: expect.objectContaining({
          registryUrl: generatedConfig.marketplace.sources[1]?.url,
          redactSensitiveValues: expect.any(Function),
        }) }),
      ],
      registryCatalog: expect.objectContaining({ url: generatedConfig.marketplace.sources[0]?.url }),
    }));
  });

  // case: S-338.3
  it("provides the configured Registry catalog alongside the ordered install sources", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "kb-marketplace-registry-catalog-"));
    const configPath = path.join(tempRoot, ".kb", "kb.config.json");
    execFileSync(process.execPath, [producerPath, configPath], { cwd: workspaceRoot });
    const generatedConfig = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      marketplace: { sources: Array<Record<string, unknown>> };
    };
    generatedConfig.marketplace.sources = [
      { kind: "registry", url: "https://registry.example.test", signingPublicKey: "test-public-key" },
      { kind: "npm", url: "https://npm.example.test" },
    ];
    await fs.writeFile(configPath, JSON.stringify(generatedConfig));
    mocks.createServer.mockResolvedValue({
      listen: vi.fn(),
      close: vi.fn(),
      server: { address: () => ({ port: 5070 }) },
    });
    mocks.MarketplaceService.mockImplementation(function (options) { return options; });
    mocks.createExtensionStore.mockReturnValue({});

    const { setup } = await import("../bootstrap.js");
    const context = {
      logger: { info: vi.fn(), redactSensitiveValues: (value: string) => value },
      port: 5070,
      host: "127.0.0.1",
      platformRoot: tempRoot,
      netOffset: 0,
      platform: {},
      runtime: {},
    } as unknown as Parameters<typeof setup>[0];
    await expect(setup(context)).resolves.toBeTypeOf("function");

    expect(mocks.MarketplaceService).toHaveBeenCalledWith(expect.objectContaining({
      sources: [
        expect.objectContaining({ options: expect.objectContaining({
          registryUrl: "https://registry.example.test",
          signingPublicKey: "test-public-key",
        }) }),
        expect.objectContaining({ options: expect.objectContaining({
          registryUrl: "https://npm.example.test",
          redactSensitiveValues: expect.any(Function),
        }) }),
      ],
      registryCatalog: expect.objectContaining({ url: "https://registry.example.test" }),
    }));
  });

  // case: S-268.27
  it("constructs a RegistryPackageSource for every configured registry entry ahead of npm sources", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "kb-marketplace-multi-registry-"));
    const configPath = path.join(tempRoot, ".kb", "kb.config.json");
    execFileSync(process.execPath, [producerPath, configPath], { cwd: workspaceRoot });
    const generatedConfig = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      marketplace: { sources: Array<Record<string, unknown>> };
    };
    generatedConfig.marketplace.sources = [
      { kind: "npm", url: "https://npm.example.test" },
      { kind: "registry", url: "https://registry-one.example.test", signingPublicKey: "key-one" },
      { kind: "registry", url: "https://registry-two.example.test", signingPublicKey: "key-two" },
    ];
    await fs.writeFile(configPath, JSON.stringify(generatedConfig));
    mocks.createServer.mockResolvedValue({
      listen: vi.fn(),
      close: vi.fn(),
      server: { address: () => ({ port: 5070 }) },
    });
    mocks.MarketplaceService.mockImplementation(function (options) { return options; });
    mocks.createExtensionStore.mockReturnValue({});

    const { setup } = await import("../bootstrap.js");
    const context = {
      logger: { info: vi.fn(), redactSensitiveValues: (value: string) => value },
      port: 5070,
      host: "127.0.0.1",
      platformRoot: tempRoot,
      netOffset: 0,
      platform: {},
      runtime: {},
    } as unknown as Parameters<typeof setup>[0];
    await expect(setup(context)).resolves.toBeTypeOf("function");

    const call = mocks.MarketplaceService.mock.calls[0]?.[0] as {
      sources: Array<{ constructor: { name: string }; options: Record<string, unknown> }>;
      registryCatalog?: { url: string };
    };
    expect(call.sources.map(source => source.constructor.name)).toEqual([
      "RegistryPackageSource",
      "RegistryPackageSource",
      "NpmPackageSource",
    ]);
    expect(call.sources.map(source => source.options.registryUrl)).toEqual([
      "https://registry-one.example.test",
      "https://registry-two.example.test",
      "https://npm.example.test",
    ]);
    expect(call.sources[0]?.options.dependencyRegistryUrl).toBe("https://npm.example.test");
    expect(call.sources[1]?.options.dependencyRegistryUrl).toBe("https://npm.example.test");
    expect(call.registryCatalog).toMatchObject({
      clients: [
        expect.objectContaining({ url: "https://registry-one.example.test" }),
        expect.objectContaining({ url: "https://registry-two.example.test" }),
      ],
    });
  });
});
