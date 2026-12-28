import * as marketplaceApp from "@kb-labs/marketplace-app";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computePermissionsFingerprint,
  upsertMarketplaceTrustGrant,
} from "@kb-labs/core-platform";
import { installPlatformResolveHook } from "@kb-labs/plugin-runtime";
import type { IProjectRegistry } from "@kb-labs/core-project-registry";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canBind,
  isPortListening,
  startTestHost,
  type RunningHost,
} from "./harness.js";
import { readUxSuccessResult } from "./testkit.js";

vi.mock("@kb-labs/marketplace-app", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@kb-labs/marketplace-app")>();
  return { ...actual, setup: vi.fn(actual.setup) };
});

interface HealthBody {
  upstreams: Record<string, { status: string }>;
}

function portOf(url: string | undefined): number {
  if (!url) {
    throw new Error("missing internal url");
  }
  return Number(new URL(url).port);
}

async function bindMarketplaceTestServer(
  context: Parameters<typeof marketplaceApp.setup>[0],
): Promise<() => Promise<void>> {
  const server = createServer((_request, response) => response.end());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Marketplace test server did not bind a TCP address");
  }
  await context.publishListenAddress({ host: "127.0.0.1", port: address.port });
  return () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
}

describe("kb-host (one process, real launchPlatform, in-memory adapters)", () => {
  let running: RunningHost | undefined;

  afterEach(async () => {
    // stop() is idempotent, so a test that already stopped the host is fine.
    const subject = running;
    running = undefined;
    await subject?.stop();
  });

  // case: PC-002.1
  it("serves the gateway on the configured port and proxies marketplace and state", async () => {
    const studioDir = await mkdtemp(join(tmpdir(), "kb-studio-fixture-"));
    await writeFile(
      join(studioDir, "index.html"),
      "<!doctype html><html><head></head><body>fixture</body></html>",
    );
    try {
      running = await startTestHost({
        gateway: { studio: { enabled: true, dir: studioDir } },
      });

      const studio = await running.fetchGateway("/");
      expect(studio.status).toBe(200);
      expect(await studio.text()).toContain("__KB_STUDIO_CONFIG__");

      const health = await running.fetchGateway("/health");
      expect(health.status).toBe(200);
      const body = await readUxSuccessResult<HealthBody>(health);
      expect(body.upstreams.marketplace?.status).toBe("up");
      expect(body.upstreams.state?.status).toBe("up");

      const marketplace = await running.fetchGateway(
        "/api/v1/marketplace/packages",
      );
      expect(marketplace.status).toBe(200);

      const put = await running.fetchGateway("/api/v1/state/state/greeting", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: "hello" }),
      });
      expect(put.status).toBe(204);
      const get = await running.fetchGateway("/api/v1/state/state/greeting");
      expect(get.status).toBe(200);
      expect(JSON.parse(await get.text())).toBe("hello");

      const journal = await readFile(
        join(
          running.projectRoot,
          ".kb",
          "data",
          "state-broker",
          "journal.jsonl",
        ),
        "utf8",
      );
      expect(journal).toContain("greeting");
    } finally {
      const subject = running;
      running = undefined;
      try {
        await subject?.stop();
      } finally {
        await rm(studioDir, { recursive: true, force: true });
      }
    }
  });

  // case: S-348.4
  it("does not serve Studio when the platform selects no optional components", async () => {
    const studioDir = await mkdtemp(join(tmpdir(), "kb-unselected-studio-"));
    await writeFile(join(studioDir, "index.html"), "unselected studio shell");
    const listProjects = vi.fn(async () => ({ projects: [], diagnostics: [] }));
    try {
      running = await startTestHost({
        platform: { components: [] },
        gateway: { studio: { enabled: true, dir: studioDir } },
      }, {
        projectRegistry: { list: listProjects } as unknown as IProjectRegistry,
      });
      const response = await running.fetchGateway("/");
      expect(response.status).not.toBe(200);
      expect(await response.text()).not.toContain("unselected studio shell");
      expect(listProjects).not.toHaveBeenCalled();
    } finally {
      const subject = running;
      running = undefined;
      try {
        await subject?.stop();
      } finally {
        await rm(studioDir, { recursive: true, force: true });
      }
    }
  });

  it("publishes the Marketplace loopback address after binding its ephemeral port", async () => {
    running = await startTestHost();
    const marketplaceUrl = running.internalUrl("marketplace");
    expect(marketplaceUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    if (!marketplaceUrl) {
      throw new Error("Marketplace did not publish its bound address");
    }
    const response = await fetch(`${marketplaceUrl}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "ok",
      service: "marketplace",
    });
  });

  it("keeps marketplace and state on distinct internal loopback ports", async () => {
    running = await startTestHost();

    const marketplaceUrl = running.internalUrl("marketplace");
    const stateUrl = running.internalUrl("state-daemon");
    expect(marketplaceUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(stateUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const ports = new Set([
      portOf(marketplaceUrl),
      portOf(stateUrl),
      running.gatewayPort,
    ]);
    expect(ports.size).toBe(3);
    // The internal modules answer directly on loopback, so the map is real.
    const before = Date.now();
    const health = await fetch(`${marketplaceUrl}/health`);
    const after = Date.now();
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as {
      status: string;
      service: string;
      ts: number;
    };
    expect(healthBody.status).toBe("ok");
    expect(healthBody.service).toBe("marketplace");
    expect(typeof healthBody.ts).toBe("number");
    expect(healthBody.ts).toBeGreaterThanOrEqual(before - 5_000);
    expect(healthBody.ts).toBeLessThanOrEqual(after + 5_000);

    const ready = await fetch(`${marketplaceUrl}/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({
      ready: true,
      components: { marketplaceService: { ready: true } },
    });

    const metrics = await fetch(`${marketplaceUrl}/metrics`);
    expect(metrics.status).toBe(200);
    expect(metrics.headers.get("content-type")).toContain("text/plain");
    expect((await metrics.text()).length).toBeGreaterThan(0);
  });

  // case: S-120.1
  it("serves the plugin catalog and Studio registry from the Gateway", async () => {
    running = await startTestHost();

    const studioResponse = await running.fetchGateway(
      "/api/v1/studio/registry",
    );
    expect(studioResponse.status).toBe(200);
    const studioRegistry = await readUxSuccessResult<{
      schema: string;
      schemaVersion: number;
      plugins: unknown[];
    }>(studioResponse);
    expect(studioRegistry).toMatchObject({
      schema: "kb.studio/2",
      schemaVersion: 2,
    });
    expect(Array.isArray(studioRegistry.plugins)).toBe(true);

    const pluginResponse = await running.fetchGateway(
      "/api/v1/plugins/registry",
    );
    expect(pluginResponse.status).toBe(200);
    const pluginRegistry = await readUxSuccessResult<{ manifests: unknown[] }>(
      pluginResponse,
    );
    expect(Array.isArray(pluginRegistry.manifests)).toBe(true);
  });

  // case: S-426.7
  it("refreshes /api/v1/studio/registry when platform marketplace.lock changes without restarting kb-host", async () => {
    running = await startTestHost();

    const initialResponse = await running.fetchGateway("/api/v1/studio/registry");
    expect(initialResponse.status).toBe(200);
    const initialRegistry = await readUxSuccessResult<{
      plugins: Array<{ pluginId: string }>;
    }>(initialResponse);
    expect(
      initialRegistry.plugins.some((entry) => entry.pluginId === "@vendor/live-studio-plugin"),
    ).toBe(false);

    const pluginDir = join(running.projectRoot, "plugins", "live-studio-plugin");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      join(pluginDir, "package.json"),
      JSON.stringify({
        name: "@vendor/live-studio-plugin",
        version: "1.0.0",
        kb: { manifest: "./kb.plugin.json" },
      }),
    );
    await writeFile(
      join(pluginDir, "kb.plugin.json"),
      JSON.stringify({
        schema: "kb.plugin/3",
        id: "@vendor/live-studio-plugin",
        version: "1.0.0",
        display: { name: "Live Studio Plugin", description: "Added while kb-host runs" },
        studio: {
          version: 2,
          remoteName: "liveStudioPlugin",
          pages: [
            {
              id: "live-page",
              title: "Live Page",
              route: "/live-page",
              entry: "./LivePage",
            },
          ],
          menus: [],
        },
      }),
    );
    await writeFile(
      join(running.projectRoot, ".kb", "marketplace.lock"),
      JSON.stringify({
        schema: "kb.marketplace/3",
        plugins: {
          "@vendor/live-studio-plugin": {
            link: pluginDir,
            enabled: true,
            source: "local",
          },
        },
      }),
    );
    upsertMarketplaceTrustGrant(
      running.projectRoot,
      {
        id: "@vendor/live-studio-plugin",
        kind: "plugin",
        scope: "platform",
        mode: "live-dev-path",
        version: "1.0.0",
        resolvedPath: pluginDir,
        source: "local",
        permissionsFingerprint: computePermissionsFingerprint(undefined),
        grantedAt: "2026-12-28T00:00:00.000Z",
        grantedBy: "local-admin",
      },
      { topology: "local", isLinked: true },
    );

    const refreshedResponse = await running.fetchGateway("/api/v1/studio/registry");
    expect(refreshedResponse.status).toBe(200);
    const refreshedRegistry = await readUxSuccessResult<{
      plugins: Array<{ pluginId: string; pluginVersion: string }>;
    }>(refreshedResponse);
    if (refreshedRegistry.plugins.length === 0) {
      const diagResponse = await running.fetchGateway("/api/v1/plugins/registry");
      const diagBody = await diagResponse.text();
      throw new Error(`Expected @vendor/live-studio-plugin in studio registry; /plugins/registry=${diagBody}`);
    }
    expect(refreshedRegistry.plugins).toContainEqual(
      expect.objectContaining({
        pluginId: "@vendor/live-studio-plugin",
        pluginVersion: "1.0.0",
      }),
    );
  });

  it("stops every module on SIGTERM, exits 0 and releases all ports", async () => {
    running = await startTestHost();
    const ports = [
      running.gatewayPort,
      portOf(running.internalUrl("marketplace")),
      portOf(running.internalUrl("state-daemon")),
    ];
    for (const port of ports) {
      expect(await isPortListening(port)).toBe(true);
    }

    const exitCode = await running.stop();

    expect(exitCode).toBe(0);
    for (const port of ports) {
      expect(await isPortListening(port)).toBe(false);
      expect(await canBind(port)).toBe(true);
    }
  });

  it("releases the platform resolve hook before another platform root starts", async () => {
    running = await startTestHost();
    const firstRoot = running.projectRoot;
    expect((await running.fetchGateway("/health")).status).toBe(200);

    await running.stop();
    running = undefined;

    running = await startTestHost();
    expect(running.projectRoot).not.toBe(firstRoot);
    expect((await running.fetchGateway("/health")).status).toBe(200);
  });

  it("releases the resolve hook before a module teardown can hang", async () => {
    let unblockTeardown!: () => void;
    let markTeardownStarted!: () => void;
    const teardownStarted = new Promise<void>((resolve) => {
      markTeardownStarted = resolve;
    });
    const blockedTeardown = new Promise<void>((resolve) => {
      unblockTeardown = resolve;
    });
    const setup = vi
      .mocked(marketplaceApp.setup)
      .mockImplementationOnce(async (context) => {
        const close = await bindMarketplaceTestServer(context);
        return async () => {
          markTeardownStarted();
          await blockedTeardown;
          await close();
        };
      });

    let firstStop: Promise<number> | undefined;
    try {
      const first = await startTestHost();
      firstStop = first.stop();
      await teardownStarted;
      const nextRootHook = installPlatformResolveHook({
        platformRoot: process.cwd(),
      });
      nextRootHook.deregister();
    } finally {
      unblockTeardown();
      await firstStop;
      setup.mockRestore();
    }

    running = await startTestHost();
    expect((await running.fetchGateway("/health")).status).toBe(200);
  });

  it("releases the resolve hook when a module teardown throws", async () => {
    const failingTeardown = vi.fn(async () => {
      throw new Error("injected marketplace teardown failure");
    });
    const setup = vi
      .mocked(marketplaceApp.setup)
      .mockImplementationOnce(async (context) => {
        const close = await bindMarketplaceTestServer(context);
        return async () => {
          await close();
          await failingTeardown();
        };
      });

    const first = await startTestHost();
    running = undefined;
    try {
      await first.stop();
      expect(failingTeardown).toHaveBeenCalledOnce();
    } finally {
      setup.mockRestore();
    }

    running = await startTestHost();
    expect((await running.fetchGateway("/health")).status).toBe(200);
  });

  it("runs only the modules listed in host.modules", async () => {
    running = await startTestHost({ host: { modules: ["gateway", "state"] } });

    const health = await readUxSuccessResult<HealthBody>(
      await running.fetchGateway("/health"),
    );
    expect(health.upstreams.state?.status).toBe("up");
    expect(health.upstreams.marketplace).toBeUndefined();

    const marketplace = await running.fetchGateway(
      "/api/v1/marketplace/packages",
    );
    expect(marketplace.status).toBe(404);

    // Disabled modules bind no port and therefore have no published address.
    expect(running.internalUrl("marketplace")).toBeUndefined();
  });

  it("does not open the external port when the gateway is not selected", async () => {
    running = await startTestHost({ host: { modules: ["state"] } });

    expect(await isPortListening(running.gatewayPort)).toBe(false);
    const stateUrl = running.internalUrl("state-daemon");
    expect((await fetch(`${stateUrl}/health`)).status).toBe(200);
  });

  it("rejects unsafe setup and releases the hook before another platform root starts", async () => {
    await expect(
      startTestHost({
        host: { auth: "off" },
        gateway: { host: "0.0.0.0" },
      }),
    ).rejects.toMatchObject({
      envelope: {
        code: "KB_HOST_EXPOSURE_REFUSED",
        hint: expect.any(String),
        details: { bindHost: "0.0.0.0" },
      },
    });

    running = await startTestHost();
    expect((await running.fetchGateway("/health")).status).toBe(200);
  });

  it("rejects a first-module setup failure and releases the hook before another root starts", async () => {
    const failure = new Error("marketplace setup failed");
    const setup = vi
      .mocked(marketplaceApp.setup)
      .mockRejectedValueOnce(failure);
    try {
      await expect(startTestHost()).rejects.toBe(failure);
    } finally {
      setup.mockRestore();
    }

    running = await startTestHost();
    expect((await running.fetchGateway("/health")).status).toBe(200);
  });

  it("requires login on the gateway when host.auth is on", async () => {
    running = await startTestHost({ host: { auth: "on" } });

    const anonymous = await running.fetchGateway(
      "/api/v1/marketplace/packages",
    );
    expect(anonymous.status).toBe(401);
    // /health stays public.
    expect((await running.fetchGateway("/health")).status).toBe(200);
  });

  it("does not require login when host.auth is off (loopback only)", async () => {
    running = await startTestHost({ host: { auth: "off" } });

    const anonymous = await running.fetchGateway(
      "/api/v1/marketplace/packages",
    );
    expect(anonymous.status).toBe(200);
  });
});
