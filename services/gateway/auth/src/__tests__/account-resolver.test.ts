import { beforeEach, describe, expect, it } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import type { IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import { AccountResolver } from '../account-resolver.js';
import { AuthProviderInstancesStore } from '../auth-provider-instances-store.js';
import { IdpGroupMappingsStore } from '../idp-group-mappings-store.js';
import {
  InvitesStore,
  buildInvitePermissionSnapshot,
} from '../invites-store.js';
import { createPolicyPDP, type UnifiedPolicyDecisionPoint } from '../policy-pdp.js';
import { PolicyRevisionsStore } from '../policy-revisions-store.js';
import { ProjectMembershipsStore } from '../project-memberships-store.js';
import { RoleBindingsStore } from '../role-bindings-store.js';
import { RolesStore } from '../roles-store.js';
import { SecurityAuditStore } from '../security-audit-store.js';
import { UserIdentitiesStore } from '../user-identities-store.js';
import { UsersStore } from '../users-store.js';

const TENANT = 'tenant-sso';

describe('AccountResolver transactional external identity resolution (ADR-0063 §2)', () => {
  let docs: IDocumentDatabase;
  let now: number;
  let users: UsersStore;
  let userIdentities: UserIdentitiesStore;
  let authProviderInstances: AuthProviderInstancesStore;
  let invites: InvitesStore;
  let roles: RolesStore;
  let roleBindings: RoleBindingsStore;
  let projectMemberships: ProjectMembershipsStore;
  let idpGroupMappings: IdpGroupMappingsStore;
  let policyRevisions: PolicyRevisionsStore;
  let audit: SecurityAuditStore;
  let pdp: UnifiedPolicyDecisionPoint;
  let resolver: AccountResolver;

  beforeEach(async () => {
    docs = createInMemoryDocumentDatabase();
    now = 1_700_000_000_000;
    policyRevisions = new PolicyRevisionsStore(docs);
    await policyRevisions.initializeForNewTenant(TENANT);
    audit = new SecurityAuditStore(docs, () => now);
    users = new UsersStore(docs);
    userIdentities = new UserIdentitiesStore(docs, () => now);
    authProviderInstances = new AuthProviderInstancesStore(docs, {
      audit,
      policyRevisions,
      now: () => now,
    });
    invites = new InvitesStore(docs, () => now);
    roles = new RolesStore(docs, { policyRevisions });
    roleBindings = new RoleBindingsStore(docs, { policyRevisions, now: () => now });
    projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions, now: () => now });
    idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions, now: () => now });

    pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      authProviderInstances,
      policyRevisions,
      userIdentities,
      now: () => now,
    });

    resolver = new AccountResolver({
      docs,
      users,
      userIdentities,
      authProviderInstances,
      invites,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      policyRevisions,
      pdp,
      audit,
      projectExists: async (_tenantId, projectId) => projectId === 'project-alpha',
      now: () => now,
    });

    await authProviderInstances.registerOrVerifyInstance({
      providerNamespaceId: 'ns-corp-1',
      tenantId: TENANT,
      providerId: 'corp-sso',
      adapterPackageId: '@acme/corp-auth',
      issuerOrDirectoryId: 'https://idp.corp.test',
    });
    await authProviderInstances.registerOrVerifyInstance({
      providerNamespaceId: 'ns-partner-2',
      tenantId: TENANT,
      providerId: 'partner-oidc',
      adapterPackageId: '@acme/partner-auth',
      issuerOrDirectoryId: 'https://idp.partner.test',
    });

    await users.create({
      userId: 'u-owner',
      tenantId: TENANT,
      email: 'owner@corp.test',
      status: 'active',
      isOwner: true,
    });
    await projectMemberships.setProjectVisibility(TENANT, 'project-alpha', 'organization');
  });

  // case: S-399.1
  // case: S-399.2
  // case: S-399.9
  it('enforces invite-only refusal, activates passwordless SSO invite, updates unused renamed email, and isolates email collisions without account merge', async () => {
    // Uninvited SSO login fails closed with zero rows created (`S-399.1`)
    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        identity: { externalId: 'ext-100', email: 'new@corp.test', emailVerified: true },
        provisioning: { mode: 'invite-only' },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_INVALID_CREDENTIALS', httpStatus: 401 });

    expect(await users.findByEmailTenant('new@corp.test', TENANT)).toBeNull();
    expect(
      await userIdentities.findByExternalSubject(TENANT, 'ns-corp-1', 'ext-100'),
    ).toBeNull();

    // Create passwordless SSO invite granting org-member + developer on project-alpha (`S-399.1`)
    const orgMemberRole = (await roles.getRole(TENANT, 'org-member'))!;
    const developerRole = (await roles.getRole(TENANT, 'developer'))!;
    await invites.createInvite({
      email: 'new@corp.test',
      tenantId: TENANT,
      authMode: 'sso-only',
      allowedProviderNamespaces: ['ns-corp-1'],
      orgRoleIds: ['org-member'],
      projectPolicies: [{ projectId: 'project-alpha', roleIds: ['developer'] }],
      approvedPermissionsSnapshot: buildInvitePermissionSnapshot({
        orgRoles: [{ roleId: 'org-member', permissions: orgMemberRole.permissions }],
        projectRoles: [
          {
            projectId: 'project-alpha',
            roleId: 'developer',
            permissions: developerRole.permissions,
          },
        ],
      }),
      createdBy: 'u-owner',
      ttlMs: 3_600_000,
    });

    const activated = await resolver.resolve({
      tenantId: TENANT,
      providerId: 'corp-sso',
      providerNamespaceId: 'ns-corp-1',
      identity: { externalId: 'ext-100', email: 'new@corp.test', emailVerified: true },
      provisioning: { mode: 'invite-only' },
    });
    expect(activated.outcome).toBe('invite-activated');
    const u1Id = activated.user.userId;

    expect(
      (
        await pdp.enumerateScopedPermissions(
          { kind: 'human', userId: u1Id, tenantId: TENANT, assurance: 'browser-operator' },
          { projectId: 'project-alpha' },
        )
      ).permissions,
    ).toContain(PERMISSIONS.WORKFLOWS_WRITE);

    // S-399.2: Upstream email changes to unused `renamed@corp.test` -> resolves same userId and updates users.email!
    const renamed = await resolver.resolve({
      tenantId: TENANT,
      providerId: 'corp-sso',
      providerNamespaceId: 'ns-corp-1',
      identity: { externalId: 'ext-100', email: 'renamed@corp.test', emailVerified: true },
    });
    expect(renamed.user.userId).toBe(u1Id);
    expect((await users.getById(u1Id))?.email).toBe('renamed@corp.test');
    expect(await users.listByTenant(TENANT)).toHaveLength(2); // u-owner + u1

    // S-399.9: Separate user U2 owns `taken@corp.test`; U1 logs in with upstream email changed to `taken@corp.test` -> NO merge!
    const u2 = await users.create({
      userId: 'u-taken',
      tenantId: TENANT,
      email: 'taken@corp.test',
      status: 'active',
    });

    const collided = await resolver.resolve({
      tenantId: TENANT,
      providerId: 'corp-sso',
      providerNamespaceId: 'ns-corp-1',
      identity: { externalId: 'ext-100', email: 'taken@corp.test', emailVerified: true },
    });
    expect(collided.user.userId).toBe(u1Id);
    expect((await users.getById(u1Id))?.email).toBe('renamed@corp.test');
    expect((await users.getById(u2.userId))?.email).toBe('taken@corp.test');
    expect(collided.userIdentity.conflictStatus).toBe('email_collision');
    expect(collided.userIdentity.externalEmail).toBe('taken@corp.test');

    const collisionAudits = await audit.listByTenant(TENANT, {
      action: 'auth.identity.email_collision',
    });
    expect(collisionAudits).toHaveLength(1);
    expect(collisionAudits[0]?.targetId).toBe(u2.userId);
  });

  // case: S-399.3
  it('refuses automatic email linking when allowVerifiedEmailLinking is false, emailVerified is false/undefined, or target is Owner', async () => {
    await users.create({
      userId: 'u-victim',
      tenantId: TENANT,
      email: 'victim@corp.test',
      status: 'active',
    });

    // allowVerifiedEmailLinking is false on ns-partner-2
    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'partner-oidc',
        providerNamespaceId: 'ns-partner-2',
        identity: { externalId: 'ext-999', email: 'victim@corp.test', emailVerified: true },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_IDENTITY_CONFLICT', httpStatus: 403 });

    // Enable allowVerifiedEmailLinking on ns-partner-2, but test unverified email & Owner target
    await authProviderInstances.registerOrVerifyInstance({
      providerNamespaceId: 'ns-partner-2',
      tenantId: TENANT,
      providerId: 'partner-oidc',
      adapterPackageId: '@acme/partner-auth',
      issuerOrDirectoryId: 'https://idp.partner.test',
      assurancePolicy: { allowVerifiedEmailLinking: true },
    });

    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'partner-oidc',
        providerNamespaceId: 'ns-partner-2',
        identity: { externalId: 'ext-999', email: 'victim@corp.test', emailVerified: false },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_IDENTITY_CONFLICT', httpStatus: 403 });

    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'partner-oidc',
        providerNamespaceId: 'ns-partner-2',
        identity: { externalId: 'ext-owner-spoof', email: 'owner@corp.test', emailVerified: true },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_IDENTITY_CONFLICT', httpStatus: 403 });

    expect(await userIdentities.listByUser(TENANT, 'u-victim')).toHaveLength(0);
    expect(await userIdentities.listByUser(TENANT, 'u-owner')).toHaveLength(0);
  });

  // case: S-399.4
  // case: S-399.11
  it('converges 10 concurrent first-time JIT logins into exactly 1 User, blocks disallowed domains, and rolls back atomically on mid-tx failure', async () => {
    const jitConfig = {
      mode: 'jit' as const,
      allowedDomains: ['corp.test'],
      defaultOrgRoleId: 'org-member',
    };

    const tenLogins = await Promise.all(
      Array.from({ length: 10 }, () =>
        resolver.resolve({
          tenantId: TENANT,
          providerId: 'corp-sso',
          providerNamespaceId: 'ns-corp-1',
          identity: {
            externalId: 'ext-201',
            email: 'alice@corp.test',
            emailVerified: true,
          },
          provisioning: jitConfig,
        }),
      ),
    );

    const uniqueUserIds = new Set(tenLogins.map((r) => r.user.userId));
    expect(uniqueUserIds.size).toBe(1);
    expect(tenLogins.filter((r) => r.outcome === 'jit-provisioned')).toHaveLength(1);
    expect(tenLogins.filter((r) => r.outcome === 'existing-identity')).toHaveLength(9);

    // Disallowed external domain rejected with zero rows (`S-399.4`)
    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        identity: {
          externalId: 'ext-202',
          email: 'mallory@external.test',
          emailVerified: true,
        },
        provisioning: jitConfig,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_INVALID_CREDENTIALS', httpStatus: 401 });
    expect(await users.findByEmailTenant('mallory@external.test', TENANT)).toBeNull();

    // S-399.11: Injected storage failure mid-onboarding rolls back User & UserIdentity completely!
    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        identity: {
          externalId: 'ext-rollback',
          email: 'rollback@corp.test',
          emailVerified: true,
        },
        provisioning: jitConfig,
        onBeforeCommitTx: async () => {
          throw new Error('simulated mid-transaction disk failure');
        },
      }),
    ).rejects.toThrow(/simulated mid-transaction disk failure/);

    expect(await users.findByEmailTenant('rollback@corp.test', TENANT)).toBeNull();
    expect(
      await userIdentities.findByExternalSubject(TENANT, 'ns-corp-1', 'ext-rollback'),
    ).toBeNull();

    // Clean retry after rollback succeeds normally!
    const retried = await resolver.resolve({
      tenantId: TENANT,
      providerId: 'corp-sso',
      providerNamespaceId: 'ns-corp-1',
      identity: {
        externalId: 'ext-rollback',
        email: 'rollback@corp.test',
        emailVerified: true,
      },
      provisioning: jitConfig,
    });
    expect(retried.outcome).toBe('jit-provisioned');
  });

  // case: S-399.7
  // case: S-399.10
  it('blocks all 6 negative passwordless invite attacks without burning the invite and serializes concurrent SSO invite claims', async () => {
    // Non-durable issuer `u-lead` initially holds `project-admin` on project-alpha
    await users.create({
      userId: 'u-lead',
      tenantId: TENANT,
      email: 'issuer@corp.test',
      status: 'active',
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'organization',
      userId: 'u-lead',
      roleId: 'org-member',
      originType: 'manual',
      grantedBy: 'u-owner',
    });
    await projectMemberships.setMembership({
      tenantId: TENANT,
      projectId: 'project-alpha',
      userId: 'u-lead',
      mode: 'explicit',
      updatedBy: 'u-owner',
    });
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-alpha',
      userId: 'u-lead',
      roleIds: ['project-admin'],
      grantedBy: 'u-owner',
    });

    const expandableRole = await roles.createRole({
      tenantId: TENANT,
      slug: 'expandable-role',
      title: 'Expandable Role',
      scope: 'project',
      permissions: ['projects:read'],
    });

    const orgMemberRole = (await roles.getRole(TENANT, 'org-member'))!;
    const projectAdminRole = (await roles.getRole(TENANT, 'project-admin'))!;
    const inv = await invites.createInvite({
      email: 'lead@corp.test',
      tenantId: TENANT,
      authMode: 'sso-only',
      allowedProviderNamespaces: ['ns-corp-1'],
      orgRoleIds: ['org-member'],
      projectPolicies: [
        { projectId: 'project-alpha', roleIds: ['project-admin', expandableRole.roleId] },
      ],
      approvedPermissionsSnapshot: buildInvitePermissionSnapshot({
        orgRoles: [{ roleId: 'org-member', permissions: orgMemberRole.permissions }],
        projectRoles: [
          {
            projectId: 'project-alpha',
            roleId: 'project-admin',
            permissions: projectAdminRole.permissions,
          },
          {
            projectId: 'project-alpha',
            roleId: expandableRole.roleId,
            permissions: expandableRole.permissions,
          },
        ],
      }),
      durableInviteDelegation: false,
      createdBy: 'u-lead',
      ttlMs: 3_600_000,
    });

    // (a) emailVerified: undefined -> denied
    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        identity: { externalId: 'ext-lead', email: 'lead@corp.test' },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_INVALID_INVITE' });

    // (b) emailVerified: false -> denied
    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        identity: { externalId: 'ext-lead', email: 'lead@corp.test', emailVerified: false },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_INVALID_INVITE' });

    // (c) wrong provider `partner-oidc` -> denied
    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'partner-oidc',
        providerNamespaceId: 'ns-partner-2',
        identity: { externalId: 'ext-lead', email: 'lead@corp.test', emailVerified: true },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_INVALID_INVITE' });

    // (f) target role permissions expanded beyond `approvedPermissionsSnapshot` -> 403 KB_AUTH_PRIVILEGE_ESCALATION
    await roles.updateRole(TENANT, expandableRole.roleId, {
      permissions: ['projects:read', 'workflows:write'],
    });
    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        identity: { externalId: 'ext-lead', email: 'lead@corp.test', emailVerified: true },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    // Restore role permissions to snapshot, then (e) demote non-durable issuer `u-lead` to `viewer` -> 403 KB_AUTH_PRIVILEGE_ESCALATION
    await roles.updateRole(TENANT, expandableRole.roleId, {
      permissions: ['projects:read'],
    });
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-alpha',
      userId: 'u-lead',
      roleIds: ['viewer'],
      grantedBy: 'u-owner',
    });
    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        identity: { externalId: 'ext-lead', email: 'lead@corp.test', emailVerified: true },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    // Invite was NOT burned by any of the failed attempts!
    expect((await invites.findById(inv.inviteId))?.status).toBe('active');

    // S-399.10: Race two concurrent SSO callbacks with distinct externalIds claiming the same invite!
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-alpha',
      userId: 'u-lead',
      roleIds: ['project-admin'],
      grantedBy: 'u-owner',
    });

    const race = await Promise.allSettled([
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        inviteToken: inv.activationToken,
        identity: { externalId: 'ext-race-1', email: 'lead@corp.test', emailVerified: true },
      }),
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        inviteToken: inv.activationToken,
        identity: { externalId: 'ext-race-2', email: 'lead@corp.test', emailVerified: true },
      }),
    ]);

    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(race.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  // case: S-399.8
  it('blocks silent upstream issuer replacement under the same providerId until explicit Owner namespace migration', async () => {
    await expect(
      authProviderInstances.registerOrVerifyInstance({
        tenantId: TENANT,
        providerId: 'corp-sso',
        adapterPackageId: '@acme/corp-auth',
        issuerOrDirectoryId: 'https://evil-new-idp.example.test',
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_IDENTITY_CONFLICT', httpStatus: 403 });

    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        expectedIssuerOrDirectoryId: 'https://evil-new-idp.example.test',
        identity: { externalId: 'ext-201', email: 'alice@corp.test', emailVerified: true },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_IDENTITY_CONFLICT', httpStatus: 403 });
  });

  // case: S-399.5
  // case: S-399.12
  // case: S-399.13
  // case: S-399.14
  it('reconciles multi-mapping IdP groups (M1, M2) without disturbing manual bindings, handles requireFreshClaims vs omitted groups, and ignores deleted projects', async () => {
    await roles.createRole({
      tenantId: TENANT,
      slug: 'release-duty',
      title: 'Release Duty',
      scope: 'project',
      permissions: ['workflows:write'],
    });
    await projectMemberships.setProjectVisibility(TENANT, 'project-deleted', 'organization');
    await projectMemberships.markProjectDeleted(TENANT, 'project-deleted');

    await idpGroupMappings.createMapping({
      mappingId: 'M1',
      tenantId: TENANT,
      providerNamespaceId: 'ns-corp-1',
      externalGroupId: 'group-a',
      scopeType: 'project',
      projectId: 'project-alpha',
      roleId: 'release-duty',
      requireFreshClaims: false,
      maxGroupClaimAgeMs: 60_000,
      updatedBy: 'u-owner',
    });
    await idpGroupMappings.createMapping({
      mappingId: 'M2',
      tenantId: TENANT,
      providerNamespaceId: 'ns-corp-1',
      externalGroupId: 'group-b',
      scopeType: 'project',
      projectId: 'project-alpha',
      roleId: 'release-duty',
      requireFreshClaims: true,
      maxGroupClaimAgeMs: 60_000,
      updatedBy: 'u-owner',
    });
    await idpGroupMappings.createMapping({
      mappingId: 'M-deleted',
      tenantId: TENANT,
      providerNamespaceId: 'ns-corp-1',
      externalGroupId: 'group-a',
      scopeType: 'project',
      projectId: 'project-deleted',
      roleId: 'project-admin',
      updatedBy: 'u-owner',
    });

    // Provision Alice with ["group-a", "group-b"]
    const login1 = await resolver.resolve({
      tenantId: TENANT,
      providerId: 'corp-sso',
      providerNamespaceId: 'ns-corp-1',
      identity: {
        externalId: 'ext-sync-1',
        email: 'sync@corp.test',
        emailVerified: true,
        groups: ['group-a', 'group-b'],
      },
      provisioning: { mode: 'jit' },
    });
    const uid = login1.user.userId;

    // Add manual release-duty binding too (`S-399.12`)
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-alpha',
      userId: uid,
      roleId: 'release-duty',
      originType: 'manual',
      originRef: 'manual',
      grantedBy: 'u-owner',
    });

    // Deleted project mapping conferred ZERO bindings (`S-399.13`)
    expect(
      await roleBindings.listBindingsForUser(TENANT, uid, { projectId: 'project-deleted' }),
    ).toHaveLength(0);

    // Login with omitted `groups: undefined` within window (`S-399.14`):
    // M2 (`requireFreshClaims: true`) is immediately removed, while M1 (standard) and `manual` remain!
    await resolver.resolve({
      tenantId: TENANT,
      providerId: 'corp-sso',
      providerNamespaceId: 'ns-corp-1',
      identity: {
        externalId: 'ext-sync-1',
        email: 'sync@corp.test',
        emailVerified: true,
      },
    });
    const afterOmitted = await roleBindings.listBindingsForUser(TENANT, uid, {
      projectId: 'project-alpha',
    });
    expect(afterOmitted.map((b) => b.originRef).sort()).toEqual(['M1', 'manual']);

    // Login with authoritative empty `groups: []` (`S-399.5`, `S-399.12`):
    // Removes M1 while preserving `manual`!
    await resolver.resolve({
      tenantId: TENANT,
      providerId: 'corp-sso',
      providerNamespaceId: 'ns-corp-1',
      identity: {
        externalId: 'ext-sync-1',
        email: 'sync@corp.test',
        emailVerified: true,
        groups: [],
      },
    });
    const afterEmpty = await roleBindings.listBindingsForUser(TENANT, uid, {
      projectId: 'project-alpha',
    });
    expect(afterEmpty.map((b) => b.originRef)).toEqual(['manual']);
  });

  // case: S-399.3
  it('refuses automatic existing-account linking when only trustDirectoryEmail is true and emailVerified is false or absent (H2)', async () => {
    await authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT,
      providerId: 'dir-trust-idp',
      adapterPackageId: '@acme/dir-auth',
      issuerOrDirectoryId: 'https://dir.example.test',
      assurancePolicy: {
        trustDirectoryEmail: true,
        allowVerifiedEmailLinking: true,
      },
    });
    const dirNs = (
      await authProviderInstances.getByProviderId(TENANT, 'dir-trust-idp')
    )!.providerNamespaceId;

    await users.create({
      userId: 'u-existing-local',
      tenantId: TENANT,
      email: 'existing@corp.test',
      status: 'active',
    });

    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'dir-trust-idp',
        providerNamespaceId: dirNs,
        identity: {
          externalId: 'ext-unverified-1',
          email: 'existing@corp.test',
          emailVerified: false,
        },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_IDENTITY_CONFLICT', httpStatus: 403 });

    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'dir-trust-idp',
        providerNamespaceId: dirNs,
        identity: {
          externalId: 'ext-unverified-2',
          email: 'existing@corp.test',
        },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_IDENTITY_CONFLICT', httpStatus: 403 });

    // Confirm no identity link was created
    expect(
      await userIdentities.findByExternalSubject(TENANT, dirNs, 'ext-unverified-1'),
    ).toBeNull();
    expect(
      await userIdentities.findByExternalSubject(TENANT, dirNs, 'ext-unverified-2'),
    ).toBeNull();
  });

  // case: S-399.7
  it('fails closed on missing/incomplete approvedPermissionsSnapshot and legacy non-canonical keys (C3)', async () => {
    const legacyKeyInv = await invites.createInvite({
      email: 'legacy-keys@corp.test',
      tenantId: TENANT,
      authMode: 'sso-only',
      allowedProviderNamespaces: ['ns-corp-1'],
      orgRoleIds: ['org-member'],
      projectPolicies: [{ projectId: 'project-alpha', roleIds: ['developer'] }],
      approvedPermissionsSnapshot: {
        _org: ['projects:read'],
        'project-alpha': ['projects:read'],
      },
      createdBy: 'u-owner',
      ttlMs: 3_600_000,
    });

    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        inviteToken: legacyKeyInv.activationToken,
        identity: { externalId: 'ext-legacy-keys', email: 'legacy-keys@corp.test', emailVerified: true },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    const missingSnapInv = await invites.createInvite({
      email: 'missing-snap@corp.test',
      tenantId: TENANT,
      authMode: 'sso-only',
      allowedProviderNamespaces: ['ns-corp-1'],
      orgRoleIds: ['org-member'],
      createdBy: 'u-owner',
      ttlMs: 3_600_000,
    });

    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        inviteToken: missingSnapInv.activationToken,
        identity: { externalId: 'ext-missing-snap', email: 'missing-snap@corp.test', emailVerified: true },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });
  });

  // case: S-399.7
  it('fails closed with KB_AUTH_FORBIDDEN and audits when invite issuer cannot be resolved (H3)', async () => {
    const orgMemberRole = (await roles.getRole(TENANT, 'org-member'))!;
    const orphanInv = await invites.createInvite({
      email: 'orphan@corp.test',
      tenantId: TENANT,
      authMode: 'sso-only',
      allowedProviderNamespaces: ['ns-corp-1'],
      orgRoleIds: ['org-member'],
      approvedPermissionsSnapshot: buildInvitePermissionSnapshot({
        orgRoles: [{ roleId: 'org-member', permissions: orgMemberRole.permissions }],
      }),
      durableInviteDelegation: true,
      createdBy: 'u-deleted-issuer',
      ttlMs: 3_600_000,
    });

    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        inviteToken: orphanInv.activationToken,
        identity: { externalId: 'ext-orphan', email: 'orphan@corp.test', emailVerified: true },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', httpStatus: 403 });

    expect((await invites.findById(orphanInv.inviteId))?.status).toBe('active');
    const events = await audit.listByTenant(TENANT);
    expect(events.some((e) => e.action === 'auth.invite.issuer_missing')).toBe(true);
  });

  it('R2-C1: findById and unlinkIdentity enforce tenantId + non-empty userId ownership', async () => {
    await users.create({
      userId: 'u-a',
      tenantId: TENANT,
      email: 'a@corp.test',
      status: 'active',
    });
    await users.create({
      userId: 'u-b',
      tenantId: TENANT,
      email: 'b@corp.test',
      status: 'active',
    });
    const idA = await userIdentities.create({
      tenantId: TENANT,
      userId: 'u-a',
      providerNamespaceId: 'ns-corp-1',
      providerId: 'corp-sso',
      externalId: 'ext-a',
    });

    expect((await userIdentities.findById(TENANT, idA.identityId))?.userId).toBe('u-a');
    expect(await userIdentities.findById('other-tenant', idA.identityId)).toBeNull();

    // Missing / empty userId fails closed
    await expect(
      userIdentities.unlinkIdentity(TENANT, idA.identityId, { userId: '   ' }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID', httpStatus: 400 });

    // Wrong userId cannot unlink u-a's identity
    expect(await userIdentities.unlinkIdentity(TENANT, idA.identityId, { userId: 'u-b' })).toBe(
      false,
    );
    expect(await userIdentities.findById(TENANT, idA.identityId)).not.toBeNull();

    // Owning userId unlinks cleanly
    expect(await userIdentities.unlinkIdentity(TENANT, idA.identityId, { userId: 'u-a' })).toBe(
      true,
    );
    expect(await userIdentities.findById(TENANT, idA.identityId)).toBeNull();
  });

  it('R2-M1: project-only SSO invite validates and grants implicit org-member role consistently', async () => {
    const orgMemberRole = (await roles.getRole(TENANT, 'org-member'))!;
    const developerRole = (await roles.getRole(TENANT, 'developer'))!;

    const missingOrgSnap = await invites.createInvite({
      email: 'projonly-bad@corp.test',
      tenantId: TENANT,
      authMode: 'sso-only',
      allowedProviderNamespaces: ['ns-corp-1'],
      projectPolicies: [{ projectId: 'project-alpha', roleIds: ['developer'] }],
      approvedPermissionsSnapshot: buildInvitePermissionSnapshot({
        projectRoles: [
          {
            projectId: 'project-alpha',
            roleId: 'developer',
            permissions: developerRole.permissions,
          },
        ],
      }),
      createdBy: 'u-owner',
      ttlMs: 3_600_000,
    });

    await expect(
      resolver.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        inviteToken: missingOrgSnap.activationToken,
        identity: { externalId: 'ext-po-bad', email: 'projonly-bad@corp.test', emailVerified: true },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    const validProjOnly = await invites.createInvite({
      email: 'projonly-ok@corp.test',
      tenantId: TENANT,
      authMode: 'sso-only',
      allowedProviderNamespaces: ['ns-corp-1'],
      projectPolicies: [{ projectId: 'project-alpha', roleIds: ['developer'] }],
      approvedPermissionsSnapshot: buildInvitePermissionSnapshot({
        orgRoles: [{ roleId: 'org-member', permissions: orgMemberRole.permissions }],
        projectRoles: [
          {
            projectId: 'project-alpha',
            roleId: 'developer',
            permissions: developerRole.permissions,
          },
        ],
      }),
      createdBy: 'u-owner',
      ttlMs: 3_600_000,
    });

    const activated = await resolver.resolve({
      tenantId: TENANT,
      providerId: 'corp-sso',
      providerNamespaceId: 'ns-corp-1',
      inviteToken: validProjOnly.activationToken,
      identity: { externalId: 'ext-po-ok', email: 'projonly-ok@corp.test', emailVerified: true },
    });
    const bindings = await roleBindings.listBindingsForUser(TENANT, activated.user.userId);
    expect(bindings.some((b) => b.scopeType === 'organization' && b.roleId === 'org-member')).toBe(
      true,
    );
    expect(
      bindings.some(
        (b) =>
          b.scopeType === 'project' && b.projectId === 'project-alpha' && b.roleId === 'developer',
      ),
    ).toBe(true);
  });

  it('R3-H7: rejects invite targeting an unknown project with KB_RUNTIME_RESOURCE_NOT_FOUND when projectExists returns false', async () => {
    const orgMemberRole = (await roles.getRole(TENANT, 'org-member'))!;
    const developerRole = (await roles.getRole(TENANT, 'developer'))!;
    const resolverWithProjectCheck = new AccountResolver({
      docs,
      users,
      userIdentities,
      authProviderInstances,
      invites,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      policyRevisions,
      pdp,
      audit,
      projectExists: async (_tenantId, projectId) => projectId === 'project-alpha',
      now: () => now,
    });

    const inv = await invites.createInvite({
      email: 'missing-proj@corp.test',
      tenantId: TENANT,
      authMode: 'sso-only',
      allowedProviderNamespaces: ['ns-corp-1'],
      projectPolicies: [{ projectId: 'project-unknown', roleIds: ['developer'] }],
      approvedPermissionsSnapshot: buildInvitePermissionSnapshot({
        orgRoles: [{ roleId: 'org-member', permissions: orgMemberRole.permissions }],
        projectRoles: [
          {
            projectId: 'project-unknown',
            roleId: 'developer',
            permissions: developerRole.permissions,
          },
        ],
      }),
      createdBy: 'u-owner',
      ttlMs: 3_600_000,
    });

    await expect(
      resolverWithProjectCheck.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        inviteToken: inv.activationToken,
        identity: {
          externalId: 'ext-missing-proj',
          email: 'missing-proj@corp.test',
          emailVerified: true,
        },
      }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_RESOURCE_NOT_FOUND', httpStatus: 404 });

    expect((await invites.findById(inv.inviteId))?.status).toBe('active');
  });

  it('R4-H2: fails closed when projectExists is missing or project disappears without tombstone', async () => {
    const orgMemberRole = (await roles.getRole(TENANT, 'org-member'))!;
    const developerRole = (await roles.getRole(TENANT, 'developer'))!;
    const existingProjects = new Set<string>(['project-alpha']);

    const resolverWithoutChecker = new AccountResolver({
      docs,
      users,
      userIdentities,
      authProviderInstances,
      invites,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      policyRevisions,
      pdp,
      audit,
      now: () => now,
    });

    const resolverWithMutableProjects = new AccountResolver({
      docs,
      users,
      userIdentities,
      authProviderInstances,
      invites,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      policyRevisions,
      pdp,
      audit,
      projectExists: async (_tenantId, projectId) => existingProjects.has(projectId),
      now: () => now,
    });

    const inv = await invites.createInvite({
      email: 'vanished-proj@corp.test',
      tenantId: TENANT,
      authMode: 'sso-only',
      allowedProviderNamespaces: ['ns-corp-1'],
      projectPolicies: [{ projectId: 'project-alpha', roleIds: ['developer'] }],
      approvedPermissionsSnapshot: buildInvitePermissionSnapshot({
        orgRoles: [{ roleId: 'org-member', permissions: orgMemberRole.permissions }],
        projectRoles: [
          {
            projectId: 'project-alpha',
            roleId: 'developer',
            permissions: developerRole.permissions,
          },
        ],
      }),
      createdBy: 'u-owner',
      ttlMs: 3_600_000,
    });

    // Missing projectExists checker must fail closed
    await expect(
      resolverWithoutChecker.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        inviteToken: inv.activationToken,
        identity: {
          externalId: 'ext-vanished-1',
          email: 'vanished-proj@corp.test',
          emailVerified: true,
        },
      }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_RESOURCE_NOT_FOUND', httpStatus: 404 });

    expect((await invites.findById(inv.inviteId))?.status).toBe('active');
    expect(await users.findByEmailTenant('vanished-proj@corp.test', TENANT)).toBeNull();
    expect(await roleBindings.listBindingsByTenant(TENANT, { originRef: `invite:${inv.inviteId}` })).toHaveLength(0);

    // Project removed from authoritative registry with NO deleted-project tombstone
    existingProjects.delete('project-alpha');
    await expect(
      resolverWithMutableProjects.resolve({
        tenantId: TENANT,
        providerId: 'corp-sso',
        providerNamespaceId: 'ns-corp-1',
        inviteToken: inv.activationToken,
        identity: {
          externalId: 'ext-vanished-2',
          email: 'vanished-proj@corp.test',
          emailVerified: true,
        },
      }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_RESOURCE_NOT_FOUND', httpStatus: 404 });

    expect((await invites.findById(inv.inviteId))?.status).toBe('active');
    expect(await users.findByEmailTenant('vanished-proj@corp.test', TENANT)).toBeNull();
    expect(await roleBindings.listBindingsByTenant(TENANT, { originRef: `invite:${inv.inviteId}` })).toHaveLength(0);
  });
});
