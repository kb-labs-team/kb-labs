import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PERMISSIONS,
  type AuthenticatedPrincipal,
} from "@kb-labs/core-contracts";
import { createInMemoryDocumentDatabase } from "@kb-labs/core-platform/inmemory";
import { createProjectRegistry, type IProjectRegistry } from "@kb-labs/core-project-registry";
import {
  AuthProviderInstancesStore,
  AutomationGrantsStore,
  BUILTIN_ROLE_IDS,
  IdpGroupMappingsStore,
  MembershipsStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  RbacPluginCatalogStore,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  UserIdentitiesStore,
  UsersStore,
  createPolicyPDP,
} from "@kb-labs/gateway-auth";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import type { MarketplaceClient } from "../marketplace-client.js";
import { createPluginsRoutes } from "../plugins-routes.js";
import type { ManagerSnapshot, ProjectRuntimeManager } from "../project-runtime/manager.js";
import { createProjectsRoutes, type HostRbacDeps } from "../projects-routes.js";

const TENANT_ID = "tenant-host-rbac";
const EMPTY_SNAPSHOT: ManagerSnapshot = { limit: 4, active: 0, runtimes: [] };

function stubManager(snapshot: ManagerSnapshot = EMPTY_SNAPSHOT): ProjectRuntimeManager {
  return {
    status: () => snapshot,
    startProject: vi.fn(async () => undefined),
    restartProject: vi.fn(async () => undefined),
  } as unknown as ProjectRuntimeManager;
}

function stubMarketplace(overrides: Partial<MarketplaceClient> = {}): MarketplaceClient {
  return {
    listPackages: vi.fn().mockResolvedValue({ entries: [], total: 0 }),
    setEnabled: vi.fn().mockResolvedValue(undefined),
    installPackages: vi.fn().mockResolvedValue({ installed: [] }),
    installRegistryPackage: vi
      .fn()
      .mockResolvedValue({ installed: [], warnings: [], scope: "project" }),
    uninstallPackages: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as MarketplaceClient;
}

describe("ADR-0063 Host projects, project access, automation grants, and plugins RBAC", () => {
  let kbHome: string;
  let registry: IProjectRegistry;
  let alphaDir: string;
  let betaDir: string;
  let projectAlphaId: string;
  let projectBetaId: string;
  let rbac: HostRbacDeps;
  let idpGroupMappings: IdpGroupMappingsStore;
  let userIdentities: UserIdentitiesStore;
  let ownerUserId: string;
  let projectAdminUserId: string;
  let aliceUserId: string;
  let bobUserId: string;
  let currentPrincipal: AuthenticatedPrincipal;
  let currentAuthContext: AuthContext;
  let app: FastifyInstance | undefined;
  let marketplace: MarketplaceClient;

  beforeEach(async () => {
    kbHome = await mkdtemp(join(tmpdir(), "kb-host-adr0062-"));
    registry = createProjectRegistry({ root: kbHome });
    alphaDir = await realpath(await mkdtemp(join(tmpdir(), "kb-proj-alpha-")));
    betaDir = await realpath(await mkdtemp(join(tmpdir(), "kb-proj-beta-")));
    await mkdir(join(alphaDir, ".kb"));
    await mkdir(join(betaDir, ".kb"));
    projectAlphaId = (await registry.add(alphaDir, { name: "project-alpha" })).project.id;
    projectBetaId = (await registry.add(betaDir, { name: "project-beta" })).project.id;

    const docs = createInMemoryDocumentDatabase();
    const policyRevisions = new PolicyRevisionsStore(docs);
    const securityAudit = new SecurityAuditStore(docs);
    const users = new UsersStore(docs);
    const memberships = new MembershipsStore(docs);
    const roles = new RolesStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, {
      policyRevisions,
      legacyMemberships: memberships,
    });
    idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
    const authProviderInstances = new AuthProviderInstancesStore(docs);
    userIdentities = new UserIdentitiesStore(docs);
    const automationGrants = new AutomationGrantsStore(docs, { policyRevisions });
    const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });

    await policyRevisions.initializeForNewTenant(TENANT_ID);
    await roles.ensureBuiltInRoles(TENANT_ID);
    await authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: "okta",
      providerNamespaceId: "ns-okta",
      adapterPackageId: "@kb-labs/gateway-auth/oidc",
      issuerOrDirectoryId: "https://okta.example.test",
    });
    await rbacPluginCatalog.syncInstalledPlugins(TENANT_ID, [
      {
        pluginId: "@acme/release-pro",
        title: "Release Pro",
        version: "1.0.0",
        rbacPermissions: [
          { id: "deploy", title: "Deploy Release", defaultGrant: "none" },
          { id: "approve", title: "Approve Release", defaultGrant: "none" },
        ],
      },
    ]);

    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      idpGroupMappings,
      authProviderInstances,
      userIdentities,
      automationGrants,
      pluginCatalog: rbacPluginCatalog,
      localMode: false,
    });

    rbac = {
      pdp,
      docs,
      users,
      roles,
      roleBindings,
      projectMemberships,
      automationGrants,
      rbacPluginCatalog,
      policyRevisions,
      securityAudit,
      bootstrapTenantId: TENANT_ID,
    };

    const owner = await users.create({
      userId: "usr-owner",
      tenantId: TENANT_ID,
      email: "owner@corp.test",
      status: "active",
      isOwner: true,
    });
    ownerUserId = owner.userId;
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: "organization",
      userId: ownerUserId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: "system",
      originRef: "bootstrap",
      grantedBy: "system",
    });

    const projAdmin = await users.create({
      userId: "usr-padmin",
      tenantId: TENANT_ID,
      email: "padmin@corp.test",
      status: "active",
    });
    projectAdminUserId = projAdmin.userId;
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: "organization",
      userId: projectAdminUserId,
      roleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
      originType: "manual",
      grantedBy: ownerUserId,
    });
    await projectMemberships.setMembership({
      tenantId: TENANT_ID,
      projectId: projectAlphaId,
      userId: projectAdminUserId,
      mode: "explicit",
      updatedBy: ownerUserId,
    });
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: "project",
      projectId: projectAlphaId,
      userId: projectAdminUserId,
      roleId: BUILTIN_ROLE_IDS.PROJECT_ADMIN,
      originType: "manual",
      grantedBy: ownerUserId,
    });

    const alice = await users.create({
      userId: "usr-alice",
      tenantId: TENANT_ID,
      email: "alice@corp.test",
      status: "active",
    });
    aliceUserId = alice.userId;
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: "organization",
      userId: aliceUserId,
      roleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
      originType: "manual",
      grantedBy: ownerUserId,
    });

    const bob = await users.create({
      userId: "usr-bob",
      tenantId: TENANT_ID,
      email: "bob@corp.test",
      status: "active",
    });
    bobUserId = bob.userId;
    // Contractor bob has NO org-member role, so he cannot inherit organization projects.

    marketplace = stubMarketplace();
    currentPrincipal = {
      kind: "human",
      userId: ownerUserId,
      tenantId: TENANT_ID,
      source: "browser-session",
      assurance: "owner-reauthenticated",
      isOwner: true,
    };
    currentAuthContext = {
      type: "user",
      source: "browser-session",
      assurance: "owner-reauthenticated",
      userId: ownerUserId,
      namespaceId: TENANT_ID,
      tier: "pro",
      permissions: ["*"],
    };

    app = Fastify();
    app.addHook("onRequest", async (request) => {
      const req = request as typeof request & {
        principal?: AuthenticatedPrincipal;
        authContext?: AuthContext;
      };
      req.principal = currentPrincipal;
      req.authContext = currentAuthContext;
    });
    await app.register(
      createProjectsRoutes({
        registry,
        manager: stubManager(),
        authEnabled: true,
        getRbac: () => rbac,
      }),
    );
    await app.register(
      createPluginsRoutes({
        registry,
        marketplace,
        authEnabled: true,
        getRbac: () => ({
          pdp: rbac.pdp,
          rbacPluginCatalog: rbac.rbacPluginCatalog,
          bootstrapTenantId: TENANT_ID,
        }),
      }),
    );
    await app.ready();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await rm(kbHome, { recursive: true, force: true });
    await rm(alphaDir, { recursive: true, force: true });
    await rm(betaDir, { recursive: true, force: true });
  });

  const actAsBrowserUser = (
    userId: string,
    assurance: "browser-operator" | "owner-reauthenticated" = "browser-operator",
  ) => {
    currentPrincipal = {
      kind: "human",
      userId,
      tenantId: TENANT_ID,
      source: "browser-session",
      assurance,
      isOwner: userId === ownerUserId,
    };
    currentAuthContext = {
      type: "user",
      source: "browser-session",
      assurance,
      userId,
      namespaceId: TENANT_ID,
      tier: "pro",
      permissions: [],
    };
  };

  // Covers S-401.2, S-401.3, S-401.5, S-401.7
  it("filters private projects and enforces authoritative exclusion over IdP-synced project-admin until inheritance is restored", async () => {
    // Switch project-beta to private
    actAsBrowserUser(ownerUserId, "owner-reauthenticated");
    const privRes = await app!.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectBetaId}/access`,
      payload: { visibility: "private" },
    });
    expect(privRes.statusCode).toBe(200);
    expect(privRes.json().data.visibility).toBe("private");

    // Org member Alice sees project-alpha (organization) but NOT project-beta (private)
    actAsBrowserUser(aliceUserId);
    const aliceList1 = await app!.inject({ method: "GET", url: "/api/v1/projects" });
    expect(aliceList1.statusCode).toBe(200);
    expect(aliceList1.json().data.map((p: { id: string }) => p.id)).toEqual([projectAlphaId]);

    // Direct GET on private project-beta is denied with 403 KB_AUTH_FORBIDDEN
    const aliceGetBeta = await app!.inject({
      method: "GET",
      url: `/api/v1/projects/${projectBetaId}`,
    });
    expect(aliceGetBeta.statusCode).toBe(403);
    expect(aliceGetBeta.json().error.code).toBe("KB_AUTH_FORBIDDEN");

    // Grant contractor Bob explicit viewer access on private project-beta
    actAsBrowserUser(ownerUserId, "owner-reauthenticated");
    const grantBob = await app!.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectBetaId}/access`,
      payload: {
        userId: "bob@corp.test",
        mode: "explicit",
        roleIds: ["viewer"],
        blockIdpSync: false,
      },
    });
    expect(grantBob.statusCode).toBe(200);

    actAsBrowserUser(bobUserId);
    const bobList = await app!.inject({ method: "GET", url: "/api/v1/projects" });
    expect(bobList.json().data.map((p: { id: string }) => p.id)).toEqual([projectBetaId]);

    // Simulate active IdP group mapping granting Alice project-admin on project-alpha (S-401.7)
    const mapping = await idpGroupMappings.createMapping({
      tenantId: TENANT_ID,
      providerNamespaceId: "ns-okta",
      externalGroupId: "eng-leads",
      scopeType: "project",
      projectId: projectAlphaId,
      roleId: BUILTIN_ROLE_IDS.PROJECT_ADMIN,
      requireFreshClaims: false,
      updatedBy: ownerUserId,
    });
    await rbac.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: "project",
      projectId: projectAlphaId,
      userId: aliceUserId,
      roleId: BUILTIN_ROLE_IDS.PROJECT_ADMIN,
      originType: "idp-sync",
      originRef: mapping.mappingId,
      grantedBy: "idp",
    });

    // Exclude Alice from project-alpha -> sets mode='explicit', roleIds=[], blockIdpSync=true
    actAsBrowserUser(projectAdminUserId);
    const excludeRes = await app!.inject({
      method: "POST",
      url: `/api/v1/projects/${projectAlphaId}/access/members/${aliceUserId}/exclude`,
      payload: {},
    });
    expect(excludeRes.statusCode).toBe(200);

    // Alice now sees ZERO projects even with active IdP project-admin binding!
    actAsBrowserUser(aliceUserId);
    const aliceExcludedList = await app!.inject({ method: "GET", url: "/api/v1/projects" });
    expect(aliceExcludedList.json().data).toEqual([]);
    const aliceDirectAlpha = await app!.inject({
      method: "GET",
      url: `/api/v1/projects/${projectAlphaId}`,
    });
    expect(aliceDirectAlpha.statusCode).toBe(403);

    // Restore inheritance -> Alice regains access immediately
    actAsBrowserUser(projectAdminUserId);
    const restoreRes = await app!.inject({
      method: "POST",
      url: `/api/v1/projects/${projectAlphaId}/access/members/${aliceUserId}/restore-inheritance`,
      payload: {},
    });
    expect(restoreRes.statusCode).toBe(200);

    actAsBrowserUser(aliceUserId);
    const aliceRestoredList = await app!.inject({ method: "GET", url: "/api/v1/projects" });
    expect(aliceRestoredList.json().data.map((p: { id: string }) => p.id)).toEqual([
      projectAlphaId,
    ]);
  });

  // Covers S-400.1, S-400.2, S-400.4, S-400.9, S-400.11
  it("enforces Owner protection, browser-operator assurance, and Effective-Diff Privilege Ceiling on project access and automation grants", async () => {
    // Create a custom project role with `plugin:@acme/release-pro:deploy` which projectAdminUserId does NOT hold
    const deployPerm = "plugin:@acme/release-pro:deploy";
    const accessPerm = "plugin:@acme/release-pro:access";
    const releaseLeadRole = await rbac.roles.createRole({
      tenantId: TENANT_ID,
      slug: "release-lead",
      title: "Release Lead",
      scope: "project",
      permissions: [PERMISSIONS.PROJECTS_READ, accessPerm, deployPerm],
    });

    // 1. CLI human-session (non-browser-operator) is rejected on project IAM mutation (S-400.4)
    currentPrincipal = {
      kind: "human",
      userId: projectAdminUserId,
      tenantId: TENANT_ID,
      source: "cli-session",
      assurance: "human-session",
    };
    const cliAttempt = await app!.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectAlphaId}/access`,
      payload: { userId: aliceUserId, mode: "explicit", roleIds: ["viewer"] },
    });
    expect(cliAttempt.statusCode).toBe(403);
    expect(cliAttempt.json().error.code).toBe("KB_AUTH_FORBIDDEN");

    // 2. Delegated Project Admin cannot exclude or alter root Owner (S-400.1 -> 409 KB_AUTH_OWNER_PROTECTED)
    actAsBrowserUser(projectAdminUserId);
    const excludeOwner = await app!.inject({
      method: "POST",
      url: `/api/v1/projects/${projectAlphaId}/access/members/${ownerUserId}/exclude`,
      payload: {},
    });
    expect(excludeOwner.statusCode).toBe(409);
    expect(excludeOwner.json().error.code).toBe("KB_AUTH_OWNER_PROTECTED");

    // 3. Delegated Project Admin cannot grant `release-lead` containing `deployPerm` they lack (S-400.2 -> 403 KB_AUTH_PRIVILEGE_ESCALATION)
    const escalateRole = await app!.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectAlphaId}/access`,
      payload: {
        userId: aliceUserId,
        mode: "explicit",
        roleIds: [releaseLeadRole.roleId],
      },
    });
    expect(escalateRole.statusCode).toBe(403);
    expect(escalateRole.json().error.code).toBe("KB_AUTH_PRIVILEGE_ESCALATION");

    // 4. If Alice holds `releaseLeadRole` via IdP sync, Project Admin lacking `deployPerm` cannot exclude Alice to strip it (S-400.9)
    const idpMap = await idpGroupMappings.createMapping({
      tenantId: TENANT_ID,
      providerNamespaceId: "ns-okta",
      externalGroupId: "release-leads",
      scopeType: "project",
      projectId: projectAlphaId,
      roleId: releaseLeadRole.roleId,
      requireFreshClaims: false,
      updatedBy: ownerUserId,
    });
    await userIdentities.create({
      tenantId: TENANT_ID,
      userId: aliceUserId,
      providerNamespaceId: "ns-okta",
      providerId: "okta",
      externalId: "ext-alice",
      externalEmail: "alice@corp.test",
      lastAuthoritativeGroupsAt: Date.now(),
    });
    await rbac.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: "project",
      projectId: projectAlphaId,
      userId: aliceUserId,
      roleId: releaseLeadRole.roleId,
      originType: "idp-sync",
      originRef: idpMap.mappingId,
      grantedBy: "idp",
    });
    rbac.pdp.clearCaches();

    const excludeHigherIdpPeer = await app!.inject({
      method: "POST",
      url: `/api/v1/projects/${projectAlphaId}/access/members/${aliceUserId}/exclude`,
      payload: {},
    });
    expect(excludeHigherIdpPeer.statusCode).toBe(403);
    expect(excludeHigherIdpPeer.json().error.code).toBe("KB_AUTH_PRIVILEGE_ESCALATION");

    // 5. Delegated Project Admin cannot configure an AutomationGrant containing `deployPerm` (S-400.11)
    const escalateAuto = await app!.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectAlphaId}/automations/grants`,
      payload: {
        automationId: "nightly-release",
        trigger: "cron",
        allowedPluginIds: ["@acme/release-pro"],
        allowedPermissions: [deployPerm],
      },
    });
    expect(escalateAuto.statusCode).toBe(403);
    expect(escalateAuto.json().error.code).toBe("KB_AUTH_PRIVILEGE_ESCALATION");

    // Owner CAN configure that AutomationGrant
    actAsBrowserUser(ownerUserId, "owner-reauthenticated");
    const validAuto = await app!.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectAlphaId}/automations/grants`,
      payload: {
        automationId: "nightly-release",
        trigger: "cron",
        allowedPluginIds: ["@acme/release-pro"],
        allowedPermissions: [deployPerm],
      },
    });
    expect(validAuto.statusCode).toBe(200);
    expect(validAuto.json().data.grant).toMatchObject({
      projectId: projectAlphaId,
      automationId: "nightly-release",
      allowedPluginIds: ["@acme/release-pro"],
      allowedPermissions: [deployPerm],
    });

    // H11: Delegated manager with PROJECT_AUTOMATIONS_MANAGE (but lacking deployPerm) CANNOT replace
    // or delete an existing AutomationGrant that holds superior authority (`deployPerm`)!
    const existingGrantId = validAuto.json().data.grant.grantId as string;
    actAsBrowserUser(projectAdminUserId);
    const narrowReplace = await app!.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectAlphaId}/automations/grants`,
      payload: {
        grantId: existingGrantId,
        automationId: "nightly-release",
        trigger: "cron",
        allowedPluginIds: ["@acme/release-pro"],
        allowedPermissions: [],
      },
    });
    expect(narrowReplace.statusCode).toBe(403);
    expect(narrowReplace.json().error.code).toBe("KB_AUTH_PRIVILEGE_ESCALATION");

    const deleteSuperior = await app!.inject({
      method: "DELETE",
      url: `/api/v1/projects/${projectAlphaId}/automations/grants/${existingGrantId}`,
    });
    expect(deleteSuperior.statusCode).toBe(403);
    expect(deleteSuperior.json().error.code).toBe("KB_AUTH_PRIVILEGE_ESCALATION");

    // R2-H4: Passing a mismatched grantId for an automation trigger rejects with 409
    actAsBrowserUser(ownerUserId);
    const mismatchedGrant = await app!.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectAlphaId}/automations/grants`,
      payload: {
        grantId: "bogus-mismatched-grant-id",
        automationId: "nightly-release",
        trigger: "cron",
        allowedPluginIds: ["@acme/release-pro"],
        allowedPermissions: [],
      },
    });
    expect(mismatchedGrant.statusCode).toBe(409);
  });

  // Covers S-401.9, S-398.10, S-399.13
  it("requires projectId on /api/v1/plugins*, enforces plugins:read/write, forwards project-scoped auth on install-from-registry, and blocks non-owner authProvider installs", async () => {
    // Missing projectId in secured mode -> 400 KB_AUTH_PROJECT_SCOPE_REQUIRED (S-401.9)
    actAsBrowserUser(aliceUserId);
    const noProjGet = await app!.inject({ method: "GET", url: "/api/v1/plugins" });
    expect(noProjGet.statusCode).toBe(400);
    expect(noProjGet.json().error.code).toBe("KB_AUTH_PROJECT_SCOPE_REQUIRED");

    const noProjPost = await app!.inject({
      method: "POST",
      url: "/api/v1/plugins/enable",
      payload: { packageId: "@kb-labs/commit" },
    });
    expect(noProjPost.statusCode).toBe(400);
    expect(noProjPost.json().error.code).toBe("KB_AUTH_PROJECT_SCOPE_REQUIRED");

    // Developer Alice (default org-inherited developer role) has plugins:read but NOT plugins:write
    const aliceListPlugins = await app!.inject({
      method: "GET",
      url: `/api/v1/plugins?projectId=${projectAlphaId}`,
    });
    expect(aliceListPlugins.statusCode).toBe(200);

    const aliceInstall = await app!.inject({
      method: "POST",
      url: "/api/v1/plugins/install-from-registry",
      payload: { projectId: projectAlphaId, spec: "@kb-labs/commit@1.0.0" },
    });
    expect(aliceInstall.statusCode).toBe(403);
    expect(aliceInstall.json().error.code).toBe("KB_AUTH_FORBIDDEN");
    expect(marketplace.installRegistryPackage).not.toHaveBeenCalled();

    // Project Admin has plugins:write on project-alpha -> forwards project-scoped AuthContext to installRegistryPackage!
    actAsBrowserUser(projectAdminUserId);
    const padminInstall = await app!.inject({
      method: "POST",
      url: "/api/v1/plugins/install-from-registry",
      payload: { projectId: projectAlphaId, spec: "@kb-labs/commit@1.0.0" },
    });
    expect(padminInstall.statusCode).toBe(201);
    expect(marketplace.installRegistryPackage).toHaveBeenCalledWith(
      {
        spec: "@kb-labs/commit@1.0.0",
        scope: "project",
        projectId: projectAlphaId,
        projectRoot: alphaDir,
      },
      expect.objectContaining({
        userId: projectAdminUserId,
        projectId: projectAlphaId,
        permissions: expect.arrayContaining([PERMISSIONS.PLUGINS_WRITE]),
      }),
    );

    // Project Admin (browser-operator, NOT owner-reauthenticated) is blocked from installing an authProvider package (S-398.10)
    const authProviderAttempt = await app!.inject({
      method: "POST",
      url: "/api/v1/plugins/install",
      payload: {
        projectId: projectAlphaId,
        spec: "@corp/ldap-auth@1.0.0",
        kind: "authProvider",
      },
    });
    expect(authProviderAttempt.statusCode).toBe(403);
    expect(authProviderAttempt.json().error.code).toBe("KB_AUTH_FORBIDDEN");

    // Deleting project marks it deleted in ProjectMembershipsStore so stale mappings confer zero authority (S-399.13)
    actAsBrowserUser(ownerUserId, "owner-reauthenticated");
    const delRes = await app!.inject({
      method: "DELETE",
      url: `/api/v1/projects/${projectBetaId}`,
    });
    expect(delRes.statusCode).toBe(200);
    const deletedAccess = await rbac.projectMemberships.getProjectAccess(TENANT_ID, projectBetaId);
    expect(deletedAccess?.deleted).toBe(true);
  });

  // R3-M3: concurrent grant disappearance or grantId swap with matching revision returns 409
  it("R3-M3: returns 409 when automation grant disappears or swaps grantId with same revision inside tx", async () => {
    actAsBrowserUser(ownerUserId, "owner-reauthenticated");
    const created = await app!.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectAlphaId}/automations/grants`,
      payload: {
        automationId: "r3m3-job",
        trigger: "cron",
        allowedPluginIds: [],
        allowedPermissions: [PERMISSIONS.PROJECTS_READ],
      },
    });
    expect(created.statusCode).toBe(200);
    const originalGrant = created.json().data.grant as { grantId: string; revision: number };

    // 1. Grant disappears between pre-read and mutate(tx) -> 409
    const findSpy = vi.spyOn(rbac.automationGrants!, "findByAutomation");
    findSpy.mockImplementationOnce(async () => originalGrant as never);
    findSpy.mockImplementationOnce(async () => null);
    const disappearedRes = await app!.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectAlphaId}/automations/grants`,
      payload: {
        automationId: "r3m3-job",
        trigger: "cron",
        allowedPluginIds: [],
        allowedPermissions: [PERMISSIONS.PROJECTS_READ],
      },
    });
    expect(disappearedRes.statusCode).toBe(409);

    // 2. Grant replaced with a different grantId carrying the exact same revision -> 409
    findSpy.mockImplementationOnce(async () => originalGrant as never);
    findSpy.mockImplementationOnce(
      async () => ({ ...originalGrant, grantId: "grant-swapped-id" }) as never,
    );
    const swappedRes = await app!.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectAlphaId}/automations/grants`,
      payload: {
        automationId: "r3m3-job",
        trigger: "cron",
        allowedPluginIds: [],
        allowedPermissions: [PERMISSIONS.PROJECTS_READ],
      },
    });
    expect(swappedRes.statusCode).toBe(409);
    findSpy.mockRestore();
  });
});
