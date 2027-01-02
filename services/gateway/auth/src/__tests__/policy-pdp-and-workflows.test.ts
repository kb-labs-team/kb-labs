import { beforeEach, describe, expect, it } from 'vitest';
import {
  PERMISSIONS,
  type AuthenticatedPrincipal,
  type PatPrincipal,
} from '@kb-labs/core-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import type {
  BaseDocument,
  IDocumentDatabase,
  IEventBus,
  IKVStore,
} from '@kb-labs/core-platform/adapters';
import { ApiTokensStore } from '../api-tokens-store.js';
import { AuthProviderInstancesStore } from '../auth-provider-instances-store.js';
import { AutomationGrantsStore } from '../automation-grants-store.js';
import { IdpGroupMappingsStore } from '../idp-group-mappings-store.js';
import { createPolicyPDP, type UnifiedPolicyDecisionPoint } from '../policy-pdp.js';
import { PolicyRevisionsStore } from '../policy-revisions-store.js';
import { ProjectMembershipsStore } from '../project-memberships-store.js';
import { RbacPluginCatalogStore } from '../rbac-plugin-catalog-store.js';
import { RoleBindingsStore } from '../role-bindings-store.js';
import { RolesStore } from '../roles-store.js';
import { SessionsStore } from '../sessions-store.js';
import { UserIdentitiesStore } from '../user-identities-store.js';
import { UsersStore } from '../users-store.js';

const TENANT = 'tenant-pdp';

describe('Unified createPolicyPDP, explicit exclusion vs IdP sync, PAT caches & workflow continuity', () => {
  let docs: IDocumentDatabase;
  let now: number;
  let users: UsersStore;
  let roles: RolesStore;
  let roleBindings: RoleBindingsStore;
  let projectMemberships: ProjectMembershipsStore;
  let idpGroupMappings: IdpGroupMappingsStore;
  let authProviderInstances: AuthProviderInstancesStore;
  let policyRevisions: PolicyRevisionsStore;
  let pluginCatalog: RbacPluginCatalogStore;
  let automationGrants: AutomationGrantsStore;
  let userIdentities: UserIdentitiesStore;
  let apiTokens: ApiTokensStore;
  let sessions: SessionsStore;
  let pdp: UnifiedPolicyDecisionPoint;

  beforeEach(async () => {
    docs = createInMemoryDocumentDatabase();
    now = 1_700_000_000_000;
    policyRevisions = new PolicyRevisionsStore(docs);
    await policyRevisions.initializeForNewTenant(TENANT);
    users = new UsersStore(docs);
    roles = new RolesStore(docs, { policyRevisions });
    roleBindings = new RoleBindingsStore(docs, { policyRevisions, now: () => now });
    projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions, now: () => now });
    idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions, now: () => now });
    authProviderInstances = new AuthProviderInstancesStore(docs, {
      policyRevisions,
      now: () => now,
    });
    pluginCatalog = new RbacPluginCatalogStore(docs, {
      roles,
      policyRevisions,
      now: () => now,
    });
    automationGrants = new AutomationGrantsStore(docs, { policyRevisions, now: () => now });
    userIdentities = new UserIdentitiesStore(docs, () => now);
    apiTokens = new ApiTokensStore(docs, () => now);
    sessions = new SessionsStore(docs, {
      now: () => now,
      refreshTtlMs: 3_600_000,
      graceWindowMs: 5_000,
    });

    pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      authProviderInstances,
      policyRevisions,
      pluginCatalog,
      automationGrants,
      userIdentities,
      apiTokens,
      sessions,
      now: () => now,
    });

    await authProviderInstances.registerOrVerifyInstance({
      providerNamespaceId: 'ns-corp-1',
      tenantId: TENANT,
      providerId: 'corp-sso',
      adapterPackageId: 'builtin:oidc',
      issuerOrDirectoryId: 'https://idp.corp.test',
    });

    await pluginCatalog.syncInstalledPlugins(TENANT, [
      { pluginId: '@kb-labs/demo-plain', version: '1.0.0' },
      {
        pluginId: '@acme/release-pro',
        version: '1.0.0',
        rbacPermissions: [
          { id: 'approve-prod', title: 'Approve Prod', defaultGrant: 'admin' },
          { id: 'force-push', title: 'Force Push', defaultGrant: 'admin' },
        ],
      },
    ]);

    // Seed Owner, dev-alice (org-member), contractor-bob (guest)
    await users.create({
      userId: 'u-owner',
      tenantId: TENANT,
      email: 'owner@corp.test',
      status: 'active',
      isOwner: true,
    });
    await users.create({
      userId: 'u-alice',
      tenantId: TENANT,
      email: 'alice@corp.test',
      status: 'active',
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'organization',
      userId: 'u-alice',
      roleId: 'org-member',
      originType: 'manual',
      grantedBy: 'u-owner',
    });
    await users.create({
      userId: 'u-bob',
      tenantId: TENANT,
      email: 'bob@external.test',
      status: 'active',
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'organization',
      userId: 'u-bob',
      roleId: 'guest',
      originType: 'manual',
      grantedBy: 'u-owner',
    });

    await projectMemberships.setProjectVisibility(TENANT, 'project-open-a', 'organization');
    await projectMemberships.setProjectVisibility(TENANT, 'project-open-b', 'organization');
    await projectMemberships.setProjectVisibility(TENANT, 'project-secret', 'private');
  });

  // case: S-401.2
  // case: S-401.3
  // case: S-401.4
  // case: S-401.5
  it('enforces organization vs private project inheritance, guest isolation, and explicit additive/narrowed overrides', async () => {
    const alice: AuthenticatedPrincipal = {
      kind: 'human',
      userId: 'u-alice',
      tenantId: TENANT,
      assurance: 'browser-operator',
    };
    const bob: AuthenticatedPrincipal = {
      kind: 'human',
      userId: 'u-bob',
      tenantId: TENANT,
      assurance: 'browser-operator',
    };

    // org-member inherits developer on organization projects, zero on private project
    const aliceOpenA = await pdp.enumerateScopedPermissions(alice, {
      projectId: 'project-open-a',
    });
    expect(aliceOpenA.permissions).toContain(PERMISSIONS.WORKFLOWS_WRITE);
    expect(aliceOpenA.permissions).toContain('plugin:@kb-labs/demo-plain:access');

    const aliceSecret = await pdp.enumerateScopedPermissions(alice, {
      projectId: 'project-secret',
    });
    expect(aliceSecret.permissions).toEqual([]);

    // guest sees zero projects until explicitly granted
    expect(
      (await pdp.enumerateScopedPermissions(bob, { projectId: 'project-open-a' })).permissions,
    ).toEqual([]);
    expect(
      (await pdp.enumerateScopedPermissions(bob, { projectId: 'project-secret' })).permissions,
    ).toEqual([]);

    // Custom project roles qa-observer and release-duty
    await roles.createRole({
      tenantId: TENANT,
      slug: 'qa-observer',
      title: 'QA Observer',
      scope: 'project',
      permissions: ['projects:read', 'workflows:read'],
    });
    await roles.createRole({
      tenantId: TENANT,
      slug: 'release-duty',
      title: 'Release Duty',
      scope: 'project',
      permissions: ['plugin:@acme/release-pro:force-push', 'workflows:write'],
    });

    // Narrow alice on project-open-b to qa-observer only
    await projectMemberships.setMembership({
      tenantId: TENANT,
      projectId: 'project-open-b',
      userId: 'u-alice',
      mode: 'explicit',
      updatedBy: 'u-owner',
    });
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-open-b',
      userId: 'u-alice',
      roleIds: ['qa-observer'],
      grantedBy: 'u-owner',
    });

    // Additive roles on project-open-a
    await projectMemberships.setMembership({
      tenantId: TENANT,
      projectId: 'project-open-a',
      userId: 'u-alice',
      mode: 'explicit',
      updatedBy: 'u-owner',
    });
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-open-a',
      userId: 'u-alice',
      roleIds: ['developer', 'release-duty'],
      grantedBy: 'u-owner',
    });

    expect(
      (
        await pdp.authorize({
          principal: alice,
          action: PERMISSIONS.WORKFLOWS_WRITE,
          resource: { type: 'workflow', scope: 'project', projectId: 'project-open-b' },
        })
      ).allow,
    ).toBe(false);
    expect(
      (
        await pdp.authorize({
          principal: alice,
          action: 'plugin:@acme/release-pro:force-push',
          resource: {
            type: 'plugin',
            scope: 'project',
            projectId: 'project-open-a',
            pluginId: '@acme/release-pro',
          },
        })
      ).allow,
    ).toBe(true);

    // Grant guest Bob explicit developer on project-secret (`S-401.5`)
    await projectMemberships.setMembership({
      tenantId: TENANT,
      projectId: 'project-secret',
      userId: 'u-bob',
      mode: 'explicit',
      updatedBy: 'u-owner',
    });
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-secret',
      userId: 'u-bob',
      roleIds: ['developer'],
      grantedBy: 'u-owner',
    });

    expect(
      (await pdp.enumerateScopedPermissions(bob, { projectId: 'project-secret' })).permissions,
    ).toContain(PERMISSIONS.PROJECTS_READ);
    expect(
      (await pdp.enumerateScopedPermissions(bob, { projectId: 'project-open-a' })).permissions,
    ).toEqual([]);
  });

  // case: S-401.7
  it('explicit empty manual exclusion overrides BOTH defaultProjectRole AND active IdP-synced project-admin until Restore inheritance', async () => {
    await userIdentities.create({
      tenantId: TENANT,
      userId: 'u-alice',
      providerNamespaceId: 'ns-corp-1',
      providerId: 'corp-sso',
      externalId: 'ext-alice',
      lastAuthoritativeGroupsAt: now,
    });
    const mapping = await idpGroupMappings.createMapping({
      mappingId: 'M-proj-admin',
      tenantId: TENANT,
      providerNamespaceId: 'ns-corp-1',
      externalGroupId: 'payments-leads',
      scopeType: 'project',
      projectId: 'project-open-a',
      roleId: 'project-admin',
      maxGroupClaimAgeMs: 60_000,
      updatedBy: 'u-owner',
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-open-a',
      userId: 'u-alice',
      roleId: 'project-admin',
      originType: 'idp-sync',
      originRef: mapping.mappingId,
      grantedBy: 'idp-sync:ns-corp-1',
    });

    const alice: AuthenticatedPrincipal = {
      kind: 'human',
      userId: 'u-alice',
      tenantId: TENANT,
      assurance: 'browser-operator',
    };

    // Before exclusion: holds project-admin via idp-sync + inherited developer
    expect(
      (await pdp.enumerateScopedPermissions(alice, { projectId: 'project-open-a' })).permissions,
    ).toContain(PERMISSIONS.PROJECT_MEMBERS_MANAGE);

    // Exclude alice (`mode: 'explicit'`, zero manual roles, `blockIdpSync: true`)
    await projectMemberships.excludeFromProject(TENANT, 'project-open-a', 'u-alice', 'u-owner');
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-open-a',
      userId: 'u-alice',
      roleIds: [],
      grantedBy: 'u-owner',
    });

    // Even with idp-sync row still present in DB, effective permissions are strictly []
    expect(
      (await pdp.enumerateScopedPermissions(alice, { projectId: 'project-open-a' })).permissions,
    ).toEqual([]);
    expect(
      (
        await pdp.authorize({
          principal: alice,
          action: PERMISSIONS.PROJECTS_READ,
          resource: { type: 'project', scope: 'project', projectId: 'project-open-a' },
        })
      ).allow,
    ).toBe(false);

    // Restore inheritance (`mode: 'inherit', blockIdpSync: false`) immediately restores inherited + idp-sync
    await projectMemberships.restoreInheritance(TENANT, 'project-open-a', 'u-alice', 'u-owner');
    const restored = await pdp.enumerateScopedPermissions(alice, {
      projectId: 'project-open-a',
    });
    expect(restored.permissions).toContain(PERMISSIONS.PROJECT_MEMBERS_MANAGE);
    expect(restored.permissions).toContain(PERMISSIONS.WORKFLOWS_WRITE);
  });

  // case: S-374.16
  it('keeps log summary access project-scoped without yielding organization user access', async () => {
    const allowedProjectIds = ['project-open-a'];
    const allowedPermissions = ['projects:read', 'project-log-summary:read', 'users:read'];
    const { record } = await apiTokens.create({ userId: 'u-owner', tenantId: TENANT, realm: 'secured',
      purpose: 'mcp', name: 'summary', allowedProjectIds, allowedPermissions });
    const principal: PatPrincipal = { kind: 'pat', tokenId: record.tokenId, ownerUserId: record.userId,
      tenantId: TENANT, allowedProjectIds, allowedPermissions };
    const scope = async (projectId?: string) =>
      (await pdp.enumerateScopedPermissions(principal, projectId ? { projectId } : undefined)).permissions;
    expect(await scope('project-open-a')).toEqual(expect.arrayContaining(['projects:read', 'project-log-summary:read']));
    expect(await scope('project-open-a')).not.toContain('users:read');
    expect(await scope('project-open-b')).toEqual([]);
    expect(await scope()).toEqual([]);
  });

  // case: S-401.6
  // case: S-401.8
  it('intersects Owner wildcard `*` cleanly on constrained PATs (`["workflows:read"] ∩ ["*"] = ["workflows:read"]`) and isolates dual PAT caches', async () => {
    const patARecord = (
      await apiTokens.create({
        userId: 'u-owner',
        tenantId: TENANT,
        realm: 'secured',
        name: 'pat-a',
        allowedProjectIds: ['project-open-a'],
        allowedPermissions: ['workflows:read'],
      })
    ).record;
    const patBRecord = (
      await apiTokens.create({
        userId: 'u-owner',
        tenantId: TENANT,
        realm: 'secured',
        name: 'pat-b',
        allowedProjectIds: ['project-open-b'],
        allowedPermissions: ['projects:read'],
      })
    ).record;
    const ownerPatA: PatPrincipal = {
      kind: 'pat',
      tokenId: patARecord.tokenId,
      ownerUserId: 'u-owner',
      tenantId: TENANT,
      allowedProjectIds: ['project-open-a'],
      allowedPermissions: ['workflows:read'],
    };
    const ownerPatB: PatPrincipal = {
      kind: 'pat',
      tokenId: patBRecord.tokenId,
      ownerUserId: 'u-owner',
      tenantId: TENANT,
      allowedProjectIds: ['project-open-b'],
      allowedPermissions: ['projects:read'],
    };

    // Organization-level admin endpoint must return 0 permissions on project-constrained Owner PAT!
    expect((await pdp.enumerateScopedPermissions(ownerPatA)).permissions).toEqual([]);
    expect(
      (
        await pdp.authorize({
          principal: ownerPatA,
          action: PERMISSIONS.USERS_READ,
          resource: { type: 'user', scope: 'organization' },
        })
      ).allow,
    ).toBe(false);

    // On project-open-a: ONLY workflows:read is granted (`['workflows:read'] ∩ ['*'] = ['workflows:read']`)
    expect(
      (await pdp.enumerateScopedPermissions(ownerPatA, { projectId: 'project-open-a' }))
        .permissions,
    ).toEqual(['workflows:read']);

    // Rapidly alternate allowed and denied checks across PAT_A and PAT_B with warm caches (`S-401.8`)
    for (let i = 0; i < 5; i++) {
      expect(
        (
          await pdp.authorize({
            principal: ownerPatA,
            action: PERMISSIONS.WORKFLOWS_READ,
            resource: { type: 'workflow', scope: 'project', projectId: 'project-open-a' },
          })
        ).allow,
      ).toBe(true);
      expect(
        (
          await pdp.authorize({
            principal: ownerPatA,
            action: PERMISSIONS.WORKFLOWS_WRITE,
            resource: { type: 'workflow', scope: 'project', projectId: 'project-open-a' },
          })
        ).allow,
      ).toBe(false);
      expect(
        (
          await pdp.authorize({
            principal: ownerPatA,
            action: PERMISSIONS.WORKFLOWS_READ,
            resource: { type: 'workflow', scope: 'project', projectId: 'project-open-b' },
          })
        ).allow,
      ).toBe(false);

      expect(
        (
          await pdp.authorize({
            principal: ownerPatB,
            action: PERMISSIONS.PROJECTS_READ,
            resource: { type: 'project', scope: 'project', projectId: 'project-open-b' },
          })
        ).allow,
      ).toBe(true);
      expect(
        (
          await pdp.authorize({
            principal: ownerPatB,
            action: PERMISSIONS.WORKFLOWS_READ,
            resource: { type: 'workflow', scope: 'project', projectId: 'project-open-b' },
          })
        ).allow,
      ).toBe(false);
    }
  });

  // case: S-399.14
  it('invalidates warm PDP cache entries as soon as now >= authorityValidUntil without any policyRevision bump or new login', async () => {
    await userIdentities.create({
      tenantId: TENANT,
      userId: 'u-alice',
      providerNamespaceId: 'ns-corp-1',
      providerId: 'corp-sso',
      externalId: 'ext-alice',
      lastAuthoritativeGroupsAt: now,
    });
    await idpGroupMappings.createMapping({
      mappingId: 'M-short-age',
      tenantId: TENANT,
      providerNamespaceId: 'ns-corp-1',
      externalGroupId: 'release-approvers',
      scopeType: 'project',
      projectId: 'project-open-a',
      roleId: 'project-admin',
      maxGroupClaimAgeMs: 5_000,
      updatedBy: 'u-owner',
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-open-a',
      userId: 'u-alice',
      roleId: 'project-admin',
      originType: 'idp-sync',
      originRef: 'M-short-age',
      grantedBy: 'idp-sync:ns-corp-1',
    });

    const alice: AuthenticatedPrincipal = {
      kind: 'human',
      userId: 'u-alice',
      tenantId: TENANT,
      assurance: 'browser-operator',
    };
    const revBefore = await policyRevisions.getRevision(TENANT);

    // Warm the cache while within 5s window
    const warm = await pdp.authorize({
      principal: alice,
      action: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
      resource: { type: 'project', scope: 'project', projectId: 'project-open-a' },
    });
    expect(warm.allow).toBe(true);
    expect(warm.authorityValidUntil).toBe(now + 5_000);

    // Advance clock past maxGroupClaimAgeMs WITHOUT touching DB, policyRevision, or eventBus
    now += 5_000;
    expect(await policyRevisions.getRevision(TENANT)).toBe(revBefore);

    const expired = await pdp.authorize({
      principal: alice,
      action: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
      resource: { type: 'project', scope: 'project', projectId: 'project-open-a' },
    });
    expect(expired.allow).toBe(false);
  });

  // case: S-399.15
  it('enforces post-commit policyRevision freshness on Worker 2 even when BOTH eventBus and KV mirror fail', async () => {
    const brokenBus: IEventBus = {
      publish: async () => {
        throw new Error('eventBus network partition');
      },
      subscribe: () => () => undefined,
    };
    const brokenKv = {
      set: async () => {
        throw new Error('KV mirror unreachable');
      },
      get: async () => 1,
    } as unknown as IKVStore;

    const worker1Revisions = new PolicyRevisionsStore(docs, {
      eventBus: brokenBus,
      kv: brokenKv,
    });
    const worker2Revisions = new PolicyRevisionsStore(docs, {
      eventBus: brokenBus,
      kv: brokenKv,
    });

    const worker2Pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions: worker2Revisions,
      pluginCatalog,
      now: () => now,
    });

    const alice: AuthenticatedPrincipal = {
      kind: 'human',
      userId: 'u-alice',
      tenantId: TENANT,
      assurance: 'browser-operator',
    };

    // Warm Worker 2's cache
    expect(
      (
        await worker2Pdp.authorize({
          principal: alice,
          action: PERMISSIONS.WORKFLOWS_WRITE,
          resource: { type: 'workflow', scope: 'project', projectId: 'project-open-a' },
        })
      ).allow,
    ).toBe(true);

    // Worker 1 disables Alice and bumps policyRevision while eventBus & KV mirror are down
    await users.setStatus('u-alice', 'disabled');
    await worker1Revisions.bumpRevision(TENANT);

    // Very first post-commit request on Worker 2 immediately sees the new authoritative DB revision and denies!
    const afterDisable = await worker2Pdp.authorize({
      principal: alice,
      action: PERMISSIONS.WORKFLOWS_WRITE,
      resource: { type: 'workflow', scope: 'project', projectId: 'project-open-a' },
    });
    expect(afterDisable.allow).toBe(false);
    expect(afterDisable.effectivePermissions).toEqual([]);
  });

  // case: S-401.9
  // case: S-402.6
  // case: S-403.5
  it('fails closed on missing projectId for project/plugin resources and honors localSimulatePermissions in local mode', async () => {
    const owner: AuthenticatedPrincipal = {
      kind: 'human',
      userId: 'u-owner',
      tenantId: TENANT,
      assurance: 'owner-reauthenticated',
      isOwner: true,
    };

    // Even Owner fails closed when invoking a plugin surface without projectId (`ADR-0063` §0)
    const missingProject = await pdp.authorize({
      principal: owner,
      action: 'plugin:@kb-labs/demo-plain:access',
      resource: { type: 'plugin', scope: 'project', pluginId: '@kb-labs/demo-plain' },
    });
    expect(missingProject.allow).toBe(false);
    expect(missingProject.reason).toBe('project_scope_required');

    // Local mode wildcard vs localSimulatePermissions (`S-403.5`)
    const localPdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      pluginCatalog,
      apiTokens,
      sessions,
      localMode: true,
    });
    const localCaller: AuthenticatedPrincipal = {
      kind: 'local',
      principalId: 'local-dev',
      tenantId: TENANT,
    };
    expect(
      (
        await localPdp.authorize({
          principal: localCaller,
          action: 'force-push',
          resource: {
            type: 'plugin',
            scope: 'project',
            projectId: 'project-open-a',
            pluginId: '@acme/release-pro',
          },
        })
      ).allow,
    ).toBe(true);

    // Secured PDP must reject local principals (`P0.2`)
    expect(
      (
        await pdp.authorize({
          principal: localCaller,
          action: 'force-push',
          resource: {
            type: 'plugin',
            scope: 'project',
            projectId: 'project-open-a',
            pluginId: '@acme/release-pro',
          },
        })
      ).allow,
    ).toBe(false);

    await projectMemberships.updateTenantSettings(TENANT, {
      localSimulatePermissions: ['plugin:@acme/release-pro:access'],
    });
    expect(
      (
        await localPdp.authorize({
          principal: localCaller,
          action: 'force-push',
          resource: {
            type: 'plugin',
            scope: 'project',
            projectId: 'project-open-a',
            pluginId: '@acme/release-pro',
          },
        })
      ).allow,
    ).toBe(false);
  });

  // case: S-402.7
  // case: S-403.7
  it('evaluateWorkflowStepAuthority preserves narrowed PAT constraints across async steps, blocks revoked PAT resume, and enforces AutomationGrant bounds', async () => {
    // Dana personally holds `force-push` on project-open-a
    await users.create({
      userId: 'u-dana',
      tenantId: TENANT,
      email: 'dana@corp.test',
      status: 'active',
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'organization',
      userId: 'u-dana',
      roleId: 'org-member',
      originType: 'manual',
      grantedBy: 'u-owner',
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-open-a',
      userId: 'u-dana',
      roleId: 'project-admin',
      originType: 'manual',
      grantedBy: 'u-owner',
    });

    // Dana mints a narrower PAT excluding `force-push`
    const narrowPat = await apiTokens.create({
      userId: 'u-dana',
      tenantId: TENANT,
      name: 'Release Plan Only',
      allowedProjectIds: ['project-open-a'],
      allowedPermissions: ['workflows:write', 'plugin:@acme/release-pro:access'],
    });

    const ref = {
      tenantId: TENANT,
      projectId: 'project-open-a',
      principalKind: 'pat' as const,
      principalId: 'u-dana',
      credentialId: narrowPat.record.tokenId,
      initiatorUserId: 'u-dana',
      credentialConstraints: {
        allowedProjectIds: narrowPat.record.allowedProjectIds!,
        allowedPermissions: narrowPat.record.allowedPermissions!,
      },
    };

    // Step 1 (`release-pro plan`): requires only `plugin:@acme/release-pro:access` -> ALLOWED
    const planStep = await pdp.evaluateWorkflowStepAuthority(ref, {
      pluginId: '@acme/release-pro',
    });
    expect(planStep.allow).toBe(true);

    // Step 2 (`release-pro publish --force`): requires `force-push` -> DENIED despite Dana personally holding it!
    const forceStep = await pdp.evaluateWorkflowStepAuthority(ref, {
      pluginId: '@acme/release-pro',
      requiredPermissions: ['force-push'],
    });
    expect(forceStep.allow).toBe(false);
    expect(forceStep.code).toBe('KB_AUTH_FORBIDDEN');

    // Revoking the PAT blocks paused workflow resume/retry immediately!
    await apiTokens.revokeByUser(narrowPat.record.tokenId, 'u-dana');
    const resumeAfterRevoke = await pdp.evaluateWorkflowStepAuthority(ref, {
      pluginId: '@acme/release-pro',
    });
    expect(resumeAfterRevoke.allow).toBe(false);
    expect(resumeAfterRevoke.reason).toBe('initiating_credential_revoked');

    // `_system` coordinate never confers `*`
    const systemAttempt = await pdp.evaluateWorkflowStepAuthority({
      tenantId: TENANT,
      projectId: 'project-open-a',
      principalKind: 'human',
      principalId: '_system',
      credentialId: 'sys',
    });
    expect(systemAttempt.allow).toBe(false);

    // Cron/webhook AutomationGrant lacking `@kb-labs/demo-plain` or `force-push` fails closed
    const grant = await automationGrants.upsertGrant({
      tenantId: TENANT,
      projectId: 'project-open-a',
      automationId: 'release-cron',
      trigger: 'cron',
      allowedPluginIds: ['@acme/release-pro'],
      allowedPermissions: ['plugin:@acme/release-pro:access'],
      configuredByUserId: 'u-dana',
    });

    const autoPrincipal: AuthenticatedPrincipal = {
      kind: 'automation',
      automationId: 'release-cron',
      grantId: grant.grantId,
      tenantId: TENANT,
      projectId: 'project-open-a',
      trigger: 'cron',
    };

    expect(
      (
        await pdp.authorize({
          principal: autoPrincipal,
          action: 'plugin:@acme/release-pro:access',
          resource: {
            type: 'plugin',
            scope: 'project',
            projectId: 'project-open-a',
            pluginId: '@acme/release-pro',
          },
        })
      ).allow,
    ).toBe(true);
    expect(
      (
        await pdp.authorize({
          principal: autoPrincipal,
          action: 'force-push',
          resource: {
            type: 'plugin',
            scope: 'project',
            projectId: 'project-open-a',
            pluginId: '@acme/release-pro',
          },
        })
      ).allow,
    ).toBe(false);
    expect(
      (
        await pdp.authorize({
          principal: autoPrincipal,
          action: 'plugin:@kb-labs/demo-plain:access',
          resource: {
            type: 'plugin',
            scope: 'project',
            projectId: 'project-open-a',
            pluginId: '@kb-labs/demo-plain',
          },
        })
      ).allow,
    ).toBe(false);
  });

  // case: S-401.3
  // case: S-401.7
  it('excludes residual manual project bindings when membership mode is inherit on a private project (H6)', async () => {
    await projectMemberships.setMembership({
      tenantId: TENANT,
      projectId: 'project-secret',
      userId: 'u-alice',
      mode: 'inherit',
      updatedBy: 'u-owner',
    });
    // Residual manual binding left behind from an earlier explicit grant
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-secret',
      userId: 'u-alice',
      roleIds: ['developer'],
      grantedBy: 'u-owner',
    });

    const alice: AuthenticatedPrincipal = {
      kind: 'human',
      userId: 'u-alice',
      tenantId: TENANT,
      assurance: 'browser-operator',
    };

    const effective = await pdp.enumerateScopedPermissions(alice, {
      projectId: 'project-secret',
    });
    expect(effective.permissions).toEqual([]);
    expect(
      (
        await pdp.authorize({
          principal: alice,
          action: PERMISSIONS.WORKFLOWS_WRITE,
          resource: { type: 'workflow', scope: 'project', projectId: 'project-secret' },
        })
      ).allow,
    ).toBe(false);
  });

  // case: S-507.11
  it('immediately revokes idp-sync grants when provider instance is disabled and restores on re-enable', async () => {
    await idpGroupMappings.createMapping({
      mappingId: 'M-disable-test',
      tenantId: TENANT,
      providerNamespaceId: 'ns-corp-1',
      externalGroupId: 'eng-leads',
      scopeType: 'project',
      projectId: 'project-secret',
      roleId: 'developer',
      updatedBy: 'u-owner',
    });
    await userIdentities.create({
      tenantId: TENANT,
      userId: 'u-alice',
      providerNamespaceId: 'ns-corp-1',
      providerId: 'corp-sso',
      externalId: 'alice-sub',
      lastAuthoritativeGroupsAt: now,
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-secret',
      userId: 'u-alice',
      roleId: 'developer',
      originType: 'idp-sync',
      originRef: 'M-disable-test',
      grantedBy: 'system:idp',
    });
    await projectMemberships.setMembership({
      tenantId: TENANT,
      projectId: 'project-secret',
      userId: 'u-alice',
      mode: 'inherit',
      updatedBy: 'u-owner',
    });

    const alice: AuthenticatedPrincipal = {
      kind: 'human',
      userId: 'u-alice',
      tenantId: TENANT,
      assurance: 'browser-operator',
    };
    const req = {
      principal: alice,
      action: PERMISSIONS.WORKFLOWS_WRITE,
      resource: { type: 'workflow' as const, scope: 'project' as const, projectId: 'project-secret' },
    };

    expect((await pdp.authorize(req)).allow).toBe(true);

    await authProviderInstances.setStatus(TENANT, 'corp-sso', 'disabled');
    expect((await pdp.authorize(req)).allow).toBe(false);

    await authProviderInstances.setStatus(TENANT, 'corp-sso', 'active');
    expect((await pdp.authorize(req)).allow).toBe(true);
  });

  // case: S-507.9
  it('fails closed with KB_AUTH_CONFIG_SYNC_FAILED if policy_revisions doc disappears in secured mode', async () => {
    const alice: AuthenticatedPrincipal = {
      kind: 'human',
      userId: 'u-alice',
      tenantId: TENANT,
      assurance: 'browser-operator',
    };
    // Warm caches first
    expect((await pdp.enumerateScopedPermissions(alice)).policyRevision).toBeGreaterThanOrEqual(1);
    await docs.deleteMany<BaseDocument & { tenantId: string }>('policy_revisions', {
      tenantId: { $eq: TENANT },
    });

    await expect(
      pdp.authorize({
        principal: alice,
        action: PERMISSIONS.PROJECTS_READ,
        resource: { type: 'project', scope: 'organization' },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_CONFIG_SYNC_FAILED', httpStatus: 503 });
    await expect(pdp.enumerateScopedPermissions(alice)).rejects.toMatchObject({
      code: 'KB_AUTH_CONFIG_SYNC_FAILED',
      httpStatus: 503,
    });
  });
});
