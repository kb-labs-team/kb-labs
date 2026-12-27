import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PERMISSIONS } from "@kb-labs/core-contracts";
import { ActivityService } from "@kb-labs/core-platform";
import { createInMemoryDocumentDatabase } from "@kb-labs/core-platform/inmemory";
import { createProjectRegistry } from "@kb-labs/core-project-registry";
import {
  AutomationGrantsStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  RoleBindingsStore,
  RolesStore,
  UsersStore,
  createPolicyPDP,
} from "@kb-labs/gateway-auth";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import type { MarketplaceClient } from "../marketplace-client.js";
import { createPluginEnableProposalService, type PluginCatalogManifestEntry } from "../plugin-enable-proposals.js";
import { createPluginSettingsRoutes } from "../plugin-settings-routes.js";
import { createPluginsRoutes } from "../plugins-routes.js";
import type { ManagerSnapshot, ProjectRuntimeManager } from "../project-runtime/manager.js";
import { buildHostPrincipalFromRequest, createProjectsRoutes } from "../projects-routes.js";

const TENANT_ID = "tenant-local-admin-audit";
const EMPTY_SNAPSHOT: ManagerSnapshot = { limit: 4, active: 0, runtimes: [] };

const sampleManifest: PluginCatalogManifestEntry = {
  pluginId: "@kb-labs/commit",
  manifest: {
    id: "@kb-labs/commit",
    version: "1.0.0",
    display: { name: "Commit" },
  },
};

function stubManager(): ProjectRuntimeManager {
  return {
    status: () => EMPTY_SNAPSHOT,
    startProject: vi.fn(async () => undefined),
    restartProject: vi.fn(async () => undefined),
  } as unknown as ProjectRuntimeManager;
}

function stubMarketplace(): MarketplaceClient {
  return {
    listPackages: vi.fn().mockResolvedValue({
      entries: [
        {
          id: "@kb-labs/commit",
          version: "1.0.0",
          source: "local",
          primaryKind: "plugin",
          provides: ["plugin"],
          enabled: false,
          scope: "project",
        },
      ],
      total: 1,
    }),
    setEnabled: vi.fn().mockResolvedValue(undefined),
    installPackages: vi.fn().mockResolvedValue({ installed: [] }),
    installRegistryPackage: vi.fn().mockResolvedValue({ installed: [] }),
    updatePackages: vi.fn().mockResolvedValue({ installed: [] }),
    uninstallPackages: vi.fn().mockResolvedValue(undefined),
  } as unknown as MarketplaceClient;
}

describe("Zero-legacy local-admin attribution guards in Host routes", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("buildHostPrincipalFromRequest only grants kind='local' to un-tokenized machine local-admin in namespace 'local'", () => {
    const reqWithAuth = (authContext: AuthContext) =>
      ({ authContext } as unknown as FastifyRequest);

    expect(
      buildHostPrincipalFromRequest(
        reqWithAuth({
          type: "machine",
          userId: "local-admin",
          namespaceId: TENANT_ID,
          tier: "pro",
          permissions: ["*"],
        }),
        TENANT_ID,
      ),
    ).toMatchObject({ kind: "machine", machineId: "local-admin", tenantId: TENANT_ID });

    expect(
      buildHostPrincipalFromRequest(
        reqWithAuth({
          type: "machine",
          userId: "local-admin",
          namespaceId: "local",
          tokenId: "tok-machine-1",
          tier: "enterprise",
          permissions: ["*"],
        }),
        "local",
      ),
    ).toMatchObject({ kind: "machine", machineId: "local-admin", tokenId: "tok-machine-1" });

    expect(
      buildHostPrincipalFromRequest(
        reqWithAuth({
          type: "user",
          userId: "local-admin",
          source: "browser-session",
          namespaceId: TENANT_ID,
          tier: "pro",
          permissions: ["*"],
        }),
        TENANT_ID,
      ),
    ).toMatchObject({ kind: "human", userId: "local-admin", tenantId: TENANT_ID });

    expect(
      buildHostPrincipalFromRequest(
        reqWithAuth({
          type: "machine",
          userId: "local-admin",
          namespaceId: "local",
          tier: "enterprise",
          permissions: ["*"],
        }),
        "local",
      ),
    ).toMatchObject({ kind: "local", principalId: "local-admin", tenantId: "local" });
  });

  it("POST /api/v1/plugins/propose-enable records pat:<tokenId>:<userId> instead of local-admin or bare userId", async () => {
    const kbHome = await mkdtemp(join(tmpdir(), "kb-host-pat-prop-"));
    const projectDir = await realpath(await mkdtemp(join(tmpdir(), "kb-pat-prop-proj-")));
    await mkdir(join(projectDir, ".kb"));
    const registry = createProjectRegistry({ root: kbHome });
    const { project } = await registry.add(projectDir);
    const docs = createInMemoryDocumentDatabase();
    const activity = new ActivityService(docs);
    const marketplace = stubMarketplace();
    const proposalService = createPluginEnableProposalService({
      activity,
      marketplace,
      authEnabled: true,
      getCatalogManifests: () => [sampleManifest],
    });
    const proposeSpy = vi.spyOn(proposalService, "proposePluginEnable");

    const app: FastifyInstance = Fastify();
    app.addHook("onRequest", async (request) => {
      (request as FastifyRequest & { authContext?: AuthContext }).authContext = {
        type: "user",
        source: "api-token",
        userId: "usr-pat-owner",
        tokenId: "pat-enable-42",
        namespaceId: TENANT_ID,
        tier: "pro",
        permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ],
      };
    });
    await app.register(
      createPluginsRoutes({
        registry,
        marketplace,
        activity,
        authEnabled: true,
        proposalService,
        getRbac: () => ({ getCatalogManifests: () => [sampleManifest], bootstrapTenantId: TENANT_ID }),
      }),
    );
    await app.ready();
    cleanups.push(async () => {
      proposeSpy.mockRestore();
      await app.close();
      await rm(kbHome, { recursive: true, force: true });
      await rm(projectDir, { recursive: true, force: true });
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/plugins/propose-enable",
      payload: { projectId: project.id, packageId: "@kb-labs/commit" },
    });
    expect(res.statusCode).toBe(201);
    expect(proposeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedByActorId: "pat:pat-enable-42:usr-pat-owner",
      }),
    );
  });

  it("fails closed with 401 KB_AUTH_REQUIRED when authEnabled=true and identity is missing despite pdp being configured", async () => {
    const kbHome = await mkdtemp(join(tmpdir(), "kb-host-unauth-"));
    const projectDir = await realpath(await mkdtemp(join(tmpdir(), "kb-unauth-proj-")));
    await mkdir(join(projectDir, ".kb"));
    const registry = createProjectRegistry({ root: kbHome });
    const { project } = await registry.add(projectDir);
    const docs = createInMemoryDocumentDatabase();
    const users = new UsersStore(docs);
    const roles = new RolesStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const automationGrants = new AutomationGrantsStore(docs, { policyRevisions });
    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
    });
    const marketplace = stubMarketplace();

    const app: FastifyInstance = Fastify();
    await app.register(
      createProjectsRoutes({
        registry,
        manager: stubManager(),
        authEnabled: true,
        getRbac: () => ({
          pdp,
          docs,
          users,
          roles,
          roleBindings,
          projectMemberships,
          automationGrants,
          policyRevisions,
          bootstrapTenantId: TENANT_ID,
        }),
      }),
    );
    await app.register(
      createPluginsRoutes({
        registry,
        marketplace,
        authEnabled: true,
        getRbac: () => ({ pdp, bootstrapTenantId: TENANT_ID }),
      }),
    );
    await app.register(
      createPluginSettingsRoutes({
        registry,
        authEnabled: true,
        getManifests: () => [],
        getRbac: () => ({ pdp, bootstrapTenantId: TENANT_ID }),
      }),
    );
    await app.ready();
    cleanups.push(async () => {
      await app.close();
      await rm(kbHome, { recursive: true, force: true });
      await rm(projectDir, { recursive: true, force: true });
    });

    const membersRes = await app.inject({
      method: "GET",
      url: `/api/v1/projects/${project.id}/members`,
    });
    expect(membersRes.statusCode).toBe(401);
    expect(membersRes.json().error.code).toBe("KB_AUTH_REQUIRED");

    const grantsRes = await app.inject({
      method: "GET",
      url: `/api/v1/projects/${project.id}/automations/grants`,
    });
    expect(grantsRes.statusCode).toBe(401);
    expect(grantsRes.json().error.code).toBe("KB_AUTH_REQUIRED");

    const pluginsRes = await app.inject({
      method: "GET",
      url: `/api/v1/plugins?projectId=${encodeURIComponent(project.id)}`,
    });
    expect(pluginsRes.statusCode).toBe(401);
    expect(pluginsRes.json().error.code).toBe("KB_AUTH_REQUIRED");

    const settingsRes = await app.inject({
      method: "GET",
      url: `/api/v1/plugins/settings?projectId=${encodeURIComponent(project.id)}&pluginId=${encodeURIComponent("@kb-labs/commit")}&scope=project`,
    });
    expect(settingsRes.statusCode).toBe(401);
    expect(settingsRes.json().error.code).toBe("KB_AUTH_REQUIRED");
  });
});
