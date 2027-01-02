import { beforeEach, describe, expect, it } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import {
  InMemoryEventBus,
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import type { IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import { ApiTokensStore } from '../api-tokens-store.js';
import { AutomationGrantsStore } from '../automation-grants-store.js';
import { IdpGroupMappingsStore } from '../idp-group-mappings-store.js';
import {
  InvitesStore,
  buildInvitePermissionSnapshot,
} from '../invites-store.js';
import {
  PolicyRevisionsStore,
  RBAC_UPDATED_TOPIC,
  type PolicyRevisionEvent,
} from '../policy-revisions-store.js';
import { GatewayAuthError } from '../rbac-errors.js';
import {
  ORG_ONLY_PLATFORM_PERMISSIONS,
  RbacPluginCatalogStore,
} from '../rbac-plugin-catalog-store.js';
import {
  BUILTIN_ROLE_IDS,
  RolesStore,
} from '../roles-store.js';
import { SecurityAuditStore } from '../security-audit-store.js';
import { UsersStore } from '../users-store.js';

const TENANT = 'tenant-acme';

describe('RBAC persistent stores & plugin capability catalog (ADR-0063)', () => {
  let docs: IDocumentDatabase;
  let now: number;
  let eventBus: InMemoryEventBus;
  let policyRevisions: PolicyRevisionsStore;
  let audit: SecurityAuditStore;
  let roles: RolesStore;
  let pluginCatalog: RbacPluginCatalogStore;

  beforeEach(async () => {
    docs = createInMemoryDocumentDatabase();
    now = 1_700_000_000_000;
    eventBus = new InMemoryEventBus();
    policyRevisions = new PolicyRevisionsStore(docs, {
      kv: createInMemoryKVStore(),
      eventBus,
    });
    audit = new SecurityAuditStore(docs, () => now);
    roles = new RolesStore(docs, { policyRevisions });
    pluginCatalog = new RbacPluginCatalogStore(docs, {
      roles,
      policyRevisions,
      now: () => now,
    });
    await policyRevisions.initializeForNewTenant(TENANT);
  });

  // case: S-401.1
  it('PolicyRevisionsStore increments monotonically, publishes rbac.updated, and enforces CAS optimistic lock', async () => {
    const events: PolicyRevisionEvent[] = [];
    eventBus.subscribe<PolicyRevisionEvent>(RBAC_UPDATED_TOPIC, async (ev) => {
      events.push(ev);
    });

    expect(await policyRevisions.getAuthoritativeRevision(TENANT)).toBe(1);
    expect(await policyRevisions.getRevision(TENANT)).toBe(1);
    const rev2 = await policyRevisions.bumpRevision(TENANT);
    expect(rev2).toBe(2);
    expect(await policyRevisions.getRevision(TENANT)).toBe(2);
    expect(events).toEqual([{ tenantId: TENANT, policyRevision: 2 }]);

    const rev3 = await policyRevisions.bumpRevision(TENANT, { expectedRevision: 2 });
    expect(rev3).toBe(3);

    await expect(
      policyRevisions.bumpRevision(TENANT, { expectedRevision: 2 }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    await expect(
      policyRevisions.bumpRevision(TENANT, {
        expectedRevision: 2,
        conflictCode: 'KB_AUTH_CONFIG_CONFLICT',
      }),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_CONFIG_CONFLICT',
      httpStatus: 409,
      details: { expectedRevision: 2, currentRevision: 3 },
    });
  });

  // case: S-507.9
  it('PolicyRevisionsStore fails closed when an initialized tenant is missing its revision doc', async () => {
    expect(await policyRevisions.getAuthoritativeRevision('tenant-missing')).toBeNull();
    await expect(policyRevisions.bumpRevision('tenant-missing')).rejects.toMatchObject({
      code: 'KB_AUTH_CONFIG_SYNC_FAILED',
      httpStatus: 503,
    });
  });

  // case: S-398.16
  it('SecurityAuditStore appends immutable events and redacts nested secret fields (INV-08)', async () => {
    const ev = await audit.append({
      tenantId: TENANT,
      action: 'auth.login.failed',
      actorId: 'u-1',
      outcome: 'deny',
      code: 'KB_AUTH_INVALID_CREDENTIALS',
      details: {
        providerId: 'corp-ldap',
        password: 'super-secret-password',
        otp: '928371',
        nested: { recoveryCode: 'raw-recovery-secret', safeField: 'keep-me' },
      },
    });

    expect(ev.code).toBe('KB_AUTH_INVALID_CREDENTIALS');
    const serialized = JSON.stringify(await audit.listByTenant(TENANT));
    expect(serialized).not.toContain('super-secret-password');
    expect(serialized).not.toContain('928371');
    expect(serialized).not.toContain('raw-recovery-secret');
    expect(serialized).toContain('keep-me');
  });

  // case: S-401.1, S-026.10
  it('RolesStore seeds all 8 built-in roles (including registry-author) with exact normative permissions and supports custom role CRUD', async () => {
    const all = await roles.listRoles(TENANT);
    const byId = new Map(all.map((r) => [r.roleId, r]));

    expect(byId.get(BUILTIN_ROLE_IDS.REGISTRY_AUTHOR)).toMatchObject({
      scope: 'organization',
      permissions: [PERMISSIONS.REGISTRY_PUBLISH],
      builtIn: true,
      immutablePermissions: false,
    });
    expect(byId.get(BUILTIN_ROLE_IDS.ORG_ADMIN)?.permissions).toContain(PERMISSIONS.REGISTRY_PUBLISH);
    for (const nonPublisher of [
      BUILTIN_ROLE_IDS.ORG_MEMBER,
      BUILTIN_ROLE_IDS.GUEST,
      BUILTIN_ROLE_IDS.PROJECT_ADMIN,
      BUILTIN_ROLE_IDS.DEVELOPER,
      BUILTIN_ROLE_IDS.VIEWER,
    ]) {
      expect(byId.get(nonPublisher)?.permissions).not.toContain(PERMISSIONS.REGISTRY_PUBLISH);
    }

    expect(byId.get(BUILTIN_ROLE_IDS.SYSTEM_OWNER)).toMatchObject({
      scope: 'organization',
      permissions: ['*'],
      builtIn: true,
      immutablePermissions: true,
    });

    const orgAdmin = byId.get(BUILTIN_ROLE_IDS.ORG_ADMIN)!;
    expect(orgAdmin.scope).toBe('organization');
    expect(orgAdmin.permissions).toContain(PERMISSIONS.AUTH_PROVIDERS_READ);
    expect(orgAdmin.permissions).not.toContain(PERMISSIONS.AUTH_PROVIDERS_MANAGE);
    expect(ORG_ONLY_PLATFORM_PERMISSIONS.has(PERMISSIONS.AUTH_PROVIDERS_READ)).toBe(true);
    expect(ORG_ONLY_PLATFORM_PERMISSIONS.has(PERMISSIONS.AUTH_PROVIDERS_MANAGE)).toBe(true);
    expect(orgAdmin.permissions).toContain(PERMISSIONS.IAM_ROLES_MANAGE);
    expect(orgAdmin.permissions).toContain(PERMISSIONS.IAM_USERS_MANAGE);
    expect(orgAdmin.permissions).toContain(PERMISSIONS.PROJECT_MEMBERS_MANAGE);

    expect(byId.get(BUILTIN_ROLE_IDS.ORG_MEMBER)?.permissions).toEqual([
      'projects:read',
      'account:read',
      'account:write',
      'activity:read',
      'activity:subscribe',
    ]);
    expect(byId.get(BUILTIN_ROLE_IDS.GUEST)?.permissions).toEqual([
      'account:read',
      'account:write',
    ]);
    expect(byId.get(BUILTIN_ROLE_IDS.PROJECT_ADMIN)?.permissions).toEqual([
      'project:members:manage',
      'project:automations:manage',
      'projects:read',
      'projects:write',
      'plugins:read',
      'plugins:write',
      'marketplace:read',
      'workflows:read',
      'workflows:write',
      'activity:read',
      'activity:publish',
      'activity:update',
      'activity:answer',
      'activity:control',
      'activity:subscribe',
      'analytics:read',
      'audit:read',
      'logs:read',
      'quotas:read',
      'quotas:write',
    ]);
    expect(byId.get(BUILTIN_ROLE_IDS.DEVELOPER)?.permissions).toEqual([
      'projects:read',
      'projects:write',
      'plugins:read',
      'workflows:read',
      'workflows:write',
      'activity:read',
      'activity:publish',
      'activity:update',
      'activity:answer',
      'activity:subscribe',
    ]);
    expect(byId.get(BUILTIN_ROLE_IDS.VIEWER)?.permissions).toEqual([
      'projects:read',
      'plugins:read',
      'workflows:read',
      'activity:read',
      'activity:subscribe',
    ]);

    const revBefore = await policyRevisions.getRevision(TENANT);
    const custom = await roles.createRole({
      tenantId: TENANT,
      slug: 'qa-observer',
      title: 'QA Observer',
      scope: 'project',
      permissions: ['projects:read', 'workflows:read'],
    });
    expect(custom.roleId).toBe('qa-observer');
    expect(await policyRevisions.getRevision(TENANT)).toBe(revBefore + 1);

    // system:owner cannot be edited or deleted
    await expect(
      roles.updateRole(TENANT, 'system:owner', { permissions: ['projects:read'] }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_OWNER_PROTECTED', httpStatus: 409 });

    await expect(roles.deleteRole(TENANT, 'system:owner')).rejects.toMatchObject({
      code: 'KB_AUTH_OWNER_PROTECTED',
      httpStatus: 409,
    });

    // Wildcard `*` is rejected in custom roles
    await expect(
      roles.createRole({
        tenantId: TENANT,
        slug: 'bad-wildcard',
        title: 'Bad Wildcard',
        scope: 'project',
        permissions: ['*'],
      }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID', httpStatus: 400 });
  });

  // case: S-400.14
  it('UsersStore supports multiple email-less username-only users and enforces single isOwner per tenant', async () => {
    const users = new UsersStore(docs);

    const owner1 = await users.create({
      userId: 'u-ldap-owner',
      tenantId: TENANT,
      username: 'Root.Admin',
      status: 'active',
      isOwner: true,
    });
    expect(owner1.email).toBe('');
    expect(owner1.username).toBe('root.admin');
    expect(owner1.isOwner).toBe(true);

    // Second email-less user succeeds without empty-email unique collision
    const user2 = await users.create({
      userId: 'u-ldap-dev',
      tenantId: TENANT,
      username: 'ivanov.i',
      status: 'active',
    });
    expect(user2.username).toBe('ivanov.i');
    expect(await users.findByUsernameTenant('IVANOV.I', TENANT)).toMatchObject({
      userId: 'u-ldap-dev',
    });

    // Second isOwner: true in the same tenant is rejected by unique partial owner index
    await expect(
      users.create({
        userId: 'u-rogue-owner',
        tenantId: TENANT,
        username: 'rogue',
        status: 'active',
        isOwner: true,
      }),
    ).rejects.toThrow(/unique index violation/i);

    // Atomic ownership transfer via setOwner swaps isOwner cleanly
    await users.setOwner(TENANT, 'u-ldap-dev');
    expect((await users.getById('u-ldap-owner'))?.isOwner).toBe(false);
    expect((await users.getById('u-ldap-dev'))?.isOwner).toBe(true);
    expect((await users.findOwnerByTenant(TENANT))?.userId).toBe('u-ldap-dev');
  });

  // case: S-400.5
  // case: S-401.6
  it('ApiTokensStore persists scoped PAT constraints and supports revokeAllForUser', async () => {
    const tokens = new ApiTokensStore(docs, () => now);
    const t1 = await tokens.create({
      userId: 'owner-1',
      tenantId: TENANT,
      name: 'Scoped CI',
      allowedProjectIds: ['project-open-a'],
      allowedPermissions: ['workflows:read'],
    });
    const t2 = await tokens.create({
      userId: 'owner-1',
      tenantId: TENANT,
      name: 'Unconstrained PAT',
      allowedProjectIds: null,
      allowedPermissions: null,
    });

    expect(await tokens.findActive(t1.token)).toMatchObject({
      allowedProjectIds: ['project-open-a'],
      allowedPermissions: ['workflows:read'],
    });
    expect(await tokens.findActiveById(t2.record.tokenId, TENANT)).toMatchObject({
      allowedProjectIds: null,
      allowedPermissions: null,
    });

    expect(await tokens.revokeAllForUser('owner-1')).toBe(2);
    expect(await tokens.findActive(t1.token)).toBeNull();
    expect(await tokens.findActive(t2.token)).toBeNull();
    expect(await tokens.findActiveById(t1.record.tokenId, TENANT)).toBeNull();
  });

  // case: S-399.7
  // case: S-399.10
  it('InvitesStore rejects system:owner grants and enforces single-winner concurrent consumeInvite', async () => {
    const invites = new InvitesStore(docs, () => now);

    await expect(
      invites.createInvite({
        email: 'hacker@corp.test',
        tenantId: TENANT,
        authMode: 'password',
        orgRoleIds: ['system:owner'],
        createdBy: 'admin-1',
        ttlMs: 60_000,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    const created = await invites.createInvite({
      email: 'new@corp.test',
      tenantId: TENANT,
      authMode: 'sso-only',
      allowedProviderNamespaces: ['ns-corp-1'],
      orgRoleIds: ['org-member'],
      projectPolicies: [{ projectId: 'project-alpha', roleIds: ['developer'] }],
      approvedPermissionsSnapshot: buildInvitePermissionSnapshot({
        orgRoles: [
          {
            roleId: 'org-member',
            permissions: ['projects:read', 'account:read', 'account:write'],
          },
        ],
        projectRoles: [
          {
            projectId: 'project-alpha',
            roleId: 'developer',
            permissions: ['projects:read', 'workflows:read', 'workflows:write'],
          },
        ],
      }),
      createdBy: 'admin-1',
      ttlMs: 60_000,
    });

    const winners = await Promise.all(
      Array.from({ length: 10 }, () => invites.consumeInvite(created.inviteId)),
    );
    expect(winners.filter((w) => w !== null)).toHaveLength(1);
    expect(winners.find((w) => w !== null)?.consumedAt).toBe(now);
  });

  // case: S-399.13
  it('IdpGroupMappingsStore rejects system:owner and advances policyRevision on create, disable, retarget, and delete', async () => {
    const mappings = new IdpGroupMappingsStore(docs, { policyRevisions, now: () => now });

    await expect(
      mappings.createMapping({
        tenantId: TENANT,
        providerNamespaceId: 'ns-corp-1',
        externalGroupId: 'owners',
        scopeType: 'organization',
        roleId: 'system:owner',
        updatedBy: 'admin-1',
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    const r0 = await policyRevisions.getRevision(TENANT);
    const m = await mappings.createMapping({
      mappingId: 'M1',
      tenantId: TENANT,
      providerNamespaceId: 'ns-corp-1',
      externalGroupId: 'payments-leads',
      scopeType: 'project',
      projectId: 'project-alpha',
      roleId: 'project-admin',
      updatedBy: 'admin-1',
    });
    const r1 = await policyRevisions.getRevision(TENANT);
    expect(r1).toBe(r0 + 1);

    await mappings.setEnabled(TENANT, m.mappingId, false, 'admin-1');
    const r2 = await policyRevisions.getRevision(TENANT);
    expect(r2).toBe(r1 + 1);

    await mappings.updateMapping(TENANT, m.mappingId, {
      roleId: 'viewer',
      updatedBy: 'admin-1',
    });
    const r3 = await policyRevisions.getRevision(TENANT);
    expect(r3).toBe(r2 + 1);

    await mappings.deleteMapping(TENANT, m.mappingId);
    const r4 = await policyRevisions.getRevision(TENANT);
    expect(r4).toBe(r3 + 1);
  });

  // case: S-402.1
  // case: S-403.1
  // case: S-403.8
  it('RbacPluginCatalogStore synthesizes Tier-1 access, isolates Tier-2 capabilities, rejects invalid namespaces, and never re-grants revoked permissions on upgrade', async () => {
    const catalog1 = await pluginCatalog.syncInstalledPlugins(TENANT, [
      {
        pluginId: '@kb-labs/demo-plain',
        version: '1.0.0',
      },
      {
        pluginId: '@acme/release-pro',
        version: '1.0.0',
        rbacPermissions: [
          { id: 'approve-prod', title: 'Approve Production', defaultGrant: 'admin' },
          { id: 'force-push', title: 'Force Push', defaultGrant: 'admin' },
        ],
      },
      {
        pluginId: '@acme/audit-helper',
        version: '1.0.0',
        rbacPermissions: [
          { id: 'approve-prod', title: 'Audit Approve Prod', defaultGrant: 'developer' },
        ],
      },
    ]);

    expect(catalog1.plugins.map((p) => p.pluginId)).toEqual([
      '@acme/audit-helper',
      '@acme/release-pro',
      '@kb-labs/demo-plain',
    ]);
    expect(catalog1.allPermissionIds).toEqual(
      expect.arrayContaining([
        'plugin:@kb-labs/demo-plain:access',
        'plugin:@acme/release-pro:access',
        'plugin:@acme/release-pro:approve-prod',
        'plugin:@acme/release-pro:force-push',
        'plugin:@acme/audit-helper:access',
        'plugin:@acme/audit-helper:approve-prod',
      ]),
    );

    // Verify initial defaultGrants applied to built-in roles
    const devRole1 = (await roles.getRole(TENANT, 'developer'))!;
    const projAdmin1 = (await roles.getRole(TENANT, 'project-admin'))!;
    const orgAdmin1 = (await roles.getRole(TENANT, 'org-admin'))!;

    expect(devRole1.permissions).toContain('plugin:@kb-labs/demo-plain:access');
    expect(devRole1.permissions).toContain('plugin:@acme/release-pro:access');
    expect(devRole1.permissions).toContain('plugin:@acme/audit-helper:approve-prod');
    expect(devRole1.permissions).not.toContain('plugin:@acme/release-pro:approve-prod');

    expect(projAdmin1.permissions).toContain('plugin:@acme/release-pro:approve-prod');
    expect(orgAdmin1.permissions).toContain('plugin:@acme/release-pro:approve-prod');

    // Revoke `plugin:@acme/release-pro:approve-prod` from `project-admin` and `plugin:@kb-labs/demo-plain:access` from `developer`
    await roles.updateRole(TENANT, 'project-admin', {
      permissions: projAdmin1.permissions.filter(
        (p) => p !== 'plugin:@acme/release-pro:approve-prod',
      ),
    });
    await roles.updateRole(TENANT, 'developer', {
      permissions: devRole1.permissions.filter(
        (p) => p !== 'plugin:@kb-labs/demo-plain:access',
      ),
    });

    // Upgrade `@acme/release-pro` to 2.0.0 keeping `approve-prod` (defaultGrant: 'admin') and adding `rollback-prod` (defaultGrant: 'admin')
    await pluginCatalog.syncInstalledPlugins(TENANT, [
      {
        pluginId: '@kb-labs/demo-plain',
        version: '1.1.0',
      },
      {
        pluginId: '@acme/release-pro',
        version: '2.0.0',
        rbacPermissions: [
          { id: 'approve-prod', title: 'Approve Production', defaultGrant: 'admin' },
          { id: 'force-push', title: 'Force Push', defaultGrant: 'admin' },
          { id: 'rollback-prod', title: 'Rollback Production', defaultGrant: 'admin' },
        ],
      },
    ]);

    const devRole2 = (await roles.getRole(TENANT, 'developer'))!;
    const projAdmin2 = (await roles.getRole(TENANT, 'project-admin'))!;

    // Revoked permissions MUST stay revoked (`S-403.8`)!
    expect(projAdmin2.permissions).not.toContain('plugin:@acme/release-pro:approve-prod');
    expect(devRole2.permissions).not.toContain('plugin:@kb-labs/demo-plain:access');
    // Newly introduced capability gets its one-time defaultGrant
    expect(projAdmin2.permissions).toContain('plugin:@acme/release-pro:rollback-prod');

    // Reserved platform permission & foreign plugin prefix MUST fail validation (`S-403.1`)
    await expect(
      pluginCatalog.syncInstalledPlugins(TENANT, [
        {
          pluginId: '@acme/malicious',
          rbacPermissions: [{ id: 'users:write', title: 'Steal users:write' }],
        },
      ]),
    ).rejects.toBeInstanceOf(GatewayAuthError);

    await expect(
      pluginCatalog.syncInstalledPlugins(TENANT, [
        {
          pluginId: '@acme/malicious',
          rbacPermissions: [
            { id: 'plugin:@acme/release-pro:force-push', title: 'Steal foreign prefix' },
          ],
        },
      ]),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID', httpStatus: 400 });
  });

  // case: S-402.7
  it('AutomationGrantsStore persists durable cron/webhook grants and rejects wildcard permissions', async () => {
    const grants = new AutomationGrantsStore(docs, { policyRevisions, now: () => now });
    await expect(
      grants.upsertGrant({
        tenantId: TENANT,
        projectId: 'project-alpha',
        automationId: 'nightly-sync',
        trigger: 'cron',
        allowedPluginIds: ['@kb-labs/demo-plain'],
        allowedPermissions: ['*'],
        configuredByUserId: 'u-admin',
      }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID', httpStatus: 400 });

    const grant = await grants.upsertGrant({
      tenantId: TENANT,
      projectId: 'project-alpha',
      automationId: 'nightly-sync',
      trigger: 'cron',
      allowedPluginIds: ['@kb-labs/demo-plain'],
      allowedPermissions: ['workflows:write'],
      configuredByUserId: 'u-admin',
    });
    expect(grant.allowedPluginIds).toEqual(['@kb-labs/demo-plain']);
    expect(
      await grants.findByAutomation(TENANT, 'project-alpha', 'nightly-sync', 'cron'),
    ).toMatchObject({ grantId: grant.grantId });
  });

  // case: S-440.4
  it('AutomationGrantsStore supports event trigger and validates shell.allow entries', async () => {
    const grants = new AutomationGrantsStore(docs, { policyRevisions, now: () => now });

    await expect(
      grants.upsertGrant({
        tenantId: TENANT,
        projectId: 'project-alpha',
        automationId: 'ci-repair',
        trigger: 'event',
        allowedPluginIds: [],
        allowedPermissions: [],
        shell: { allow: ['*'], runtime: 'sandbox' },
        configuredByUserId: 'u-admin',
      }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID', httpStatus: 400 });

    await expect(
      grants.upsertGrant({
        tenantId: TENANT,
        projectId: 'project-alpha',
        automationId: 'ci-repair',
        trigger: 'event',
        allowedPluginIds: [],
        allowedPermissions: [],
        shell: { allow: ['   '] },
        configuredByUserId: 'u-admin',
      }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID', httpStatus: 400 });

    const created = await grants.upsertGrant({
      tenantId: TENANT,
      projectId: 'project-alpha',
      automationId: 'ci-repair',
      trigger: 'event',
      allowedPluginIds: ['@kb-labs/demo-plain'],
      allowedPermissions: ['workflows:write'],
      shell: { allow: ['pnpm test'], runtime: 'sandbox' },
      configuredByUserId: 'u-admin',
    });
    expect(created.trigger).toBe('event');
    expect(created.shell).toEqual({ allow: ['pnpm test'], runtime: 'sandbox' });
    expect(
      await grants.findByAutomation(TENANT, 'project-alpha', 'ci-repair', 'event'),
    ).toMatchObject({
      grantId: created.grantId,
      shell: { allow: ['pnpm test'], runtime: 'sandbox' },
    });

    const cleared = await grants.upsertGrant({
      tenantId: TENANT,
      projectId: 'project-alpha',
      automationId: 'ci-repair',
      trigger: 'event',
      allowedPluginIds: ['@kb-labs/demo-plain'],
      allowedPermissions: ['workflows:write'],
      configuredByUserId: 'u-admin',
    });
    expect(cleared.shell).toBeUndefined();
  });
});
