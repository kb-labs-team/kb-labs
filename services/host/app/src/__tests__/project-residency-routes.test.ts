import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { PERMISSIONS } from "@kb-labs/core-contracts";
import { createProjectRegistry, type IProjectRegistry } from "@kb-labs/core-project-registry";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import { createProjectsRoutes } from "../projects-routes.js";
import type { ManagerSnapshot, ProjectRuntimeManager } from "../project-runtime/manager.js";

function stubManager(snapshot: ManagerSnapshot = { limit: 4, active: 0, runtimes: [] }): ProjectRuntimeManager {
  return { status: () => snapshot } as unknown as ProjectRuntimeManager;
}

describe("project execution residency routes", () => {
  let kbHome: string;
  let registry: IProjectRegistry;
  let app: FastifyInstance | undefined;

  beforeEach(async () => {
    kbHome = await mkdtemp(join(tmpdir(), "kb-host-residency-"));
    registry = createProjectRegistry({ root: kbHome });
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await rm(kbHome, { recursive: true, force: true });
  });

  async function setup(options?: {
    customRegistry?: IProjectRegistry;
    authEnabled?: boolean;
    authContext?: AuthContext;
  }) {
    app = Fastify();
    if (options?.authContext) {
      const ctx = options.authContext;
      app.addHook("onRequest", async (request: FastifyRequest) => {
        (request as FastifyRequest & { authContext?: AuthContext }).authContext = ctx;
      });
    }
    await app.register(
      createProjectsRoutes({
        registry: options?.customRegistry ?? registry,
        manager: stubManager(),
        authEnabled: options?.authEnabled,
      }),
    );
    await app.ready();
    return app;
  }

  // case: S-425.1
  it("populates executionResidency in GET list/show and updates it via PATCH", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-proj-res-"));
    try {
      await mkdir(join(dir, ".kb"));
      const { project } = await registry.add(dir, { executionResidency: "local-only" });
      const instance = await setup();

      const listRes = await instance.inject({ method: "GET", url: "/api/v1/projects" });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json()).toMatchObject({
        ok: true,
        data: [
          expect.objectContaining({
            id: project.id,
            executionResidency: "local-only",
          }),
        ],
      });

      const showRes = await instance.inject({ method: "GET", url: `/api/v1/projects/${project.id}` });
      expect(showRes.statusCode).toBe(200);
      expect(showRes.json()).toMatchObject({
        ok: true,
        data: expect.objectContaining({
          id: project.id,
          executionResidency: "local-only",
        }),
      });

      const patchRes = await instance.inject({
        method: "PATCH",
        url: `/api/v1/projects/${project.id}/execution-residency`,
        payload: { executionResidency: "prefer-cloud" },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json()).toEqual({
        ok: true,
        data: {
          projectId: project.id,
          executionResidency: "prefer-cloud",
        },
      });

      const afterRes = await instance.inject({ method: "GET", url: `/api/v1/projects/${project.id}` });
      expect(afterRes.statusCode).toBe(200);
      expect(afterRes.json()).toMatchObject({
        ok: true,
        data: expect.objectContaining({
          id: project.id,
          executionResidency: "prefer-cloud",
        }),
      });

      const listAfterSetRes = await instance.inject({ method: "GET", url: "/api/v1/projects" });
      expect(listAfterSetRes.statusCode).toBe(200);
      expect(listAfterSetRes.json()).toMatchObject({
        ok: true,
        data: [
          expect.objectContaining({
            id: project.id,
            executionResidency: "prefer-cloud",
          }),
        ],
      });

      const clearRes = await instance.inject({
        method: "PATCH",
        url: `/api/v1/projects/${project.id}/execution-residency`,
        payload: { executionResidency: null },
      });
      expect(clearRes.statusCode).toBe(200);
      expect(clearRes.json()).toEqual({
        ok: true,
        data: {
          projectId: project.id,
          executionResidency: null,
        },
      });

      const listAfterClearRes = await instance.inject({ method: "GET", url: "/api/v1/projects" });
      expect(listAfterClearRes.statusCode).toBe(200);
      const clearedEntry = (listAfterClearRes.json() as { ok: true; data: Array<Record<string, unknown>> }).data[0];
      expect(clearedEntry?.id).toBe(project.id);
      expect(clearedEntry?.executionResidency).toBeUndefined();
      expect("executionResidency" in (clearedEntry ?? {})).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // case: S-425.1
  it("validates residency payload, enforces secured-mode authorization, and returns 409 when unsupported", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kb-proj-res-auth-"));
    try {
      await mkdir(join(dir, ".kb"));
      const { project } = await registry.add(dir);

      const deniedApp = await setup({
        authEnabled: true,
        authContext: {
          type: "user",
          userId: "usr_reader",
          namespaceId: "default",
          tier: "pro",
          permissions: [PERMISSIONS.PROJECTS_READ],
          source: "browser-session",
        },
      });
      const deniedRes = await deniedApp.inject({
        method: "PATCH",
        url: `/api/v1/projects/${project.id}/execution-residency`,
        payload: { executionResidency: "local-only" },
      });
      expect(deniedRes.statusCode).toBe(403);
      expect(deniedRes.json()).toMatchObject({
        ok: false,
        error: { code: "KB_AUTH_FORBIDDEN" },
      });
      await deniedApp.close();
      app = undefined;

      const settingsAdminApp = await setup({
        authEnabled: true,
        authContext: {
          type: "user",
          userId: "usr_settings",
          namespaceId: "default",
          tier: "pro",
          permissions: [PERMISSIONS.PLATFORM_SETTINGS_WRITE],
          source: "browser-session",
        },
      });
      const badRes = await settingsAdminApp.inject({
        method: "PATCH",
        url: `/api/v1/projects/${project.id}/execution-residency`,
        payload: { executionResidency: "anywhere" },
      });
      expect(badRes.statusCode).toBe(400);
      expect(badRes.json()).toMatchObject({
        ok: false,
        error: { code: "KB_RUNTIME_INPUT_INVALID" },
      });

      const allowedRes = await settingsAdminApp.inject({
        method: "PATCH",
        url: `/api/v1/projects/${project.id}/execution-residency`,
        payload: { executionResidency: "prefer-local" },
      });
      expect(allowedRes.statusCode).toBe(200);
      expect(allowedRes.json()).toEqual({
        ok: true,
        data: { projectId: project.id, executionResidency: "prefer-local" },
      });
      await settingsAdminApp.close();
      app = undefined;

      const unsupportedRegistry: IProjectRegistry = {
        root: registry.root,
        filePath: registry.filePath,
        list: () => registry.list(),
        get: (ref) => registry.get(ref),
        getById: (id) => registry.getById(id),
        add: (p, opts) => registry.add(p, opts),
        rename: (id, name) => registry.rename(id, name),
        remove: (id) => registry.remove(id),
        touch: (ref) => registry.touch(ref),
        stateDir: (id) => registry.stateDir(id),
        findContainingPath: (cwd) => registry.findContainingPath(cwd),
      };
      const unsupportedApp = await setup({ customRegistry: unsupportedRegistry });
      const unsupportedRes = await unsupportedApp.inject({
        method: "PATCH",
        url: `/api/v1/projects/${project.id}/execution-residency`,
        payload: { executionResidency: "local-only" },
      });
      expect(unsupportedRes.statusCode).toBe(409);
      expect(unsupportedRes.json()).toMatchObject({
        ok: false,
        error: { code: "KB_CONFIG_CONFLICT" },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // case: S-425.1
  it("POST /api/v1/projects/:projectId/cloud-sync/filter blocks local-only with 409 and filters disallowed paths otherwise", async () => {
    const dirLocal = await mkdtemp(join(tmpdir(), "kb-proj-sync-local-"));
    const dirCloud = await mkdtemp(join(tmpdir(), "kb-proj-sync-cloud-"));
    try {
      await mkdir(join(dirLocal, ".kb"));
      await mkdir(join(dirCloud, ".kb"));
      const { project: localProj } = await registry.add(dirLocal, {
        executionResidency: "local-only",
      });
      const { project: cloudProj } = await registry.add(dirCloud, {
        executionResidency: "prefer-cloud",
      });

      const instance = await setup({
        authEnabled: true,
        authContext: {
          type: "user",
          userId: "usr_reader",
          namespaceId: "default",
          tier: "pro",
          permissions: [PERMISSIONS.PROJECTS_READ],
          source: "browser-session",
        },
      });

      const blockedRes = await instance.inject({
        method: "POST",
        url: `/api/v1/projects/${localProj.id}/cloud-sync/filter`,
        payload: { paths: ["project.json", ".env"] },
      });
      expect(blockedRes.statusCode).toBe(409);
      expect(blockedRes.json()).toMatchObject({
        ok: false,
        error: {
          code: "KB_CONFIG_CONFLICT",
          details: { path: `projects/${localProj.id}/executionResidency` },
        },
      });

      const allowedRes = await instance.inject({
        method: "POST",
        url: `/api/v1/projects/${cloudProj.id}/cloud-sync/filter`,
        payload: {
          paths: [
            "project.json",
            "manifests/commit/manifest.json",
            ".kb/kb.config.local.jsonc",
            ".env",
            "../secrets.json",
          ],
        },
      });
      expect(allowedRes.statusCode).toBe(200);
      expect(allowedRes.json()).toEqual({
        ok: true,
        data: {
          projectId: cloudProj.id,
          allowedPaths: ["project.json", "manifests/commit/manifest.json"],
          excludedPaths: [".kb/kb.config.local.jsonc", ".env", "../secrets.json"],
        },
      });
    } finally {
      await rm(dirLocal, { recursive: true, force: true });
      await rm(dirCloud, { recursive: true, force: true });
    }
  });
});
