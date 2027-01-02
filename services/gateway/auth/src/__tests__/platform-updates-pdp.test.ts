import { beforeEach, describe, expect, it } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { ApiTokensStore } from '../api-tokens-store.js';
import { AuthProviderInstancesStore } from '../auth-provider-instances-store.js';
import { AutomationGrantsStore } from '../automation-grants-store.js';
import { IdpGroupMappingsStore } from '../idp-group-mappings-store.js';
import { createPolicyPDP, type UnifiedPolicyDecisionPoint } from '../policy-pdp.js';
import { PolicyRevisionsStore } from '../policy-revisions-store.js';
import { ProjectMembershipsStore } from '../project-memberships-store.js';
import {
  ORG_ONLY_PLATFORM_PERMISSIONS,
  RbacPluginCatalogStore,
} from '../rbac-plugin-catalog-store.js';
import { RoleBindingsStore } from '../role-bindings-store.js';
import { BUILTIN_ROLE_IDS, RolesStore } from '../roles-store.js';
import { SessionsStore } from '../sessions-store.js';
import { UserIdentitiesStore } from '../user-identities-store.js';
import { UsersStore } from '../users-store.js';

const TENANT = 'tenant-updates';

describe('Real createPolicyPDP matrix for platform-updates:manage (ADR-0073 / S-474.13)', () => {
  let pdp: UnifiedPolicyDecisionPoint;
  let adminUserId: string;
  let memberUserId: string;
  let ownerUserId: string;

  beforeEach(async () => {
    const docs = createInMemoryDocumentDatabase();
    const now = 1_700_000_000_000;
    const policyRevisions = new PolicyRevisionsStore(docs);
    const users = new UsersStore(docs);
    const roles = new RolesStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions, now: () => now });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions, now: () => now });
    const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions, now: () => now });
    const authProviderInstances = new AuthProviderInstancesStore(docs, {
      policyRevisions,
      now: () => now,
    });
    const pluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions, now: () => now });
    const automationGrants = new AutomationGrantsStore(docs, { policyRevisions, now: () => now });
    const userIdentities = new UserIdentitiesStore(docs, () => now);
    const apiTokens = new ApiTokensStore(docs, () => now);
    const sessions = new SessionsStore(docs, { now: () => now, refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });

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

    await policyRevisions.initializeForNewTenant(TENANT);
    await roles.ensureBuiltInRoles(TENANT);
    const owner = await users.create({ userId: 'usr_owner', email: 'owner@example.com', tenantId: TENANT, status: 'active', isOwner: true });
    const admin = await users.create({ userId: 'usr_admin', email: 'admin@example.com', tenantId: TENANT, status: 'active' });
    const member = await users.create({ userId: 'usr_member', email: 'member@example.com', tenantId: TENANT, status: 'active' });
    ownerUserId = owner.userId;
    adminUserId = admin.userId;
    memberUserId = member.userId;

    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'organization',
      userId: ownerUserId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: 'manual',
      grantedBy: ownerUserId,
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'organization',
      userId: adminUserId,
      roleId: BUILTIN_ROLE_IDS.ORG_ADMIN,
      originType: 'manual',
      grantedBy: ownerUserId,
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'organization',
      userId: memberUserId,
      roleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
      originType: 'manual',
      grantedBy: ownerUserId,
    });
  });

  // case: S-474.13
  it('registers PLATFORM_UPDATES_MANAGE as organization-scoped', () => {
    expect(PERMISSIONS.PLATFORM_UPDATES_MANAGE).toBe('platform-updates:manage');
    expect(ORG_ONLY_PLATFORM_PERMISSIONS.has(PERMISSIONS.PLATFORM_UPDATES_MANAGE)).toBe(true);
  });

  // case: S-474.13
  it('allows browser-operator owner/org-admin and denies member, PAT, recovery, CLI, app, host, proxy, and automation principals', async () => {
    const resource = { type: 'platform' as const, scope: 'organization' as const };
    const context = { operatorOnly: true };

    const ownerAllow = await pdp.authorize({
      principal: { kind: 'human', userId: ownerUserId, tenantId: TENANT, assurance: 'browser-operator', source: 'browser-session', isOwner: true },
      action: PERMISSIONS.PLATFORM_UPDATES_MANAGE,
      resource,
      context,
    });
    expect(ownerAllow.allow).toBe(true);

    const adminAllow = await pdp.authorize({
      principal: { kind: 'human', userId: adminUserId, tenantId: TENANT, assurance: 'browser-operator', source: 'browser-session' },
      action: PERMISSIONS.PLATFORM_UPDATES_MANAGE,
      resource,
      context,
    });
    expect(adminAllow.allow).toBe(true);

    const memberDeny = await pdp.authorize({
      principal: { kind: 'human', userId: memberUserId, tenantId: TENANT, assurance: 'browser-operator', source: 'browser-session' },
      action: PERMISSIONS.PLATFORM_UPDATES_MANAGE,
      resource,
      context,
    });
    expect(memberDeny.allow).toBe(false);

    const recoveryDeny = await pdp.authorize({
      principal: { kind: 'human', userId: ownerUserId, tenantId: TENANT, assurance: 'owner-reauthenticated', source: 'recovery-session', isOwner: true },
      action: PERMISSIONS.PLATFORM_UPDATES_MANAGE,
      resource,
      context,
    });
    expect(recoveryDeny.allow).toBe(false);
    expect(recoveryDeny.reason).toBe('insufficient_assurance');

    const cliDeny = await pdp.authorize({
      principal: { kind: 'human', userId: ownerUserId, tenantId: TENANT, assurance: 'human-session', source: 'cli-session', isOwner: true },
      action: PERMISSIONS.PLATFORM_UPDATES_MANAGE,
      resource,
      context,
    });
    expect(cliDeny.allow).toBe(false);

    const patDeny = await pdp.authorize({
      principal: { kind: 'pat', tokenId: 'tok_1', ownerUserId, tenantId: TENANT, scopes: ['*'] } as never,
      action: PERMISSIONS.PLATFORM_UPDATES_MANAGE,
      resource,
      context,
    });
    expect(patDeny.allow).toBe(false);

    const proxyDeny = await pdp.authorize({
      principal: { kind: 'proxy-session', userId: ownerUserId, tenantId: TENANT, assurance: 'human-session' } as never,
      action: PERMISSIONS.PLATFORM_UPDATES_MANAGE,
      resource,
      context,
    });
    expect(proxyDeny.allow).toBe(false);

    for (const kind of ['platform-app', 'host-runner', 'automation', 'machine'] as const) {
      const denied = await pdp.authorize({
        principal: { kind, tenantId: TENANT, id: `${kind}-1` } as never,
        action: PERMISSIONS.PLATFORM_UPDATES_MANAGE,
        resource,
        context,
      });
      expect(denied.allow).toBe(false);
    }
  });
});
