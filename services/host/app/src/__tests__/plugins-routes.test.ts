/**
 * `/api/v1/plugins` host routes: the same marketplace operations as `kb
 * marketplace plugins list|enable|disable`, over HTTP. Uses a real registry
 * against a temp `KB_HOME` and a stubbed {@link MarketplaceClient} (the real
 * one talks to a live marketplace service; that HTTP contract is exercised by
 * `services/marketplace/api`'s own tests).
 */

import { mkdtemp, mkdir, readFile, rm, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createErrorEnvelope } from "@kb-labs/core-platform";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import Fastify, { type FastifyInstance } from "fastify";
import { Writable } from "node:stream";
import { createProjectRegistry } from "@kb-labs/core-project-registry";
import type { IProjectRegistry } from "@kb-labs/core-project-registry";
import { createPluginsRoutes, type PluginsRbacDeps } from "../plugins-routes.js";
import { MarketplaceClientError, type MarketplaceClient } from "../marketplace-client.js";

interface ErrorBody {
  ok: false;
  error: { code: string; message: string; hint: string };
}

interface DataBody<T> {
  ok: true;
  data: T;
}

function stubMarketplace(overrides: Partial<MarketplaceClient> = {}): MarketplaceClient {
  return {
    listPackages: vi.fn().mockResolvedValue({ entries: [], total: 0 }),
    setEnabled: vi.fn().mockResolvedValue(undefined),
    installPackages: vi.fn().mockResolvedValue({ installed: [] }),
    installRegistryPackage: vi.fn().mockResolvedValue({ installed: [], warnings: [], scope: "project" }),
    updatePackages: vi.fn().mockResolvedValue({ installed: [], warnings: [], scope: "project" }),
    uninstallPackages: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as MarketplaceClient;
}

describe("createPluginsRoutes", () => {
  let kbHome: string;
  let registry: IProjectRegistry;
  let projectDir: string;
  let projectId: string;
  let projectName: string;
  let app: FastifyInstance | undefined;

  beforeEach(async () => {
    kbHome = await mkdtemp(join(tmpdir(), "kb-host-plugins-"));
    registry = createProjectRegistry({ root: kbHome });
    // realpath: the registry canonicalizes the added path (macOS /tmp -> /private/tmp),
    // so project.path (used to build assertions below) must match this, not the raw mkdtemp path.
    projectDir = await realpath(await mkdtemp(join(tmpdir(), "kb-plugins-proj-")));
    await mkdir(join(projectDir, ".kb"));
    const { project } = await registry.add(projectDir);
    projectId = project.id;
    projectName = project.name;
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await rm(kbHome, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  });

  async function setup(
    marketplace: MarketplaceClient,
    platformRoot?: string,
    opts?: { authContext?: AuthContext; logs?: Array<Record<string, unknown>> },
  ) {
    const logStream = opts?.logs
      ? new Writable({
          write(chunk, _enc, cb) {
            for (const line of chunk.toString("utf8").split("\n")) {
              if (line.trim()) {
                opts.logs!.push(JSON.parse(line) as Record<string, unknown>);
              }
            }
            cb();
          },
        })
      : undefined;
    app = Fastify(logStream ? { logger: { stream: logStream, level: "error" } } : {});
    if (opts?.authContext) {
      app.addHook("onRequest", async (request) => {
        (request as unknown as { authContext?: AuthContext }).authContext = opts.authContext;
      });
    }
    await app.register(createPluginsRoutes({ registry, marketplace, platformRoot }));
    await app.ready();
    return app;
  }

  // S-182.13
  // case: S-488.12
  it("local review reads inert manifest data without linking or following outside paths", async () => {
    const marketplace = stubMarketplace({linkPackage: vi.fn()});
    const instance = await setup(marketplace);
    const dir = join(projectDir, ".kb/plugins/demo");
    const id = "@acme/demo";
    await mkdir(join(dir, "dist/widgets"), {recursive:true});
    await writeFile(join(dir, "package.json"), JSON.stringify({name:id,version:"1.0.0"}));
    const review = (slug: string) => instance.inject({method:"GET",url:"/api/v1/plugins/local-review",query:{projectId,slug}});
    expect((await review("demo")).statusCode).toBe(404);
    const started = Date.now();
    const permissions = {fs:{read:["src/**"]}};
    await writeFile(join(dir,"dist/manifest.json"), JSON.stringify({schema:"kb.plugin/3",id,version:"1.0.0",permissions,studio:{pages:[{route:"/p/demo"}]}}));
    await writeFile(join(dir,"dist/widgets/remoteEntry.js"),"throw Error('never import')");
    expect((await review("demo")).json().data).toMatchObject({id,permissions,route:"/p/demo",linked:false});
    expect((await review("demo")).json().data.builtAt).toBeGreaterThanOrEqual(started - 50);
    expect((await review("../demo")).statusCode).toBe(400);
    await symlink(dir,join(projectDir,".kb/plugins/alias"));
    expect((await review("alias")).statusCode).toBe(404);
    expect(marketplace.linkPackage).not.toHaveBeenCalled();
  });

  it("reads a shared checkout as platform inventory without promoting mutations", async () => {
    const marketplace = stubMarketplace({
      listPackages: vi.fn().mockResolvedValue({
        entries: [{ id: "shared", scope: "platform", enabled: true }], total: 1,
      }),
    });
    const instance = await setup(marketplace, projectDir);
    const response = await instance.inject(`/api/v1/plugins?projectId=${projectId}`);
    expect(response.json()).toMatchObject({ data: [{ id: "shared", scope: "platform" }] });
    expect(marketplace.listPackages).toHaveBeenCalledWith({ kind: "plugin", scope: "platform" });
    await instance.inject({
      method: "POST", url: "/api/v1/plugins/disable", payload: { projectId, packageId: "shared" },
    });
    expect(marketplace.setEnabled).toHaveBeenCalledWith({
      packageId: "shared", scope: "project", projectId, projectRoot: projectDir,
    }, false);
  });

  it("GET lists plugins scoped to the project's path", async () => {
    const marketplace = stubMarketplace({
      listPackages: vi.fn().mockResolvedValue({
        entries: [{ id: "@kb-labs/commit", version: "1.0.0", source: "workspace", primaryKind: "plugin", provides: ["plugin"], enabled: true, scope: "project" }],
        total: 1,
      }),
    });
    const instance = await setup(marketplace);

    const res = await instance.inject({ method: "GET", url: `/api/v1/plugins?projectId=${projectId}` });

    expect(res.statusCode).toBe(200);
    const body = res.json() as DataBody<Array<{ id: string; enabled: boolean }>>;
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ id: "@kb-labs/commit", enabled: true });
    expect(marketplace.listPackages).toHaveBeenCalledWith({
      kind: "plugin",
      scope: "project",
      projectRoot: projectDir,
    });
  });

  it("GET without projectId returns KB_RUNTIME_INPUT_INVALID", async () => {
    const instance = await setup(stubMarketplace());

    const res = await instance.inject({ method: "GET", url: "/api/v1/plugins" });

    expect(res.statusCode).toBe(400);
    expect((res.json() as ErrorBody).error.code).toBe("KB_RUNTIME_INPUT_INVALID");
  });

  it("GET for an unregistered project returns KB_PROJECT_UNKNOWN", async () => {
    const instance = await setup(stubMarketplace());

    const res = await instance.inject({ method: "GET", url: "/api/v1/plugins?projectId=prj_missing" });

    expect(res.statusCode).toBe(404);
    expect((res.json() as ErrorBody).error.code).toBe("KB_PROJECT_UNKNOWN");
  });

  it("GET rejects project names and paths even when they identify a registered project", async () => {
    const marketplace = stubMarketplace();
    const instance = await setup(marketplace);

    for (const projectRef of [projectName, projectDir]) {
      const res = await instance.inject({
        method: "GET",
        url: `/api/v1/plugins?projectId=${encodeURIComponent(projectRef)}`,
      });
      expect(res.statusCode).toBe(404);
      expect((res.json() as ErrorBody).error.code).toBe("KB_PROJECT_UNKNOWN");
    }
    expect(marketplace.listPackages).not.toHaveBeenCalled();
  });

  it("GET rejects a disabled project before reading Marketplace inventory", async () => {
    const marketplace = stubMarketplace();
    const instance = await setup(marketplace);
    const file = JSON.parse(await readFile(registry.filePath, "utf8")) as {
      projects: Array<{ status: string }>;
    };
    file.projects[0]!.status = "disabled";
    await writeFile(registry.filePath, `${JSON.stringify(file)}\n`);

    const res = await instance.inject({ method: "GET", url: `/api/v1/plugins?projectId=${projectId}` });

    expect(res.statusCode).toBe(404);
    expect((res.json() as ErrorBody).error.code).toBe("KB_PROJECT_UNKNOWN");
    expect(marketplace.listPackages).not.toHaveBeenCalled();
  });

  it("GET rejects a missing project directory before reading Marketplace inventory", async () => {
    const marketplace = stubMarketplace();
    const instance = await setup(marketplace);
    await rm(projectDir, { recursive: true, force: true });

    const res = await instance.inject({ method: "GET", url: `/api/v1/plugins?projectId=${projectId}` });

    expect(res.statusCode).toBe(404);
    expect((res.json() as ErrorBody).error.code).toBe("KB_PROJECT_UNKNOWN");
    expect(marketplace.listPackages).not.toHaveBeenCalled();
  });

  it("GET preserves registry identity corruption", async () => {
    const marketplace = stubMarketplace();
    const instance = await setup(marketplace);
    const otherRoot = await mkdtemp(join(tmpdir(), "kb-plugins-other-"));
    const file = JSON.parse(await readFile(registry.filePath, "utf8")) as {
      projects: Array<{ path: string }>;
    };
    file.projects[0]!.path = otherRoot;
    await writeFile(registry.filePath, `${JSON.stringify(file)}\n`);

    const res = await instance.inject({ method: "GET", url: `/api/v1/plugins?projectId=${projectId}` });

    expect(res.statusCode).toBe(500);
    expect((res.json() as ErrorBody).error.code).toBe("KB_PROJECT_REGISTRY_CORRUPT");
    expect(marketplace.listPackages).not.toHaveBeenCalled();
    await rm(otherRoot, { recursive: true, force: true });
  });

  it("POST /plugins/enable calls the marketplace client with scope=project", async () => {
    const marketplace = stubMarketplace();
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/enable",
      payload: { projectId, packageId: "@kb-labs/commit" },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as DataBody<{ id: string; enabled: boolean }>;
    expect(body.data).toEqual({ id: "@kb-labs/commit", enabled: true, scope: "project" });
    expect(marketplace.setEnabled).toHaveBeenCalledWith(
      { packageId: "@kb-labs/commit", scope: "project", projectId, projectRoot: projectDir },
      true,
    );
  });

  it("POST /plugins/disable maps a 404 from the marketplace to KB_PLUGIN_NOT_FOUND", async () => {
    const marketplace = stubMarketplace({
      setEnabled: vi.fn().mockRejectedValue(new MarketplaceClientError(404, "not found")),
    });
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/disable",
      payload: { projectId, packageId: "@kb-labs/unknown" },
    });

    expect(res.statusCode).toBe(404);
    expect((res.json() as ErrorBody).error).toMatchObject({
      code: "KB_PLUGIN_NOT_FOUND",
      details: { plugin: "@kb-labs/unknown" },
    });
  });

  it("POST /plugins/enable without packageId returns KB_RUNTIME_INPUT_INVALID", async () => {
    const instance = await setup(stubMarketplace());

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/enable",
      payload: { projectId },
    });

    expect(res.statusCode).toBe(400);
    expect((res.json() as ErrorBody).error.code).toBe("KB_RUNTIME_INPUT_INVALID");
  });

  it("POST /plugins/install installs a package into the selected project scope", async () => {
    const marketplace = stubMarketplace({ installPackages: vi.fn().mockResolvedValue({ installed: [{ id: "@kb/demo", version: "1.0.0" }] }) });
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/install",
      payload: { projectId, spec: "@kb/demo@1.0.0" },
    });

    expect(res.statusCode).toBe(201);
    expect(marketplace.installPackages).toHaveBeenCalledWith({
      specs: ["@kb/demo@1.0.0"], scope: "project", projectId, projectRoot: projectDir,
    });
  });

  it("POST /plugins/install rejects a project name before installation", async () => {
    const marketplace = stubMarketplace();
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/install",
      payload: { projectId: projectName, spec: "@kb/demo@1.0.0" },
    });

    expect(res.statusCode).toBe(404);
    expect((res.json() as ErrorBody).error.code).toBe("KB_PROJECT_UNKNOWN");
    expect(marketplace.installPackages).not.toHaveBeenCalled();
  });

  it("POST /plugins/link resolves a registered project ID and links an external local folder", async () => {
    const localPluginDir = join(projectDir, "my-local-plugin");
    await mkdir(localPluginDir, { recursive: true });
    const linkPackage = vi.fn().mockResolvedValue({ id: "@local/imported", linked: true, primaryKind: "plugin" });
    const marketplace = stubMarketplace({ linkPackage } as unknown as Partial<MarketplaceClient>);
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/link",
      payload: { projectId, path: localPluginDir },
    });

    expect(res.statusCode).toBe(201);
    expect(linkPackage).toHaveBeenCalledWith({
      path: await realpath(localPluginDir),
      scope: "project",
      projectId,
      projectRoot: projectDir,
      external: true,
    });
  });

  it("POST /plugins/link rejects in secured topology and maps upstream 404 to local-path error", async () => {
    const localPluginDir = join(projectDir, "my-local-plugin-2");
    await mkdir(localPluginDir, { recursive: true });
    const prevSecured = process.env.KB_SECURED_MODE;
    try {
      process.env.KB_SECURED_MODE = "true";
      const marketplace = stubMarketplace({ linkPackage: vi.fn() } as unknown as Partial<MarketplaceClient>);
      const securedInstance = await setup(marketplace);
      const denied = await securedInstance.inject({
        method: "POST",
        url: "/api/v1/plugins/link",
        payload: { projectId, path: localPluginDir },
      });
      expect(denied.statusCode).toBe(403);
      expect((denied.json() as ErrorBody).error.code).toBe("KB_AUTH_FORBIDDEN");
    } finally {
      if (prevSecured === undefined) { delete process.env.KB_SECURED_MODE; }
      else { process.env.KB_SECURED_MODE = prevSecured; }
    }

    const marketplace404 = stubMarketplace({
      linkPackage: vi.fn().mockRejectedValue(new MarketplaceClientError(404, "missing")),
    } as unknown as Partial<MarketplaceClient>);
    const instance = await setup(marketplace404);
    const missing = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/link",
      payload: { projectId, path: localPluginDir },
    });
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as ErrorBody).error.code).toBe("KB_RUNTIME_RESOURCE_NOT_FOUND");
  });

  it("POST /plugins/install-from-registry resolves a registered project ID before the service-only install", async () => {
    const marketplace = stubMarketplace({
      installRegistryPackage: vi.fn().mockResolvedValue({ installed: [{ id: "@kb/demo", version: "1.0.0" }], warnings: [], scope: "project" }),
    });
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/install-from-registry",
      payload: { projectId, spec: "@kb/demo@1.0.0" },
    });

    expect(res.statusCode).toBe(201);
    expect(marketplace.installRegistryPackage).toHaveBeenCalledWith({
      spec: "@kb/demo@1.0.0",
      scope: "project",
      projectId,
      projectRoot: projectDir,
    });
  });

  it("POST /plugins/install-from-registry rejects paths and names as project IDs", async () => {
    const marketplace = stubMarketplace();
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/install-from-registry",
      payload: { projectId: projectDir, spec: "@kb/demo@1.0.0" },
    });

    expect(res.statusCode).toBe(404);
    expect((res.json() as ErrorBody).error.code).toBe("KB_PROJECT_UNKNOWN");
    expect(marketplace.installRegistryPackage).not.toHaveBeenCalled();
  });

  it("POST /plugins/install-from-registry rejects a well-formed but unregistered project ID", async () => {
    const marketplace = stubMarketplace();
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/install-from-registry",
      payload: { projectId: "prj_0000000000000000", spec: "@kb/demo@1.0.0" },
    });

    expect(res.statusCode).toBe(404);
    expect((res.json() as ErrorBody).error.code).toBe("KB_PROJECT_UNKNOWN");
    expect(marketplace.installRegistryPackage).not.toHaveBeenCalled();
  });

  it("POST /plugins/install-from-registry preserves a validated Marketplace error envelope", async () => {
    const upstreamError = createErrorEnvelope("KB_MARKETPLACE_SIGNATURE_INVALID", {
      details: { package: "@kb/demo", scope: "project" },
    });
    const marketplace = stubMarketplace({
      installRegistryPackage: vi.fn().mockRejectedValue(
        new MarketplaceClientError(400, JSON.stringify({ ok: false, error: upstreamError })),
      ),
    });
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/install-from-registry",
      payload: { projectId, spec: "@kb/demo@1.0.0" },
    });

    expect((res.json() as ErrorBody).error.code).toBe("KB_MARKETPLACE_SIGNATURE_INVALID");
  });

  it("does not expose unstructured Marketplace response bodies", async () => {
    const marketplace = stubMarketplace({
      installRegistryPackage: vi.fn().mockRejectedValue(new MarketplaceClientError(503, "private upstream details")),
    });
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/install-from-registry",
      payload: { projectId, spec: "@kb/demo@1.0.0" },
    });

    expect(JSON.stringify(res.json())).not.toContain("private upstream details");
  });

  it("POST /plugins/update updates a single plugin, multiple plugins, or all installed plugins", async () => {
    const marketplace = stubMarketplace({
      updatePackages: vi.fn().mockResolvedValue({ installed: [{ id: "@kb/demo", version: "2.0.0" }], warnings: [], scope: "project" }),
    });
    const instance = await setup(marketplace);

    const single = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/update",
      payload: { projectId, packageId: "@kb/demo" },
    });
    expect(single.statusCode).toBe(200);
    expect(marketplace.updatePackages).toHaveBeenLastCalledWith({
      packageIds: ["@kb/demo"], scope: "project", projectId, projectRoot: projectDir,
    });

    const batch = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/update",
      payload: { projectId, packageIds: ["@kb/demo", "@kb/other"] },
    });
    expect(batch.statusCode).toBe(200);
    expect(marketplace.updatePackages).toHaveBeenLastCalledWith({
      packageIds: ["@kb/demo", "@kb/other"], scope: "project", projectId, projectRoot: projectDir,
    });

    const all = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/update",
      payload: { projectId },
    });
    expect(all.statusCode).toBe(200);
    expect(marketplace.updatePackages).toHaveBeenLastCalledWith({
      scope: "project", projectId, projectRoot: projectDir,
    });

    const invalid = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/update",
      payload: { projectId, packageIds: [""] },
    });
    expect(invalid.statusCode).toBe(400);
    expect((invalid.json() as ErrorBody).error.code).toBe("KB_RUNTIME_INPUT_INVALID");
  });

  it("POST /plugins/uninstall removes the package pin from the selected project", async () => {
    const marketplace = stubMarketplace();
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/uninstall",
      payload: { projectId, packageId: "@kb/demo" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, data: { id: "@kb/demo", removed: true } });
    expect(marketplace.uninstallPackages).toHaveBeenCalledWith({
      packageIds: ["@kb/demo"], scope: "project", projectId, projectRoot: projectDir,
    });
  });

  // case: S-251.1, S-381.2
  it("forwards request.authContext to MarketplaceClient for GET and mutations", async () => {
    const authContext: AuthContext = {
      type: "user",
      userId: "admin-1",
      namespaceId: "tenant-1",
      tier: "pro",
      permissions: ["plugins:write"],
    };
    const marketplace = stubMarketplace();
    const instance = await setup(marketplace, undefined, { authContext });

    await instance.inject({ method: "GET", url: `/api/v1/plugins?projectId=${projectId}` });
    await instance.inject({ method: "POST", url: "/api/v1/plugins/enable", payload: { projectId, packageId: "@kb/demo" } });
    await instance.inject({ method: "POST", url: "/api/v1/plugins/disable", payload: { projectId, packageId: "@kb/demo" } });
    await instance.inject({ method: "POST", url: "/api/v1/plugins/install", payload: { projectId, spec: "@kb/demo@1.0.0" } });
    await instance.inject({ method: "POST", url: "/api/v1/plugins/uninstall", payload: { projectId, packageId: "@kb/demo" } });

    expect(marketplace.listPackages).toHaveBeenCalledWith(
      { kind: "plugin", scope: "project", projectRoot: projectDir },
      authContext,
    );
    expect(marketplace.setEnabled).toHaveBeenNthCalledWith(
      1,
      { packageId: "@kb/demo", scope: "project", projectId, projectRoot: projectDir },
      true,
      authContext,
    );
    expect(marketplace.setEnabled).toHaveBeenNthCalledWith(
      2,
      { packageId: "@kb/demo", scope: "project", projectId, projectRoot: projectDir },
      false,
      authContext,
    );
    expect(marketplace.installPackages).toHaveBeenCalledWith(
      { specs: ["@kb/demo@1.0.0"], scope: "project", projectId, projectRoot: projectDir },
      authContext,
    );
    expect(marketplace.uninstallPackages).toHaveBeenCalledWith(
      { packageIds: ["@kb/demo"], scope: "project", projectId, projectRoot: projectDir },
      authContext,
    );
  });

  // case: S-251.1
  it("GET preserves a validated Marketplace error envelope instead of returning 500 KB_RUNTIME_UNEXPECTED", async () => {
    const authError = createErrorEnvelope("KB_AUTH_REQUIRED", {
      message: "Authenticated identity is required.",
      hint: "Send Marketplace requests through Gateway with a verified identity.",
    });
    const marketplace = stubMarketplace({
      listPackages: vi.fn().mockRejectedValue(
        new MarketplaceClientError(401, JSON.stringify({ ok: false, error: authError })),
      ),
    });
    const instance = await setup(marketplace);

    const res = await instance.inject({ method: "GET", url: `/api/v1/plugins?projectId=${projectId}` });

    expect(res.statusCode).toBe(401);
    expect((res.json() as ErrorBody).error.code).toBe("KB_AUTH_REQUIRED");
  });

  // case: S-251.1
  it("logs structured sanitized error details when plugins routes return HTTP 500", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const marketplace = stubMarketplace({
      listPackages: vi.fn()
        .mockRejectedValueOnce(new MarketplaceClientError(500, "private-upstream-secret-body"))
        .mockRejectedValueOnce(new Error("boom token=super-secret-value")),
    });
    const instance = await setup(marketplace, undefined, { logs });

    const upstreamRes = await instance.inject({ method: "GET", url: `/api/v1/plugins?projectId=${projectId}` });
    expect(upstreamRes.statusCode).toBe(500);
    const upstreamBody = upstreamRes.json() as { error: { code: string; correlationId: string } };
    expect(upstreamBody.error.code).toBe("KB_RUNTIME_UNEXPECTED");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: 50,
      correlationId: upstreamBody.error.correlationId,
      errorCode: "KB_RUNTIME_UNEXPECTED",
      statusCode: 500,
      upstreamStatus: 500,
      errorName: "MarketplaceClientError",
    });
    expect(JSON.stringify(logs[0])).not.toContain("private-upstream-secret-body");

    const localRes = await instance.inject({ method: "GET", url: `/api/v1/plugins?projectId=${projectId}` });
    expect(localRes.statusCode).toBe(500);
    const localBody = localRes.json() as { error: { code: string; correlationId: string } };
    expect(logs).toHaveLength(2);
    expect(logs[1]).toMatchObject({
      level: 50,
      correlationId: localBody.error.correlationId,
      errorCode: "KB_RUNTIME_UNEXPECTED",
      statusCode: 500,
      errorName: "Error",
    });
    expect(String(logs[1]?.stack)).toContain("Error: boom");
    expect(JSON.stringify(logs[1])).not.toContain("super-secret-value");
  });

  // case: S-433.6
  it("POST /api/v1/plugins/plan resolves projectRoot from registry and forwards it to marketplace.planPackage", async () => {
    const planPackage = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        canonicalId: "@acme/demo",
        permissionsFingerprint: "fp-plan-1",
        targetDigest: "sha512-plan-1",
        requiresApproval: true,
      },
    });
    const marketplace = stubMarketplace({ planPackage });
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/plan",
      payload: {
        projectId,
        canonicalId: "@acme/demo",
        kind: "plugin",
        source: "registry",
        targetVersion: "2.0.0",
      },
    });

    expect(res.statusCode).toBe(200);
    expect(planPackage).toHaveBeenCalledWith(
      expect.objectContaining({
        canonicalId: "@acme/demo",
        kind: "plugin",
        scope: "project",
        projectId,
        projectRoot: projectDir,
        source: "registry",
        targetVersion: "2.0.0",
      }),
    );
    expect(res.json()).toMatchObject({
      data: {
        canonicalId: "@acme/demo",
        permissionsFingerprint: "fp-plan-1",
        targetDigest: "sha512-plan-1",
        requiresApproval: true,
      },
    });
  });

  // case: S-433.6
  it("preserves HTTP 409 KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED from Marketplace on install-from-registry", async () => {
    const conflictEnvelope = createErrorEnvelope("KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED", {
      details: {
        packageId: "@acme/demo",
        permissionsFingerprint: "fp-1",
        targetDigest: "sha512-1",
        addedCount: "1",
        removedCount: "0",
      },
    });
    const marketplace = stubMarketplace({
      installRegistryPackage: vi.fn().mockRejectedValue(
        new MarketplaceClientError(409, JSON.stringify({ ok: false, error: conflictEnvelope })),
      ),
    });
    const instance = await setup(marketplace);

    const res = await instance.inject({
      method: "POST",
      url: "/api/v1/plugins/install-from-registry",
      payload: {
        projectId,
        spec: "@acme/demo@2.0.0",
      },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      ok: false,
      error: {
        code: "KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED",
        details: {
          packageId: "@acme/demo",
          permissionsFingerprint: "fp-1",
          targetDigest: "sha512-1",
          addedCount: "1",
          removedCount: "0",
        },
      },
    });
  });

  // case: S-426.7
  it("refreshes the catalog before syncing Host RBAC metadata after a plugin mutation", async () => {
    const order: string[] = [];
    const refreshCatalog = vi.fn(async () => {
      order.push("refresh");
    });
    const syncInstalledPlugins = vi.fn(async () => {
      order.push("sync");
    });
    const clearCaches = vi.fn(() => {
      order.push("clearCaches");
    });
    const marketplace = stubMarketplace({ setEnabled: vi.fn().mockResolvedValue(undefined) });
    app = Fastify();
    await app.register(
      createPluginsRoutes({
        registry,
        marketplace,
        refreshCatalog,
        getRbac: (): PluginsRbacDeps => ({
          rbacPluginCatalog: { syncInstalledPlugins } as unknown as PluginsRbacDeps["rbacPluginCatalog"],
          pdp: {
            authorize: vi.fn(async () => ({ allow: true })),
            enumerateScopedPermissions: vi.fn(async () => ({ permissions: ["*"], policyRevision: 1 })),
            clearCaches,
          } as unknown as PluginsRbacDeps["pdp"],
          getCatalogManifests: () => [
            {
              pluginId: "@acme/live",
              manifest: {
                id: "@acme/live",
                version: "1.0.0",
                display: { name: "Live Plugin" },
                rbac: {
                  permissions: [
                    { id: "acme:live:read", title: "Read Live", defaultGrant: "none" },
                  ],
                },
              },
            },
          ],
          bootstrapTenantId: "default",
        }),
      }),
    );
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/plugins/enable",
      payload: { projectId, packageId: "@acme/live" },
    });

    expect(res.statusCode).toBe(200);
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
    expect(syncInstalledPlugins).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["refresh", "sync", "clearCaches"]);
  });

  // case: S-426.7
  it("syncs an empty plugin catalog to clear stale RBAC permissions when the last plugin is removed", async () => {
    const syncInstalledPlugins = vi.fn(async () => undefined);
    const clearCaches = vi.fn();
    const marketplace = stubMarketplace({ uninstallPackages: vi.fn().mockResolvedValue(undefined) });
    app = Fastify();
    await app.register(
      createPluginsRoutes({
        registry,
        marketplace,
        getRbac: (): PluginsRbacDeps => ({
          rbacPluginCatalog: { syncInstalledPlugins } as unknown as PluginsRbacDeps["rbacPluginCatalog"],
          pdp: {
            authorize: vi.fn(async () => ({ allow: true })),
            enumerateScopedPermissions: vi.fn(async () => ({ permissions: ["*"], policyRevision: 1 })),
            clearCaches,
          } as unknown as PluginsRbacDeps["pdp"],
          getCatalogManifests: () => [],
          bootstrapTenantId: "default",
        }),
      }),
    );
    await app.ready();

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/plugins/uninstall",
      payload: { projectId, packageId: "@acme/last-plugin" },
    });

    expect(res.statusCode).toBe(200);
    expect(syncInstalledPlugins).toHaveBeenCalledWith("default", []);
    expect(clearCaches).toHaveBeenCalledTimes(1);
  });

  // case: S-503.8
  it("merges platform and project-scoped plugin manifests when syncing Host RBAC catalog", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "kb-host-project-rbac-"));
    const pluginDir = join(projectRoot, "node_modules", "@kb-labs", "agents");
    try {
      await mkdir(join(projectRoot, ".kb"), { recursive: true });
      await mkdir(join(pluginDir, "dist"), { recursive: true });
      await writeFile(
        join(projectRoot, ".kb", "marketplace.lock"),
        JSON.stringify({
          plugins: {
            "@kb-labs/agents": {
              enabled: true,
              resolvedPath: "node_modules/@kb-labs/agents",
            },
          },
        }),
      );
      await writeFile(
        join(pluginDir, "package.json"),
        JSON.stringify({
          name: "@kb-labs/agents",
          version: "2.0.0",
          kb: { manifest: "./dist/manifest.js" },
        }),
      );
      await writeFile(
        join(pluginDir, "dist", "manifest.json"),
        JSON.stringify({
          schema: "kb.plugin/3",
          id: "@kb-labs/agents",
          version: "2.0.0",
          display: { name: "Agents" },
          rbac: {
            permissions: [
              { id: "plugin:@kb-labs/agents:access", title: "Access Agents", defaultGrant: "developer" },
            ],
          },
        }),
      );

      const syncInstalledPlugins = vi.fn(async () => undefined);
      const clearCaches = vi.fn();
      const {
        syncHostPluginRbacCatalog,
        readProjectPluginCatalogManifests,
        collectRegisteredProjectPluginManifests,
      } = await import("../plugins-routes.js");
      const registeredManifests = await collectRegisteredProjectPluginManifests({
        list: vi.fn(async () => ({
          projects: [
            {
              project: {
                id: "prj_1",
                path: projectRoot,
                name: "demo",
                status: "active",
                addedAt: "2027-01-01T00:00:00.000Z",
              },
              declaration: "present",
              pathExists: true,
              stateDir: join(projectRoot, ".kb"),
            },
          ],
        })),
      } as unknown as IProjectRegistry);
      expect(registeredManifests.map((m) => m.pluginId)).toEqual(["@kb-labs/agents"]);
      await syncHostPluginRbacCatalog(
        () => ({
          rbacPluginCatalog: { syncInstalledPlugins } as unknown as PluginsRbacDeps["rbacPluginCatalog"],
          pdp: { clearCaches } as unknown as PluginsRbacDeps["pdp"],
          getCatalogManifests: () => [
            {
              pluginId: "@kb-labs/mind",
              manifest: {
                id: "@kb-labs/mind",
                version: "1.0.0",
                display: { name: "Mind" },
                rbac: { permissions: [{ id: "plugin:@kb-labs/mind:access", title: "Access Mind", defaultGrant: "developer" }] },
              },
            },
            {
              pluginId: "@kb-labs/agents",
              manifest: {
                id: "@kb-labs/agents",
                version: "2.0.0",
                display: { name: "Agents" },
                rbac: { permissions: [{ id: "agents:extra", title: "Extra", defaultGrant: "admin" }] },
              },
            },
          ],
          getProjectCatalogManifests: () => readProjectPluginCatalogManifests(projectRoot),
          bootstrapTenantId: "default",
        }),
        "default",
      );

      expect(syncInstalledPlugins).toHaveBeenCalledWith("default", [
        {
          pluginId: "@kb-labs/mind",
          title: "Mind",
          version: "1.0.0",
          rbacPermissions: [{ id: "plugin:@kb-labs/mind:access", title: "Access Mind", defaultGrant: "developer" }],
        },
        {
          pluginId: "@kb-labs/agents",
          title: "Agents",
          version: "2.0.0",
          rbacPermissions: [
            { id: "agents:extra", title: "Extra", defaultGrant: "admin" },
            { id: "plugin:@kb-labs/agents:access", title: "Access Agents", defaultGrant: "developer" },
          ],
        },
      ]);
      expect(clearCaches).toHaveBeenCalledTimes(1);
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});
