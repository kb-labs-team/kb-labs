import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { PERMISSIONS } from "@kb-labs/core-contracts";
import { createInMemoryDocumentDatabase } from "@kb-labs/core-platform/inmemory";
import { createProjectRegistry } from "@kb-labs/core-project-registry";
import {
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  RoleBindingsStore,
  RolesStore,
  UsersStore,
} from "@kb-labs/gateway-auth";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import { createProjectsRoutes, type HostRbacDeps } from "../projects-routes.js";
import type { ProjectRuntimeManager } from "../project-runtime/manager.js";
import { verifyTenantProjectOwnership } from "../project-ownership.js";

const PROJECT_ID = "prj_0123456789abcdef";
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("verifyTenantProjectOwnership (S-508.4)", () => {
  it("rejects unknown projects and blank identifiers", async () => {
    const base = {
      authEnabled: true,
      multiTenantHost: true,
      bootstrapTenantId: "tenant-a",
      getProjectById: async () => null,
      getProjectAccess: async () => ({ deleted: false }),
    };
    expect(await verifyTenantProjectOwnership(base, "tenant-a", PROJECT_ID)).toBe(false);
    expect(await verifyTenantProjectOwnership(base, "", PROJECT_ID)).toBe(false);
    expect(await verifyTenantProjectOwnership(base, "tenant-a", "")).toBe(false);
  });

  it("enforces local mode ownership and deletion checks", async () => {
    const base = {
      authEnabled: false,
      multiTenantHost: false,
      getProjectById: async () => ({ project: { id: PROJECT_ID } }),
    };
    expect(await verifyTenantProjectOwnership(base, "local", PROJECT_ID)).toBe(true);
    expect(await verifyTenantProjectOwnership(base, "tenant-a", PROJECT_ID)).toBe(false);
    expect(
      await verifyTenantProjectOwnership(
        { ...base, getProjectAccess: async () => ({ deleted: true }) },
        "local",
        PROJECT_ID,
      ),
    ).toBe(false);
    expect(
      await verifyTenantProjectOwnership(
        { ...base, getProjectById: async () => ({ project: { id: PROJECT_ID, tenantId: "tenant-a" } }) },
        "local",
        PROJECT_ID,
      ),
    ).toBe(false);
  });

  it("binds single-tenant secured projects strictly to bootstrapTenantId and fails closed without store", async () => {
    const base = {
      authEnabled: true,
      multiTenantHost: false,
      bootstrapTenantId: "tenant-main",
      getProjectById: async () => ({ project: { id: PROJECT_ID } }),
      getProjectAccess: async () => null,
    };
    // Existing single-tenant registry record without per-project access doc is permitted for bootstrapTenantId.
    expect(await verifyTenantProjectOwnership(base, "tenant-main", PROJECT_ID)).toBe(true);
    expect(
      await verifyTenantProjectOwnership(
        { ...base, getProjectAccess: async () => ({ deleted: false }) },
        "tenant-main",
        PROJECT_ID,
      ),
    ).toBe(true);
    // Deleted project is rejected.
    expect(
      await verifyTenantProjectOwnership(
        { ...base, getProjectAccess: async () => ({ deleted: true }) },
        "tenant-main",
        PROJECT_ID,
      ),
    ).toBe(false);
    // Foreign tenant is rejected.
    expect(await verifyTenantProjectOwnership(base, "tenant-foreign", PROJECT_ID)).toBe(false);
    // Missing bootstrapTenantId fails closed.
    expect(await verifyTenantProjectOwnership({ ...base, bootstrapTenantId: undefined }, "tenant-main", PROJECT_ID)).toBe(false);
    // Missing membership store fails closed.
    expect(await verifyTenantProjectOwnership({ ...base, getProjectAccess: undefined }, "tenant-main", PROJECT_ID)).toBe(false);
  });

  it("requires affirmative ownership in multi-tenant secured mode", async () => {
    const base = {
      authEnabled: true,
      multiTenantHost: true,
      bootstrapTenantId: "tenant-a",
      getProjectById: async () => ({ project: { id: PROJECT_ID } }),
    };
    // Missing access doc MUST fail closed in multi-tenant mode.
    expect(
      await verifyTenantProjectOwnership({ ...base, getProjectAccess: async () => null }, "tenant-a", PROJECT_ID),
    ).toBe(false);
    // Missing membership store fails closed.
    expect(await verifyTenantProjectOwnership(base, "tenant-a", PROJECT_ID)).toBe(false);
    // Affirmative access record passes.
    expect(
      await verifyTenantProjectOwnership(
        { ...base, getProjectAccess: async (tId) => (tId === "tenant-a" ? { deleted: false } : null) },
        "tenant-a",
        PROJECT_ID,
      ),
    ).toBe(true);
    // Foreign tenant fails.
    expect(
      await verifyTenantProjectOwnership(
        { ...base, getProjectAccess: async (tId) => (tId === "tenant-a" ? { deleted: false } : null) },
        "tenant-b",
        PROJECT_ID,
      ),
    ).toBe(false);
    // Deleted access record fails even when explicit tenant matches.
    expect(
      await verifyTenantProjectOwnership(
        {
          ...base,
          getProjectById: async () => ({ project: { id: PROJECT_ID, tenantId: "tenant-a" } }),
          getProjectAccess: async () => ({ deleted: true }),
        },
        "tenant-a",
        PROJECT_ID,
      ),
    ).toBe(false);
    // Explicit project.tenantId match passes when not deleted.
    expect(
      await verifyTenantProjectOwnership(
        {
          ...base,
          getProjectById: async () => ({ project: { id: PROJECT_ID, tenantId: "tenant-a" } }),
          getProjectAccess: async () => null,
        },
        "tenant-a",
        PROJECT_ID,
      ),
    ).toBe(true);
    // Explicit project.tenantId mismatch fails even if access record exists.
    expect(
      await verifyTenantProjectOwnership(
        {
          ...base,
          getProjectById: async () => ({ project: { id: PROJECT_ID, tenantId: "tenant-a" } }),
          getProjectAccess: async () => ({ deleted: false }),
        },
        "tenant-b",
        PROJECT_ID,
      ),
    ).toBe(false);
  });

  it("provisions authoritative ownership on POST /api/v1/projects with default visibility so multi-tenant ownership passes for the registering tenant and denies foreign tenants", async () => {
    const platformRoot = await mkdtemp(path.join(os.tmpdir(), "kb-mt-own-plat-"));
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "kb-mt-own-proj-"));
    tempDirs.push(platformRoot, projectDir);
    await mkdir(path.join(projectDir, ".kb"), { recursive: true });

    const docs = createInMemoryDocumentDatabase();
    const policyRevisions = new PolicyRevisionsStore(docs);
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const roles = new RolesStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
    const users = new UsersStore(docs);
    const registry = createProjectRegistry({ root: platformRoot });
    const manager = {
      status: () => ({ runtimes: [] }),
    } as unknown as ProjectRuntimeManager;

    const rbac: HostRbacDeps = {
      pdp: {
        authorize: async () => ({ allow: true }),
        clearCaches: () => {},
      } as unknown as HostRbacDeps["pdp"],
      docs,
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      bootstrapTenantId: "tenant-a",
    };

    let activeTenant = "tenant-a";
    const app = Fastify();
    app.addHook("onRequest", async (request) => {
      (request as typeof request & { authContext?: AuthContext }).authContext = {
        type: "user",
        source: "browser-session",
        namespaceId: activeTenant,
        tier: "pro",
        userId: activeTenant === "tenant-a" ? "usr_owner" : "usr_foreign",
        permissions: [PERMISSIONS.PROJECTS_WRITE, PERMISSIONS.PROJECTS_READ],
      };
    });
    await app.register(createProjectsRoutes({ registry, manager, authEnabled: true, multiTenantHost: true, getRbac: () => rbac }));
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        payload: { path: projectDir, name: "mt-demo" },
      });
      expect(res.statusCode, res.body).toBe(201);
      const registeredId = (res.json() as { data: { id: string } }).data.id;
      const accessDoc = await projectMemberships.getProjectAccess("tenant-a", registeredId);
      expect(accessDoc).not.toBeNull();
      expect(accessDoc?.visibility).toBe("organization");

      const ownCtx = {
        authEnabled: true,
        multiTenantHost: true,
        bootstrapTenantId: "tenant-a",
        getProjectById: async (id: string) => {
          try {
            return await registry.getById(id);
          } catch {
            return null;
          }
        },
        getProjectAccess: (tId: string, pId: string) => projectMemberships.getProjectAccess(tId, pId),
      };
      expect(await verifyTenantProjectOwnership(ownCtx, "tenant-a", registeredId)).toBe(true);
      expect(await verifyTenantProjectOwnership(ownCtx, "tenant-b", registeredId)).toBe(false);

      // Owner tightens visibility to private; repeated registration MUST preserve it.
      await projectMemberships.setProjectVisibility("tenant-a", registeredId, "private");
      const repeatOwner = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        payload: { path: projectDir, name: "mt-demo" },
      });
      expect(repeatOwner.statusCode, repeatOwner.body).toBe(200);
      expect((repeatOwner.json() as { data: { alreadyExisted: boolean } }).data.alreadyExisted).toBe(true);
      expect((await projectMemberships.getProjectAccess("tenant-a", registeredId))?.visibility).toBe("private");

      // Foreign tenant attempting to re-register existing path (same name OR different name)
      // MUST be denied (403 ownership mismatch or 409 already registered) with NO ownership created.
      activeTenant = "tenant-b";
      const repeatForeignSameName = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        payload: { path: projectDir, name: "mt-demo" },
      });
      expect(repeatForeignSameName.statusCode, repeatForeignSameName.body).toBe(403);
      const repeatForeign = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        payload: { path: projectDir, name: "mt-demo-hijack" },
      });
      expect([403, 409]).toContain(repeatForeign.statusCode);
      expect(await projectMemberships.getProjectAccess("tenant-b", registeredId)).toBeNull();
      expect(await verifyTenantProjectOwnership(ownCtx, "tenant-b", registeredId)).toBe(false);

      // POST /api/v1/projects/create provisions default ownership for the creating tenant only.
      activeTenant = "tenant-a";
      const parentDir = await mkdtemp(path.join(os.tmpdir(), "kb-mt-own-parent-"));
      tempDirs.push(parentDir);
      const createRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects/create",
        payload: { parentPath: parentDir, folderName: "mt-created", name: "mt-created" },
      });
      expect(createRes.statusCode, createRes.body).toBe(201);
      const createdId = (createRes.json() as { data: { id: string } }).data.id;
      expect((await projectMemberships.getProjectAccess("tenant-a", createdId))?.visibility).toBe("organization");
      expect(await verifyTenantProjectOwnership(ownCtx, "tenant-a", createdId)).toBe(true);
      expect(await verifyTenantProjectOwnership(ownCtx, "tenant-b", createdId)).toBe(false);

      // Reverse-order multi-tenant bypass regression:
      // non-bootstrap tenant-b registers a path first, then bootstrapTenantId (tenant-a)
      // attempts to register the same path -> MUST return 403 and create NO access doc for tenant-a.
      const reverseProjectDir = await mkdtemp(path.join(os.tmpdir(), "kb-mt-own-reverse-"));
      tempDirs.push(reverseProjectDir);
      await mkdir(path.join(reverseProjectDir, ".kb"), { recursive: true });
      activeTenant = "tenant-b";
      const regByB = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        payload: { path: reverseProjectDir, name: "mt-reverse" },
      });
      expect(regByB.statusCode, regByB.body).toBe(201);
      const reverseId = (regByB.json() as { data: { id: string } }).data.id;
      expect(await verifyTenantProjectOwnership(ownCtx, "tenant-b", reverseId)).toBe(true);
      expect(await verifyTenantProjectOwnership(ownCtx, "tenant-a", reverseId)).toBe(false);

      activeTenant = "tenant-a";
      const hijackByBootstrap = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        payload: { path: reverseProjectDir, name: "mt-reverse" },
      });
      expect(hijackByBootstrap.statusCode, hijackByBootstrap.body).toBe(403);
      expect(hijackByBootstrap.json()).toMatchObject({
        ok: false,
        error: { code: "KB_AUTH_FORBIDDEN" },
      });
      expect(await projectMemberships.getProjectAccess("tenant-a", reverseId)).toBeNull();
      expect(await verifyTenantProjectOwnership(ownCtx, "tenant-a", reverseId)).toBe(false);

      // Delete + re-register sticky deleted:true regression:
      // DELETE marks { deleted: true } (ownership false), re-registering restores deleted:false.
      const delRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/projects/${registeredId}`,
      });
      expect(delRes.statusCode, delRes.body).toBe(200);
      expect((await projectMemberships.getProjectAccess("tenant-a", registeredId))?.deleted).toBe(true);
      expect(await verifyTenantProjectOwnership(ownCtx, "tenant-a", registeredId)).toBe(false);

      const reregRes = await app.inject({
        method: "POST",
        url: "/api/v1/projects",
        payload: { path: projectDir, name: "mt-demo" },
      });
      expect(reregRes.statusCode, reregRes.body).toBe(201);
      const reregId = (reregRes.json() as { data: { id: string } }).data.id;
      expect(reregId).toBe(registeredId);
      expect((await projectMemberships.getProjectAccess("tenant-a", registeredId))?.deleted).toBe(false);
      expect(await verifyTenantProjectOwnership(ownCtx, "tenant-a", registeredId)).toBe(true);
    } finally {
      await app.close();
    }
  });
});
