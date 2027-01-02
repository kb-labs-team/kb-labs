import { beforeEach, describe, expect, it } from 'vitest';
import { PERMISSIONS, WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import type { IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import {
  evaluateStorageCleanupAccess,
  hasHumanAssurance,
  isInstallationOperator,
  requireInstallationOperator,
  type InstallationOperatorCandidate,
} from '../iam-guards.js';
import { MembershipsStore } from '../memberships-store.js';
import { createPolicyPDP, type UnifiedPolicyDecisionPoint } from '../policy-pdp.js';
import { PolicyRevisionsStore } from '../policy-revisions-store.js';
import { ProjectMembershipsStore } from '../project-memberships-store.js';
import { GatewayAuthError } from '../rbac-errors.js';
import { runRbacStartupMigration } from '../rbac-migration.js';
import { RoleBindingsStore } from '../role-bindings-store.js';
import {
  BUILTIN_ROLE_IDS,
  DEVELOPER_DEFAULT_PERMISSIONS,
  GUEST_DEFAULT_PERMISSIONS,
  ORG_ADMIN_DEFAULT_PERMISSIONS,
  ORG_MEMBER_DEFAULT_PERMISSIONS,
  PROJECT_ADMIN_DEFAULT_PERMISSIONS,
  RolesStore,
  VIEWER_DEFAULT_PERMISSIONS,
} from '../roles-store.js';
import { UsersStore } from '../users-store.js';

const TENANT = 'tenant-quotas';
const PROJECT_ORG = 'proj-org-visible';
const PROJECT_PRIVATE = 'proj-private';

function expectForbidden(fn: () => void): void {
  try {
    fn();
    expect.unreachable('Expected GatewayAuthError KB_AUTH_FORBIDDEN to be thrown');
  } catch (err) {
    expect(err).toBeInstanceOf(GatewayAuthError);
    const authErr = err as GatewayAuthError;
    expect(authErr.code).toBe('KB_AUTH_FORBIDDEN');
    expect(authErr.httpStatus).toBe(403);
  }
}

describe('ADR-0076 Quotas RBAC, Installation Operator Guard, and Storage Cleanup Matrix', () => {
  let docs: IDocumentDatabase;
  let now: number;
  let users: UsersStore;
  let memberships: MembershipsStore;
  let roles: RolesStore;
  let roleBindings: RoleBindingsStore;
  let projectMemberships: ProjectMembershipsStore;
  let policyRevisions: PolicyRevisionsStore;
  let pdp: UnifiedPolicyDecisionPoint;

  beforeEach(() => {
    docs = createInMemoryDocumentDatabase();
    now = 1_700_000_000_000;
    policyRevisions = new PolicyRevisionsStore(docs);
    users = new UsersStore(docs);
    memberships = new MembershipsStore(docs);
    roles = new RolesStore(docs, { policyRevisions });
    roleBindings = new RoleBindingsStore(docs, { policyRevisions, now: () => now });
    projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions, now: () => now });
    pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      now: () => now,
    });
  });

  describe('built-in role default permissions', () => {
    it('grants quotas:read and quotas:write to org-admin and project-admin only', () => {
      expect(ORG_ADMIN_DEFAULT_PERMISSIONS).toContain(PERMISSIONS.QUOTAS_READ);
      expect(ORG_ADMIN_DEFAULT_PERMISSIONS).toContain(PERMISSIONS.QUOTAS_WRITE);
      expect(PROJECT_ADMIN_DEFAULT_PERMISSIONS).toContain(PERMISSIONS.QUOTAS_READ);
      expect(PROJECT_ADMIN_DEFAULT_PERMISSIONS).toContain(PERMISSIONS.QUOTAS_WRITE);

      for (const nonQuotaRole of [
        DEVELOPER_DEFAULT_PERMISSIONS,
        VIEWER_DEFAULT_PERMISSIONS,
        ORG_MEMBER_DEFAULT_PERMISSIONS,
        GUEST_DEFAULT_PERMISSIONS,
      ]) {
        expect(nonQuotaRole).not.toContain(PERMISSIONS.QUOTAS_READ);
        expect(nonQuotaRole).not.toContain(PERMISSIONS.QUOTAS_WRITE);
      }
    });
  });

  describe('idempotent startup migration', () => {
    it('adds missing quotas:read/write to existing org-admin and project-admin without touching custom roles or system:owner', async () => {
      const owner = await users.create({
        userId: 'u-owner',
        tenantId: TENANT,
        email: 'owner@example.com',
        displayName: 'Owner',
        status: 'active',
        isOwner: true,
      });
      await roles.ensureBuiltInRoles(TENANT);
      await policyRevisions.ensureRevision(TENANT);
      await roleBindings.addBinding(
        {
          tenantId: TENANT,
          scopeType: 'organization',
          userId: owner.userId,
          roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
          originType: 'system',
          originRef: 'system:owner',
          grantedBy: 'system:test',
        },
        { bumpRevision: false },
      );

      // Simulate pre-ADR-0076 built-in roles missing quotas:read and quotas:write
      const orgAdminBefore = (await roles.getRole(TENANT, BUILTIN_ROLE_IDS.ORG_ADMIN))!;
      const projectAdminBefore = (await roles.getRole(TENANT, BUILTIN_ROLE_IDS.PROJECT_ADMIN))!;
      await roles.updateRole(
        TENANT,
        BUILTIN_ROLE_IDS.ORG_ADMIN,
        {
          permissions: orgAdminBefore.permissions.filter(
            (p) => p !== PERMISSIONS.QUOTAS_READ && p !== PERMISSIONS.QUOTAS_WRITE,
          ),
        },
        { bumpRevision: false },
      );
      await roles.updateRole(
        TENANT,
        BUILTIN_ROLE_IDS.PROJECT_ADMIN,
        {
          permissions: projectAdminBefore.permissions.filter(
            (p) => p !== PERMISSIONS.QUOTAS_READ && p !== PERMISSIONS.QUOTAS_WRITE,
          ),
        },
        { bumpRevision: false },
      );

      // Create a custom role that must NOT be modified by startup migration
      const customRole = await roles.createRole(
        {
          tenantId: TENANT,
          slug: 'billing-observer',
          title: 'Billing Observer',
          scope: 'project',
          permissions: [PERMISSIONS.ANALYTICS_READ],
        },
        { bumpRevision: false },
      );

      // Helper itself must also refuse custom roles and system:owner
      expect(
        await roles.addPermissionsToRoleIfMissing(
          TENANT,
          customRole.roleId as typeof BUILTIN_ROLE_IDS.ORG_ADMIN,
          [PERMISSIONS.QUOTAS_READ],
        ),
      ).toBe(false);
      expect(
        await roles.addPermissionsToRoleIfMissing(TENANT, BUILTIN_ROLE_IDS.SYSTEM_OWNER, [
          PERMISSIONS.QUOTAS_READ,
        ]),
      ).toBe(false);

      const preMigPolicyRev = await policyRevisions.getRevision(TENANT);
      const preMigOrgAdminRev = (await roles.getRole(TENANT, BUILTIN_ROLE_IDS.ORG_ADMIN))!.revision;
      const preMigProjAdminRev = (await roles.getRole(TENANT, BUILTIN_ROLE_IDS.PROJECT_ADMIN))!
        .revision;

      // First migration run adds quotas:read + quotas:write
      const report1 = await runRbacStartupMigration({
        docs,
        users,
        memberships,
        roles,
        roleBindings,
        policyRevisions,
      });
      expect(report1.tenants).toHaveLength(1);
      expect(report1.tenants[0]!.status).toBe('already-owned');

      const orgAdminAfter1 = (await roles.getRole(TENANT, BUILTIN_ROLE_IDS.ORG_ADMIN))!;
      const projectAdminAfter1 = (await roles.getRole(TENANT, BUILTIN_ROLE_IDS.PROJECT_ADMIN))!;
      const ownerRoleAfter1 = (await roles.getRole(TENANT, BUILTIN_ROLE_IDS.SYSTEM_OWNER))!;
      const customRoleAfter1 = (await roles.getRole(TENANT, customRole.roleId))!;
      const policyRevAfter1 = await policyRevisions.getRevision(TENANT);

      expect(orgAdminAfter1.permissions).toContain(PERMISSIONS.QUOTAS_READ);
      expect(orgAdminAfter1.permissions).toContain(PERMISSIONS.QUOTAS_WRITE);
      expect(projectAdminAfter1.permissions).toContain(PERMISSIONS.QUOTAS_READ);
      expect(projectAdminAfter1.permissions).toContain(PERMISSIONS.QUOTAS_WRITE);
      expect(orgAdminAfter1.revision).toBe(preMigOrgAdminRev + 1);
      expect(projectAdminAfter1.revision).toBe(preMigProjAdminRev + 1);
      expect(policyRevAfter1).toBe(preMigPolicyRev + 1);

      expect(ownerRoleAfter1.permissions).toEqual([WILDCARD_PERMISSION]);
      expect(ownerRoleAfter1.revision).toBe(1);
      expect(customRoleAfter1.permissions).toEqual([PERMISSIONS.ANALYTICS_READ]);
      expect(customRoleAfter1.revision).toBe(customRole.revision);

      // Second migration run is a no-op (no revision bumps)
      await runRbacStartupMigration({
        docs,
        users,
        memberships,
        roles,
        roleBindings,
        policyRevisions,
      });

      const orgAdminAfter2 = (await roles.getRole(TENANT, BUILTIN_ROLE_IDS.ORG_ADMIN))!;
      const projectAdminAfter2 = (await roles.getRole(TENANT, BUILTIN_ROLE_IDS.PROJECT_ADMIN))!;
      const policyRevAfter2 = await policyRevisions.getRevision(TENANT);

      expect(orgAdminAfter2.revision).toBe(orgAdminAfter1.revision);
      expect(projectAdminAfter2.revision).toBe(projectAdminAfter1.revision);
      expect(policyRevAfter2).toBe(policyRevAfter1);
    });
  });

  describe('hasHumanAssurance & requireInstallationOperator', () => {
    const machineTokens: InstallationOperatorCandidate[] = [
      {
        kind: 'pat',
        tokenId: 'kbl_pat_1',
        ownerUserId: 'u-ops',
        tenantId: TENANT,
        allowedProjectIds: null,
        allowedPermissions: null,
        isInstallationOperator: true,
      },
      {
        kind: 'platform-app',
        appId: 'kbl_app_1',
        tenantId: TENANT,
        isInstallationOperator: true,
      },
      {
        kind: 'host-runner',
        hostId: 'kbl_host_1',
        tenantId: TENANT,
        isInstallationOperator: true,
      },
      {
        kind: 'automation',
        automationId: 'auto-1',
        tenantId: TENANT,
        projectId: PROJECT_ORG,
        trigger: 'cron',
        isInstallationOperator: true,
      },
      {
        kind: 'machine',
        machineId: 'mach-1',
        tenantId: TENANT,
        isInstallationOperator: true,
      },
    ];

    it('verifies human assurance and denies all machine tokens', () => {
      expect(
        hasHumanAssurance({
          kind: 'human',
          userId: 'u-1',
          tenantId: TENANT,
          source: 'browser-session',
          assurance: 'browser-operator',
        }),
      ).toBe(true);
      expect(
        hasHumanAssurance({
          kind: 'human',
          userId: 'u-1',
          tenantId: TENANT,
          source: 'browser-session',
          assurance: 'owner-reauthenticated',
        }),
      ).toBe(true);
      expect(
        hasHumanAssurance({
          kind: 'human',
          userId: 'u-1',
          tenantId: TENANT,
          source: 'cli-session',
          assurance: 'human-session',
        }),
      ).toBe(true);
      expect(
        hasHumanAssurance({
          kind: 'human',
          userId: 'u-1',
          tenantId: TENANT,
          source: 'cli-session',
          assurance: 'none',
        }),
      ).toBe(false);
      expect(
        hasHumanAssurance({
          kind: 'human',
          userId: 'u-1',
          tenantId: TENANT,
          source: 'browser-session',
          assurance: 'human-session',
        }),
      ).toBe(false);
      expect(
        hasHumanAssurance({
          kind: 'proxy-session',
          userId: 'u-1',
          tenantId: TENANT,
          providerNamespaceId: 'ns-1',
          assurance: 'human-session',
        }),
      ).toBe(false);
      expect(
        hasHumanAssurance({
          kind: 'proxy-session',
          userId: 'u-1',
          tenantId: TENANT,
          providerNamespaceId: 'ns-1',
          assurance: 'browser-operator',
        }),
      ).toBe(true);
      expect(
        hasHumanAssurance({
          kind: 'local',
          principalId: 'local-op',
          tenantId: 'local',
        }),
      ).toBe(true);
      expect(
        hasHumanAssurance({
          kind: 'local',
          principalId: 'local-op',
          tenantId: 'local',
          assurance: 'none',
        }),
      ).toBe(false);

      for (const token of machineTokens) {
        expect(hasHumanAssurance(token)).toBe(false);
      }
    });

    it('denies tenant system:owner (*), org-admin, local, and machine tokens on multiTenant: true hosts', () => {
      const tenantOwner: InstallationOperatorCandidate = {
        kind: 'human',
        userId: 'u-tenant-owner',
        tenantId: TENANT,
        source: 'browser-session',
        assurance: 'owner-reauthenticated',
        isOwner: true,
      };
      const orgAdmin: InstallationOperatorCandidate = {
        kind: 'human',
        userId: 'u-org-admin',
        tenantId: TENANT,
        source: 'browser-session',
        assurance: 'browser-operator',
        isOwner: false,
      };
      const localPrincipal: InstallationOperatorCandidate = {
        kind: 'local',
        principalId: 'local-op',
        tenantId: 'local',
      };
      const flaggedOperator: InstallationOperatorCandidate = {
        kind: 'human',
        userId: 'u-inst-flag',
        tenantId: TENANT,
        source: 'browser-session',
        assurance: 'browser-operator',
        isInstallationOperator: true,
      };
      const listedOperator: InstallationOperatorCandidate = {
        kind: 'human',
        userId: 'u-inst-list',
        tenantId: TENANT,
        source: 'cli-session',
        assurance: 'human-session',
      };
      const lowAssuranceFlaggedOperator: InstallationOperatorCandidate = {
        kind: 'human',
        userId: 'u-inst-low',
        tenantId: TENANT,
        source: 'browser-session',
        assurance: 'human-session',
        isInstallationOperator: true,
      };

      const opts = {
        multiTenant: true,
        installationOperatorIds: ['u-inst-list', 'kbl_pat_1', 'kbl_app_1', 'kbl_host_1', 'auto-1'],
      };

      // Denied on multiTenant: true
      expect(isInstallationOperator(tenantOwner, opts)).toBe(false);
      expectForbidden(() => requireInstallationOperator(tenantOwner, opts));
      expect(isInstallationOperator(orgAdmin, opts)).toBe(false);
      expectForbidden(() => requireInstallationOperator(orgAdmin, opts));
      expect(isInstallationOperator(localPrincipal, opts)).toBe(false);
      expectForbidden(() => requireInstallationOperator(localPrincipal, opts));
      expect(isInstallationOperator(lowAssuranceFlaggedOperator, opts)).toBe(false);
      expectForbidden(() => requireInstallationOperator(lowAssuranceFlaggedOperator, opts));

      for (const token of machineTokens) {
        expect(isInstallationOperator(token, opts)).toBe(false);
        expectForbidden(() => requireInstallationOperator(token, opts));
      }

      // Allowed on multiTenant: true
      expect(isInstallationOperator(flaggedOperator, opts)).toBe(true);
      expect(() => requireInstallationOperator(flaggedOperator, opts)).not.toThrow();
      expect(isInstallationOperator(listedOperator, opts)).toBe(true);
      expect(() => requireInstallationOperator(listedOperator, opts)).not.toThrow();
    });

    it('allows human local and owner operators on single-tenant/local hosts while denying machine tokens and non-owners', () => {
      const opts = { multiTenant: false };

      const localOp: InstallationOperatorCandidate = {
        kind: 'local',
        principalId: 'local-op',
        tenantId: 'local',
      };
      const ownerOp: InstallationOperatorCandidate = {
        kind: 'human',
        userId: 'u-owner',
        tenantId: TENANT,
        source: 'browser-session',
        assurance: 'browser-operator',
        isOwner: true,
      };
      const regularUser: InstallationOperatorCandidate = {
        kind: 'human',
        userId: 'u-dev',
        tenantId: TENANT,
        source: 'browser-session',
        assurance: 'browser-operator',
        isOwner: false,
      };

      expect(isInstallationOperator(localOp, opts)).toBe(true);
      expect(() => requireInstallationOperator(localOp, opts)).not.toThrow();
      expect(isInstallationOperator(ownerOp, opts)).toBe(true);
      expect(() => requireInstallationOperator(ownerOp, opts)).not.toThrow();

      expect(isInstallationOperator(regularUser, opts)).toBe(false);
      expectForbidden(() => requireInstallationOperator(regularUser, opts));

      for (const token of machineTokens) {
        expect(isInstallationOperator(token, opts)).toBe(false);
        expectForbidden(() => requireInstallationOperator(token, opts));
      }
    });
  });

  describe('evaluateStorageCleanupAccess effective PDP matrix', () => {
    it('matches exact ADR-0076 Rev 10 matrix across direct and PDP-evaluated project scopes', async () => {
      // Direct permission-set checks
      expect(
        evaluateStorageCleanupAccess({ effectivePermissions: [PERMISSIONS.QUOTAS_WRITE] }),
      ).toEqual({
        canViewBreakdown: false,
        canDeletePrefixes: false,
      });
      expect(
        evaluateStorageCleanupAccess({
          effectivePermissions: [PERMISSIONS.QUOTAS_READ, PERMISSIONS.QUOTAS_WRITE],
        }),
      ).toEqual({
        canViewBreakdown: true,
        canDeletePrefixes: false,
      });
      expect(evaluateStorageCleanupAccess({ permissions: [WILDCARD_PERMISSION] })).toEqual({
        canViewBreakdown: true,
        canDeletePrefixes: true,
      });

      // Full PDP evaluation across real roles & project visibility
      await roles.ensureBuiltInRoles(TENANT);
      await policyRevisions.ensureRevision(TENANT);
      await projectMemberships.setProjectVisibility(TENANT, PROJECT_ORG, 'organization');
      await projectMemberships.setProjectVisibility(TENANT, PROJECT_PRIVATE, 'private');

      const quotaWriteOnlyRole = await roles.createRole({
        tenantId: TENANT,
        slug: 'quota-writer',
        title: 'Quota Writer',
        scope: 'project',
        permissions: [PERMISSIONS.QUOTAS_WRITE],
      });
      const quotaRWOnlyRole = await roles.createRole({
        tenantId: TENANT,
        slug: 'quota-manager',
        title: 'Quota Manager',
        scope: 'project',
        permissions: [PERMISSIONS.QUOTAS_READ, PERMISSIONS.QUOTAS_WRITE],
      });

      const createUserWithRoles = async (
        key: string,
        orgRole?: string,
        projectGrants?: Array<{ projectId: string; mode: 'explicit' | 'inherit'; roleId?: string }>,
      ) => {
        const user = await users.create({
          userId: `u-${key}`,
          tenantId: TENANT,
          email: `${key}@example.com`,
          displayName: key,
          status: 'active',
        });
        if (orgRole) {
          await roleBindings.addBinding({
            tenantId: TENANT,
            scopeType: 'organization',
            userId: user.userId,
            roleId: orgRole,
            originType: 'manual',
            originRef: 'test',
            grantedBy: 'system:test',
          });
        }
        for (const grant of projectGrants ?? []) {
          await projectMemberships.setMembership({
            tenantId: TENANT,
            projectId: grant.projectId,
            userId: user.userId,
            mode: grant.mode,
            updatedBy: 'system:test',
          });
          if (grant.roleId) {
            await roleBindings.addBinding({
              tenantId: TENANT,
              scopeType: 'project',
              projectId: grant.projectId,
              userId: user.userId,
              roleId: grant.roleId,
              originType: 'manual',
              originRef: 'test',
              grantedBy: 'system:test',
            });
          }
        }
        return {
          kind: 'human' as const,
          userId: user.userId,
          tenantId: TENANT,
          source: 'browser-session' as const,
          assurance: 'browser-operator' as const,
        };
      };

      const viewer = await createUserWithRoles('viewer', BUILTIN_ROLE_IDS.GUEST, [
        { projectId: PROJECT_ORG, mode: 'explicit', roleId: BUILTIN_ROLE_IDS.VIEWER },
      ]);
      const developer = await createUserWithRoles('developer', BUILTIN_ROLE_IDS.GUEST, [
        { projectId: PROJECT_ORG, mode: 'explicit', roleId: BUILTIN_ROLE_IDS.DEVELOPER },
      ]);
      const projectAdmin = await createUserWithRoles('project-admin', BUILTIN_ROLE_IDS.GUEST, [
        { projectId: PROJECT_ORG, mode: 'explicit', roleId: BUILTIN_ROLE_IDS.PROJECT_ADMIN },
      ]);
      const quotasWriteOnly = await createUserWithRoles('quotas-write', BUILTIN_ROLE_IDS.GUEST, [
        { projectId: PROJECT_ORG, mode: 'explicit', roleId: quotaWriteOnlyRole.roleId },
      ]);
      const quotasRW = await createUserWithRoles('quotas-rw', BUILTIN_ROLE_IDS.GUEST, [
        { projectId: PROJECT_ORG, mode: 'explicit', roleId: quotaRWOnlyRole.roleId },
      ]);
      const orgMemberInherited = await createUserWithRoles(
        'org-member-inherited',
        BUILTIN_ROLE_IDS.ORG_MEMBER,
      );
      const orgMemberExcluded = await createUserWithRoles(
        'org-member-excluded',
        BUILTIN_ROLE_IDS.ORG_MEMBER,
        [{ projectId: PROJECT_ORG, mode: 'explicit' }],
      );
      const guest = await createUserWithRoles('guest', BUILTIN_ROLE_IDS.GUEST);

      const check = async (
        principal: Parameters<UnifiedPolicyDecisionPoint['enumerateScopedPermissions']>[0],
        projectId = PROJECT_ORG,
      ) => evaluateStorageCleanupAccess(await pdp.enumerateScopedPermissions(principal, { projectId }));

      expect(await check(viewer)).toEqual({ canViewBreakdown: true, canDeletePrefixes: false });
      expect(await check(developer)).toEqual({ canViewBreakdown: true, canDeletePrefixes: true });
      expect(await check(projectAdmin)).toEqual({
        canViewBreakdown: true,
        canDeletePrefixes: true,
      });
      expect(await check(quotasWriteOnly)).toEqual({
        canViewBreakdown: false,
        canDeletePrefixes: false,
      });
      expect(await check(quotasRW)).toEqual({ canViewBreakdown: true, canDeletePrefixes: false });
      // Default `defaultProjectRoleId` is `developer` -> inherited org-member gets projects:read + projects:write
      expect(await check(orgMemberInherited, PROJECT_ORG)).toEqual({
        canViewBreakdown: true,
        canDeletePrefixes: true,
      });
      expect(await check(orgMemberInherited, PROJECT_PRIVATE)).toEqual({
        canViewBreakdown: false,
        canDeletePrefixes: false,
      });
      expect(await check(orgMemberExcluded, PROJECT_ORG)).toEqual({
        canViewBreakdown: false,
        canDeletePrefixes: false,
      });
      expect(await check(guest, PROJECT_ORG)).toEqual({
        canViewBreakdown: false,
        canDeletePrefixes: false,
      });
    });
  });
});
