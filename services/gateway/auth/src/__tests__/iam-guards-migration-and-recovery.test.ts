import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PERMISSIONS,
  type AuthenticatedPrincipal,
  type HumanPrincipal,
} from '@kb-labs/core-contracts';
import {
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import type { IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import { ApiTokensStore } from '../api-tokens-store.js';
import { AuthProviderInstancesStore } from '../auth-provider-instances-store.js';
import { CredentialsStore } from '../credentials-store.js';
import {
  assertIamImpactAllowed,
  assertMinimumAssurance,
  assertOwnerMutationAllowed,
} from '../iam-guards.js';
import { IdpGroupMappingsStore } from '../idp-group-mappings-store.js';
import { MembershipsStore } from '../memberships-store.js';
import { createPolicyPDP, type UnifiedPolicyDecisionPoint } from '../policy-pdp.js';
import { PolicyRevisionsStore } from '../policy-revisions-store.js';
import { ProjectMembershipsStore } from '../project-memberships-store.js';
import { createRateLimiter } from '../rate-limit.js';
import { RbacPluginCatalogStore } from '../rbac-plugin-catalog-store.js';
import {
  RBAC_MIGRATION_STATE_COLLECTION,
  runRbacStartupMigration,
  type RbacMigrationStateDoc,
} from '../rbac-migration.js';
import {
  RECOVERY_SESSION_TTL_MS,
  exchangeRecoveryCode,
  recoverOwner,
  resolveOwnerRecoveryFilePath,
  sweepExpiredOwnerRecoveryArtifacts,
} from '../recover-owner.js';
import { RecoveryTokensStore } from '../recovery-tokens-store.js';
import { RoleBindingsStore } from '../role-bindings-store.js';
import { RolesStore } from '../roles-store.js';
import { SecurityAuditStore } from '../security-audit-store.js';
import { SessionsStore } from '../sessions-store.js';
import { UserIdentitiesStore } from '../user-identities-store.js';
import { UsersStore } from '../users-store.js';

const TENANT = 'tenant-sec';

describe('IAM Guards, Full-Impact Privilege Ceiling, Non-Guessing Migration, and Exclusive 0600 Recovery', () => {
  let docs: IDocumentDatabase;
  let now: number;
  let tmpDirs: string[];
  let users: UsersStore;
  let roles: RolesStore;
  let roleBindings: RoleBindingsStore;
  let projectMemberships: ProjectMembershipsStore;
  let idpGroupMappings: IdpGroupMappingsStore;
  let authProviderInstances: AuthProviderInstancesStore;
  let policyRevisions: PolicyRevisionsStore;
  let pluginCatalog: RbacPluginCatalogStore;
  let userIdentities: UserIdentitiesStore;
  let apiTokens: ApiTokensStore;
  let sessions: SessionsStore;
  let recoveryTokens: RecoveryTokensStore;
  let audit: SecurityAuditStore;
  let pdp: UnifiedPolicyDecisionPoint;

  beforeEach(async () => {
    docs = createInMemoryDocumentDatabase();
    now = 1_700_000_000_000;
    tmpDirs = [];
    policyRevisions = new PolicyRevisionsStore(docs);
    await policyRevisions.initializeForNewTenant(TENANT);
    audit = new SecurityAuditStore(docs, () => now);
    users = new UsersStore(docs);
    roles = new RolesStore(docs, { policyRevisions });
    roleBindings = new RoleBindingsStore(docs, { policyRevisions, now: () => now });
    projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions, now: () => now });
    idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions, now: () => now });
    authProviderInstances = new AuthProviderInstancesStore(docs, {
      audit,
      policyRevisions,
      now: () => now,
    });
    pluginCatalog = new RbacPluginCatalogStore(docs, {
      roles,
      policyRevisions,
      now: () => now,
    });
    userIdentities = new UserIdentitiesStore(docs, () => now);
    apiTokens = new ApiTokensStore(docs, () => now);
    sessions = new SessionsStore(docs, {
      now: () => now,
      refreshTtlMs: 3_600_000,
      graceWindowMs: 5_000,
    });
    recoveryTokens = new RecoveryTokensStore(docs, () => now);

    pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      authProviderInstances,
      policyRevisions,
      pluginCatalog,
      userIdentities,
      apiTokens,
      sessions,
      now: () => now,
    });

    await authProviderInstances.registerOrVerifyInstance({
      providerNamespaceId: 'ns-1',
      tenantId: TENANT,
      providerId: 'corp-sso',
      adapterPackageId: 'builtin:oidc',
      issuerOrDirectoryId: 'https://idp.corp.test',
    });

    await pluginCatalog.syncInstalledPlugins(TENANT, [
      {
        pluginId: '@acme/release-pro',
        rbacPermissions: [
          { id: 'approve-prod', title: 'Approve Prod', defaultGrant: 'admin' },
          { id: 'force-push', title: 'Force Push', defaultGrant: 'admin' },
        ],
      },
    ]);
  });

  afterEach(async () => {
    for (const d of tmpDirs) {
      await fs.rm(d, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  const createTempPlatformRoot = async (): Promise<string> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-recovery-test-'));
    await fs.chmod(dir, 0o700);
    tmpDirs.push(dir);
    return dir;
  };

  // case: S-400.1
  // case: S-400.8
  it('blocks every direct and indirect Owner takeover attempt by secondary org-admin with 409 KB_AUTH_OWNER_PROTECTED and audits it', async () => {
    const owner = await users.create({
      userId: 'u-owner',
      tenantId: TENANT,
      email: 'owner@corp.test',
      status: 'active',
      isOwner: true,
    });
    await users.create({
      userId: 'u-sec-admin',
      tenantId: TENANT,
      email: 'admin2@corp.test',
      status: 'active',
    });

    const secondaryAdmin: HumanPrincipal = {
      kind: 'human',
      userId: 'u-sec-admin',
      tenantId: TENANT,
      source: 'browser-session',
      assurance: 'browser-operator',
      isOwner: false,
    };

    const blockedOps = [
      'disable',
      'delete',
      'edit-system-owner-role',
      'remove-system-owner-binding',
      'password-reset-link',
      'password-overwrite',
      'external-identity-link',
      'external-identity-unlink',
      'recovery-settings',
      'auth-provider-trust',
      'ownership-transfer',
    ] as const;

    for (const op of blockedOps) {
      await expect(
        assertOwnerMutationAllowed(secondaryAdmin, owner, op, { audit, users }),
      ).rejects.toMatchObject({ code: 'KB_AUTH_OWNER_PROTECTED', httpStatus: 409 });
    }

    // Even Owner without step-up `owner-reauthenticated` assurance is blocked!
    const nonReauthedOwner: HumanPrincipal = {
      kind: 'human',
      userId: 'u-owner',
      tenantId: TENANT,
      source: 'browser-session',
      assurance: 'browser-operator',
      isOwner: true,
    };
    await expect(
      assertOwnerMutationAllowed(nonReauthedOwner, null, 'auth-provider-trust', {
        audit,
        users,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_OWNER_PROTECTED', httpStatus: 409 });

    // Reauthenticated Owner succeeds on auth-provider-trust & ownership-transfer
    const reauthedOwner: HumanPrincipal = {
      ...nonReauthedOwner,
      assurance: 'owner-reauthenticated',
    };
    await expect(
      assertOwnerMutationAllowed(reauthedOwner, null, 'auth-provider-trust', {
        audit,
        users,
      }),
    ).resolves.toBeUndefined();

    const events = await audit.listByTenant(TENANT, { outcome: 'conflict' });
    expect(events.length).toBeGreaterThanOrEqual(blockedOps.length + 1);

    // Unified logs doc should include resolved actorLabel & targetLabel for blocked Owner mutations
    const rawLogs = await docs.find<{ id: string; createdAt: number; updatedAt: number; logId: string; fields: Record<string, unknown>; [key: string]: unknown }>('logs', {
      'fields.event': { $eq: 'owner.mutation.blocked:disable' },
    });
    expect(rawLogs[0]?.fields.actorLabel).toBe('admin2@corp.test');
    expect(rawLogs[0]?.fields.targetLabel).toBe('owner@corp.test');

    // System lifecycle audit entries without actorId/actorType default to actorType: 'system'
    const sysEvent = await audit.append({
      tenantId: TENANT,
      action: 'auth.provider.registered',
      outcome: 'info',
    });
    const sysLogs = await docs.find<{ id: string; createdAt: number; updatedAt: number; logId: string; fields: Record<string, unknown> }>('logs', {
      logId: { $eq: sysEvent.eventId },
    });
    expect(sysLogs[0]?.fields.actorType).toBe('system');

    // SecurityAuditStore honors configured retention.rules instead of hardcoded 90-day TTL (P1-03)
    const customAudit = new SecurityAuditStore(docs, {
      now: () => now,
      retention: {
        rules: [{ match: { event: ['rbac.*'] }, maxAgeMs: 60_000 }],
      },
    });
    const shortEv = await customAudit.append({
      tenantId: TENANT,
      action: 'rbac.role.created',
      outcome: 'allow',
    });
    const shortLogs = await docs.find<{ id: string; createdAt: number; updatedAt: number; logId: string; expiresAt?: number }>('logs', {
      logId: { $eq: shortEv.eventId },
    });
    expect(shortLogs[0]?.expiresAt).toBe(now + 60_000);
  });

  // case: S-400.4
  it('enforces the Normative Assurance Matrix across non-human tokens, ambient proxy-session, cli-session, recovery-session, and browser-operator', () => {
    const principals: Record<string, AuthenticatedPrincipal> = {
      pat: {
        kind: 'pat',
        tokenId: 't1',
        ownerUserId: 'u-owner',
        tenantId: TENANT,
        allowedProjectIds: null,
        allowedPermissions: null,
      },
      app: { kind: 'platform-app', appId: 'a1', tenantId: TENANT },
      host: { kind: 'host-runner', hostId: 'h1', tenantId: TENANT },
      auto: {
        kind: 'automation',
        automationId: 'auto1',
        tenantId: TENANT,
        projectId: 'p1',
        trigger: 'cron',
      },
      proxyAmbient: {
        kind: 'proxy-session',
        userId: 'u1',
        tenantId: TENANT,
        providerNamespaceId: 'ns1',
        assurance: 'human-session',
      },
    };

    for (const p of Object.values(principals)) {
      expect(() => assertMinimumAssurance(p, 'none')).not.toThrow();
      expect(() => assertMinimumAssurance(p, 'human-session')).toThrow(/KB_AUTH_FORBIDDEN|minimum human assurance/);
      expect(() => assertMinimumAssurance(p, 'browser-operator')).toThrow();
      expect(() => assertMinimumAssurance(p, 'owner-reauthenticated')).toThrow();
    }

    // CLI session: permitted on own-PAT/credentials (`human-session`, S-103), denied on `browser-operator` IAM, permitted on Owner CLI step-up (`S-209`)
    const cliUser: HumanPrincipal = {
      kind: 'human',
      userId: 'u1',
      tenantId: TENANT,
      source: 'cli-session',
      assurance: 'human-session',
    };
    expect(() => assertMinimumAssurance(cliUser, 'human-session')).not.toThrow();
    expect(() => assertMinimumAssurance(cliUser, 'browser-operator')).toThrow();

    const cliStepUpOwner: HumanPrincipal = {
      kind: 'human',
      userId: 'u-owner',
      tenantId: TENANT,
      source: 'cli-session',
      assurance: 'owner-reauthenticated',
      isOwner: true,
    };
    expect(() => assertMinimumAssurance(cliStepUpOwner, 'owner-reauthenticated')).not.toThrow();

    // Recovery session: allowed on Owner/IAM repair, rejected on `excludeRecoverySession` (`operatorOnly` prompts, `S-400.6`)
    const recoveryOwner: HumanPrincipal = {
      kind: 'human',
      userId: 'u-owner',
      tenantId: TENANT,
      source: 'recovery-session',
      assurance: 'owner-reauthenticated',
      isOwner: true,
    };
    expect(() => assertMinimumAssurance(recoveryOwner, 'owner-reauthenticated')).not.toThrow();
    expect(() => assertMinimumAssurance(recoveryOwner, 'browser-operator')).not.toThrow();
    expect(() =>
      assertMinimumAssurance(recoveryOwner, 'browser-operator', {
        excludeRecoverySession: true,
      }),
    ).toThrow();
  });

  // case: S-400.2
  // case: S-400.3
  // case: S-400.9
  // case: S-400.10
  // case: S-400.11
  // case: S-400.12
  it('enforces independent admin prerequisite AND full-impact effectiveAdded/effectiveRemoved + unbound/shared role Privilege Ceiling with rollback', async () => {
    await projectMemberships.setProjectVisibility(TENANT, 'project-alpha', 'organization');
    await projectMemberships.setProjectVisibility(TENANT, 'project-beta', 'organization');

    // Create custom role `project-lead-role`: `project:members:manage` + `developer` (NO `force-push`, NO `project:automations:manage`)
    const devRole = (await roles.getRole(TENANT, 'developer'))!;
    await roles.createRole({
      tenantId: TENANT,
      slug: 'project-lead',
      title: 'Project Lead',
      scope: 'project',
      permissions: [...devRole.permissions, PERMISSIONS.PROJECT_MEMBERS_MANAGE],
    });

    await users.create({ userId: 'u-lead', tenantId: TENANT, email: 'lead@corp.test', status: 'active' });
    await users.create({ userId: 'u-dev', tenantId: TENANT, email: 'dev@corp.test', status: 'active' });
    await users.create({ userId: 'u-target', tenantId: TENANT, email: 'target@corp.test', status: 'active' });
    await users.create({ userId: 'u-synced-admin', tenantId: TENANT, email: 'synced@corp.test', status: 'active' });

    for (const uid of ['u-lead', 'u-dev', 'u-target', 'u-synced-admin']) {
      await roleBindings.addBinding({
        tenantId: TENANT,
        scopeType: 'organization',
        userId: uid,
        roleId: 'org-member',
        originType: 'manual',
        grantedBy: 'system',
      });
    }

    // u-lead is project-lead on project-alpha ONLY
    await projectMemberships.setMembership({
      tenantId: TENANT,
      projectId: 'project-alpha',
      userId: 'u-lead',
      mode: 'explicit',
      updatedBy: 'system',
    });
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-alpha',
      userId: 'u-lead',
      roleIds: ['project-lead'],
      grantedBy: 'system',
    });

    // u-target starts as viewer on project-alpha
    await projectMemberships.setMembership({
      tenantId: TENANT,
      projectId: 'project-alpha',
      userId: 'u-target',
      mode: 'explicit',
      updatedBy: 'system',
    });
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-alpha',
      userId: 'u-target',
      roleIds: ['viewer'],
      grantedBy: 'system',
    });

    const normalDevPrincipal: HumanPrincipal = {
      kind: 'human',
      userId: 'u-dev',
      tenantId: TENANT,
      assurance: 'browser-operator',
    };
    const leadPrincipal: HumanPrincipal = {
      kind: 'human',
      userId: 'u-lead',
      tenantId: TENANT,
      assurance: 'browser-operator',
    };

    // S-400.3(a): normal developer holds superset of `viewer` on project-alpha, but lacks `project:members:manage` -> 403 KB_AUTH_FORBIDDEN!
    await expect(
      assertIamImpactAllowed({
        callerPrincipal: normalDevPrincipal,
        requiredAdminPermission: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
        authoritativeScope: { projectId: 'project-alpha' },
        pdp,
        docs,
        audit,
        affectedUserIds: ['u-target'],
        affectedScopes: [{ projectId: 'project-alpha' }],
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', httpStatus: 403 });

    // S-400.2: project-lead assigning `developer` to `viewer` user succeeds (both effectiveAdded and effectiveRemoved ⊆ project-lead)
    await assertIamImpactAllowed({
      callerPrincipal: leadPrincipal,
      requiredAdminPermission: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
      authoritativeScope: { projectId: 'project-alpha' },
      pdp,
      docs,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      pluginCatalog,
      audit,
      affectedUserIds: ['u-target'],
      affectedScopes: [{ projectId: 'project-alpha' }],
      mutate: async (tx) => {
        await roleBindings.setManualRolesForScope(
          {
            tenantId: TENANT,
            scopeType: 'project',
            projectId: 'project-alpha',
            userId: 'u-target',
            roleIds: ['developer'],
            grantedBy: 'u-lead',
          },
          { tx, bumpRevision: false },
        );
      },
    });
    expect(
      (
        await pdp.enumerateScopedPermissions(
          { kind: 'human', userId: 'u-target', tenantId: TENANT, assurance: 'human-session' },
          { projectId: 'project-alpha' },
        )
      ).permissions,
    ).toContain(PERMISSIONS.WORKFLOWS_WRITE);

    // S-400.3(b): project-lead trying to grant `project-admin` on project-alpha fails with 403 KB_AUTH_PRIVILEGE_ESCALATION and rolls back!
    await expect(
      assertIamImpactAllowed({
        callerPrincipal: leadPrincipal,
        requiredAdminPermission: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
        authoritativeScope: { projectId: 'project-alpha' },
        pdp,
        docs,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        pluginCatalog,
        audit,
        affectedUserIds: ['u-target'],
        affectedScopes: [{ projectId: 'project-alpha' }],
        mutate: async (tx) => {
          await roleBindings.setManualRolesForScope(
            {
              tenantId: TENANT,
              scopeType: 'project',
              projectId: 'project-alpha',
              userId: 'u-target',
              roleIds: ['project-admin'],
              grantedBy: 'u-lead',
            },
            { tx, bumpRevision: false },
          );
        },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    // Verify rollback preserved u-target as `developer` (NOT `project-admin`)!
    expect(
      (
        await pdp.enumerateScopedPermissions(
          { kind: 'human', userId: 'u-target', tenantId: TENANT, assurance: 'human-session' },
          { projectId: 'project-alpha' },
        )
      ).permissions,
    ).not.toContain('plugin:@acme/release-pro:force-push');

    // S-400.9(b): project-lead trying to EXCLUDE (`mode: 'explicit', roleIds: []`) a user who holds `project-admin` via `idp-sync` fails on `effectiveRemoved`!
    await userIdentities.create({
      tenantId: TENANT,
      userId: 'u-synced-admin',
      providerNamespaceId: 'ns-1',
      providerId: 'corp-sso',
      externalId: 'ext-sa',
      lastAuthoritativeGroupsAt: now,
    });
    await idpGroupMappings.createMapping({
      mappingId: 'M-sa',
      tenantId: TENANT,
      providerNamespaceId: 'ns-1',
      externalGroupId: 'admins',
      scopeType: 'project',
      projectId: 'project-alpha',
      roleId: 'project-admin',
      updatedBy: 'system',
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-alpha',
      userId: 'u-synced-admin',
      roleId: 'project-admin',
      originType: 'idp-sync',
      originRef: 'M-sa',
      grantedBy: 'idp-sync',
    });

    await expect(
      assertIamImpactAllowed({
        callerPrincipal: leadPrincipal,
        requiredAdminPermission: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
        authoritativeScope: { projectId: 'project-alpha' },
        pdp,
        docs,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        pluginCatalog,
        audit,
        affectedUserIds: ['u-synced-admin'],
        affectedScopes: [{ projectId: 'project-alpha' }],
        mutate: async (tx) => {
          await projectMemberships.excludeFromProject(
            TENANT,
            'project-alpha',
            'u-synced-admin',
            'u-lead',
            { tx, bumpRevision: false },
          );
        },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    // Verify rollback left u-synced-admin in `inherit` mode with `project-admin` intact!
    expect(
      (await projectMemberships.getEffectivePolicy(TENANT, 'project-alpha', 'u-synced-admin'))
        .mode,
    ).toBe('inherit');

    // S-400.10(a) & (b): Delegated role manager holding `iam:roles:manage` + `force-push` on project-alpha ONLY (NOT project-beta)
    await roles.createRole({
      tenantId: TENANT,
      slug: 'delegated-role-mgr',
      title: 'Delegated Role Manager',
      scope: 'organization',
      permissions: [PERMISSIONS.IAM_ROLES_MANAGE, PERMISSIONS.PROJECTS_READ],
    });
    await roles.createRole({
      tenantId: TENANT,
      slug: 'alpha-force',
      title: 'Alpha Force',
      scope: 'project',
      permissions: [...devRole.permissions, 'plugin:@acme/release-pro:force-push'],
    });
    await roles.createRole({
      tenantId: TENANT,
      slug: 'shared-ops',
      title: 'Shared Ops',
      scope: 'project',
      permissions: ['projects:read', 'workflows:read'],
    });

    await users.create({ userId: 'u-rolemgr', tenantId: TENANT, email: 'rm@corp.test', status: 'active' });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'organization',
      userId: 'u-rolemgr',
      roleId: 'delegated-role-mgr',
      originType: 'manual',
      grantedBy: 'system',
    });
    await projectMemberships.setMembership({
      tenantId: TENANT,
      projectId: 'project-alpha',
      userId: 'u-rolemgr',
      mode: 'explicit',
      updatedBy: 'system',
    });
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-alpha',
      userId: 'u-rolemgr',
      roleIds: ['alpha-force'],
      grantedBy: 'system',
    });
    // Shared role bound on BOTH project-alpha and project-beta
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-alpha',
      userId: 'u-target',
      roleId: 'shared-ops',
      originType: 'manual',
      grantedBy: 'system',
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-beta',
      userId: 'u-target',
      roleId: 'shared-ops',
      originType: 'manual',
      grantedBy: 'system',
    });

    const roleMgrPrincipal: HumanPrincipal = {
      kind: 'human',
      userId: 'u-rolemgr',
      tenantId: TENANT,
      assurance: 'browser-operator',
    };

    // (a) Unbound custom role containing `approve-prod` (or `force-push` lacking ceiling on project-beta) -> 403 KB_AUTH_PRIVILEGE_ESCALATION
    await expect(
      assertIamImpactAllowed({
        callerPrincipal: roleMgrPrincipal,
        requiredAdminPermission: PERMISSIONS.IAM_ROLES_MANAGE,
        pdp,
        docs,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        pluginCatalog,
        audit,
        directRoles: [
          {
            scope: 'project',
            newPermissions: ['projects:read', 'plugin:@acme/release-pro:approve-prod'],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    // (b) Editing shared-ops bound on both project-alpha and project-beta to add `force-push` -> 403 KB_AUTH_PRIVILEGE_ESCALATION (lacks force-push on project-beta!)
    await expect(
      assertIamImpactAllowed({
        callerPrincipal: roleMgrPrincipal,
        requiredAdminPermission: PERMISSIONS.IAM_ROLES_MANAGE,
        pdp,
        docs,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        pluginCatalog,
        audit,
        directRoles: [
          {
            roleId: 'shared-ops',
            scope: 'project',
            oldPermissions: ['projects:read', 'workflows:read'],
            newPermissions: [
              'projects:read',
              'workflows:read',
              'plugin:@acme/release-pro:force-push',
            ],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    // S-400.11: Restricted project manager lacking `workflows:write` cannot reset `viewer` to `inherit`, flip `private -> organization`, or create `AutomationGrant` with `workflows:write`
    await roles.createRole({
      tenantId: TENANT,
      slug: 'restricted-mgr',
      title: 'Restricted Manager',
      scope: 'project',
      permissions: ['project:members:manage', 'project:automations:manage', 'projects:read'],
    });
    await users.create({ userId: 'u-rmgr', tenantId: TENANT, email: 'rmgr@corp.test', status: 'active' });
    await projectMemberships.setMembership({
      tenantId: TENANT,
      projectId: 'project-alpha',
      userId: 'u-rmgr',
      mode: 'explicit',
      updatedBy: 'system',
    });
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-alpha',
      userId: 'u-rmgr',
      roleIds: ['restricted-mgr'],
      grantedBy: 'system',
    });
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-alpha',
      userId: 'u-target',
      roleIds: ['viewer'],
      grantedBy: 'system',
    });

    const restrictedMgr: HumanPrincipal = {
      kind: 'human',
      userId: 'u-rmgr',
      tenantId: TENANT,
      assurance: 'browser-operator',
    };

    // (a) Reset viewer user back to `inherit` (grants `developer` which has `workflows:write`) -> 403 KB_AUTH_PRIVILEGE_ESCALATION
    await expect(
      assertIamImpactAllowed({
        callerPrincipal: restrictedMgr,
        requiredAdminPermission: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
        authoritativeScope: { projectId: 'project-alpha' },
        pdp,
        docs,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        pluginCatalog,
        audit,
        affectedUserIds: ['u-target'],
        affectedScopes: [{ projectId: 'project-alpha' }],
        mutate: async (tx) => {
          await projectMemberships.restoreInheritance(
            TENANT,
            'project-alpha',
            'u-target',
            'u-rmgr',
            { tx, bumpRevision: false },
          );
        },
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    // (c) AutomationGrant containing `workflows:write` -> 403 KB_AUTH_PRIVILEGE_ESCALATION
    await expect(
      assertIamImpactAllowed({
        callerPrincipal: restrictedMgr,
        requiredAdminPermission: PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
        authoritativeScope: { projectId: 'project-alpha' },
        pdp,
        proposedScopedPermissionSets: [
          {
            projectId: 'project-alpha',
            permissions: [PERMISSIONS.WORKFLOWS_WRITE],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    // (d) H11: Delegated automation manager CANNOT replace/narrow or delete an existing automation grant
    // carrying superior permissions or plugin access (`S-400.11`).
    await expect(
      assertIamImpactAllowed({
        callerPrincipal: restrictedMgr,
        requiredAdminPermission: PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
        authoritativeScope: { projectId: 'project-alpha' },
        pdp,
        existingAutomationGrant: {
          projectId: 'project-alpha',
          permissions: [PERMISSIONS.WORKFLOWS_WRITE],
          allowedPluginIds: ['@acme/release-pro'],
        },
        proposedScopedPermissionSets: [
          {
            projectId: 'project-alpha',
            permissions: [PERMISSIONS.PROJECTS_READ],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    await expect(
      assertIamImpactAllowed({
        callerPrincipal: restrictedMgr,
        requiredAdminPermission: PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
        authoritativeScope: { projectId: 'project-alpha' },
        pdp,
        removedScopedPermissionSets: [
          {
            projectId: 'project-alpha',
            permissions: [],
            allowedPluginIds: ['@acme/release-pro'],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });

    // S-400.12: Concurrent demotion vs in-flight IAM grant with stale `expectedPolicyRevision`
    const observedRev = await policyRevisions.getRevision(TENANT);
    // Simulate concurrent demotion of `project-lead` advancing policyRevision before grant executes
    await roleBindings.setManualRolesForScope({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: 'project-alpha',
      userId: 'u-lead',
      roleIds: ['viewer'],
      grantedBy: 'system',
    });

    await expect(
      assertIamImpactAllowed({
        callerPrincipal: leadPrincipal,
        requiredAdminPermission: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
        authoritativeScope: { projectId: 'project-alpha' },
        expectedPolicyRevision: observedRev,
        pdp,
        docs,
        policyRevisions,
        audit,
        mutate: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });
  });

  // case: S-400.16
  it('runRbacStartupMigration promotes unique bootstrapManaged admin, refuses timestamp guessing on ambiguous multi-admin tenants, and is idempotent', async () => {
    const migDocs = createInMemoryDocumentDatabase();
    const migUsers = new UsersStore(migDocs);
    const migCreds = new CredentialsStore(migDocs);
    const migMemberships = new MembershipsStore(migDocs);
    const migRevs = new PolicyRevisionsStore(migDocs);
    const migRoles = new RolesStore(migDocs, { policyRevisions: migRevs });
    const migBindings = new RoleBindingsStore(migDocs, { policyRevisions: migRevs });
    const migProviders = new AuthProviderInstancesStore(migDocs, { policyRevisions: migRevs });
    const migIdentities = new UserIdentitiesStore(migDocs, () => now);
    const migAudit = new SecurityAuditStore(migDocs, () => now);

    // Tenant A: 1 active bootstrapManaged admin + 1 secondary admin + 1 member
    await migUsers.create({
      userId: 'ta-boot',
      tenantId: 'tenant-a',
      email: 'boot@a.test',
      status: 'active',
      bootstrapManaged: true,
    });
    await migCreds.setCredential({ userId: 'ta-boot', providerId: 'email-password', hash: 'h1' });
    await migMemberships.addMembership({
      userId: 'ta-boot',
      tenantId: 'tenant-a',
      groupId: 'tenant-admin',
    });

    await migUsers.create({
      userId: 'ta-admin2',
      tenantId: 'tenant-a',
      email: 'admin2@a.test',
      status: 'active',
    });
    await migMemberships.addMembership({
      userId: 'ta-admin2',
      tenantId: 'tenant-a',
      groupId: 'tenant-admin',
    });

    await migUsers.create({
      userId: 'ta-mem',
      tenantId: 'tenant-a',
      email: 'mem@a.test',
      status: 'active',
    });
    await migMemberships.addMembership({
      userId: 'ta-mem',
      tenantId: 'tenant-a',
      groupId: 'tenant-member',
    });

    // Tenant B: 2 active tenant-admins WITHOUT bootstrapManaged -> MUST NOT guess Owner!
    await migUsers.create({
      userId: 'tb-admin1',
      tenantId: 'tenant-b',
      email: 'a1@b.test',
      status: 'active',
    });
    await migMemberships.addMembership({
      userId: 'tb-admin1',
      tenantId: 'tenant-b',
      groupId: 'tenant-admin',
    });
    await migUsers.create({
      userId: 'tb-admin2',
      tenantId: 'tenant-b',
      email: 'a2@b.test',
      status: 'active',
    });
    await migMemberships.addMembership({
      userId: 'tb-admin2',
      tenantId: 'tenant-b',
      groupId: 'tenant-admin',
    });

    // Tenant C: disabled bootstrapManaged admin + 1 active secondary admin -> MUST NOT guess Owner!
    await migUsers.create({
      userId: 'tc-boot-disabled',
      tenantId: 'tenant-c',
      email: 'boot@c.test',
      status: 'disabled',
      bootstrapManaged: true,
    });
    await migMemberships.addMembership({
      userId: 'tc-boot-disabled',
      tenantId: 'tenant-c',
      groupId: 'tenant-admin',
    });
    await migUsers.create({
      userId: 'tc-admin2',
      tenantId: 'tenant-c',
      email: 'a2@c.test',
      status: 'active',
    });
    await migMemberships.addMembership({
      userId: 'tc-admin2',
      tenantId: 'tenant-c',
      groupId: 'tenant-admin',
    });

    const firstRun = await runRbacStartupMigration({
      docs: migDocs,
      users: migUsers,
      credentials: migCreds,
      memberships: migMemberships,
      roles: migRoles,
      roleBindings: migBindings,
      policyRevisions: migRevs,
      authProviderInstances: migProviders,
      userIdentities: migIdentities,
      audit: migAudit,
    });

    const byTenant = new Map(firstRun.tenants.map((t) => [t.tenantId, t]));
    expect(byTenant.get('tenant-a')).toMatchObject({
      status: 'owner-promoted',
      ownerUserId: 'ta-boot',
    });
    expect((await migUsers.getById('ta-boot'))?.isOwner).toBe(true);
    expect((await migUsers.getById('ta-admin2'))?.isOwner).toBeUndefined();

    expect(byTenant.get('tenant-b')).toMatchObject({
      status: 'owner-ambiguous',
      ambiguityReason: 'multiple-active-admins-without-unique-bootstrap',
    });
    expect(await migUsers.findOwnerByTenant('tenant-b')).toBeNull();

    expect(byTenant.get('tenant-c')).toMatchObject({
      status: 'owner-ambiguous',
      ambiguityReason: 'bootstrap-admin-inactive',
    });
    expect(await migUsers.findOwnerByTenant('tenant-c')).toBeNull();

    // Second run is idempotent (`already-owned` on tenant-a, still non-guessing on tenant-b/c)
    const secondRun = await runRbacStartupMigration({
      docs: migDocs,
      users: migUsers,
      credentials: migCreds,
      memberships: migMemberships,
      roles: migRoles,
      roleBindings: migBindings,
      policyRevisions: migRevs,
      authProviderInstances: migProviders,
      userIdentities: migIdentities,
      audit: migAudit,
    });
    expect(secondRun.tenants.find((t) => t.tenantId === 'tenant-a')?.status).toBe('already-owned');
    expect(await migUsers.findOwnerByTenant('tenant-b')).toBeNull();
  });

  // regression: R3-C1
  it('R3-C1: persists owner-ambiguous state across disabling an admin until recoverOwner selects an Owner', async () => {
    const migDocs = createInMemoryDocumentDatabase();
    const migUsers = new UsersStore(migDocs);
    const migMemberships = new MembershipsStore(migDocs);
    const migRevs = new PolicyRevisionsStore(migDocs);
    const migRoles = new RolesStore(migDocs, { policyRevisions: migRevs });
    const migBindings = new RoleBindingsStore(migDocs, { policyRevisions: migRevs });
    const migSessions = new SessionsStore(migDocs, {
      now: () => now,
      refreshTtlMs: 60 * 60 * 1000,
      graceWindowMs: 5_000,
    });
    const migApiTokens = new ApiTokensStore(migDocs, () => now);
    const migRecoveryTokens = new RecoveryTokensStore(migDocs, () => now);
    const migAudit = new SecurityAuditStore(migDocs, () => now);

    await migUsers.create({
      userId: 'amb-a1',
      tenantId: 'tenant-amb',
      email: 'a1@amb.test',
      status: 'active',
    });
    await migMemberships.addMembership({
      userId: 'amb-a1',
      tenantId: 'tenant-amb',
      groupId: 'tenant-admin',
    });
    await migUsers.create({
      userId: 'amb-a2',
      tenantId: 'tenant-amb',
      email: 'a2@amb.test',
      status: 'active',
    });
    await migMemberships.addMembership({
      userId: 'amb-a2',
      tenantId: 'tenant-amb',
      groupId: 'tenant-admin',
    });

    const first = await runRbacStartupMigration({
      docs: migDocs,
      users: migUsers,
      memberships: migMemberships,
      roles: migRoles,
      roleBindings: migBindings,
      policyRevisions: migRevs,
      audit: migAudit,
      now: () => now,
    });
    expect(first.tenants[0]).toMatchObject({
      tenantId: 'tenant-amb',
      status: 'owner-ambiguous',
      ambiguityReason: 'multiple-active-admins-without-unique-bootstrap',
      candidateAdminUserIds: ['amb-a1', 'amb-a2'],
    });

    // Disable one admin — re-running migration MUST stay owner-ambiguous and appoint NO Owner
    await migUsers.setStatus('amb-a2', 'disabled');
    const second = await runRbacStartupMigration({
      docs: migDocs,
      users: migUsers,
      memberships: migMemberships,
      roles: migRoles,
      roleBindings: migBindings,
      policyRevisions: migRevs,
      audit: migAudit,
      now: () => now + 1000,
    });
    expect(second.tenants[0]).toMatchObject({
      tenantId: 'tenant-amb',
      status: 'owner-ambiguous',
      ambiguityReason: 'multiple-active-admins-without-unique-bootstrap',
      candidateAdminUserIds: ['amb-a1', 'amb-a2'],
    });
    expect(await migUsers.findOwnerByTenant('tenant-amb')).toBeNull();

    // Offline recovery explicitly selects the Owner and transitions migration state to resolved
    const platformRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-r3-c1-'));
    tmpDirs.push(platformRoot);
    const recovered = await recoverOwner({
      platformRoot,
      tenantId: 'tenant-amb',
      selectOwnerUserId: 'amb-a1',
      docs: migDocs,
      users: migUsers,
      roles: migRoles,
      roleBindings: migBindings,
      sessions: migSessions,
      apiTokens: migApiTokens,
      recoveryTokens: migRecoveryTokens,
      policyRevisions: migRevs,
      audit: migAudit,
      now: () => now + 2000,
    });
    expect(recovered.ownerUserId).toBe('amb-a1');
    const [stateDoc] = await migDocs.find<RbacMigrationStateDoc>(
      RBAC_MIGRATION_STATE_COLLECTION,
      { tenantId: { $eq: 'tenant-amb' } },
      { limit: 1 },
    );
    expect(stateDoc).toMatchObject({
      tenantId: 'tenant-amb',
      status: 'resolved',
      resolvedOwnerUserId: 'amb-a1',
    });
  });

  // regression: R2-H1
  it('R2-H1: demoted migrated tenant-admin stays org-member across restart and never resurrects legacy tenant-admin', async () => {
    const migDocs = createInMemoryDocumentDatabase();
    const migUsers = new UsersStore(migDocs);
    const migMemberships = new MembershipsStore(migDocs);
    const migRevs = new PolicyRevisionsStore(migDocs);
    const migRoles = new RolesStore(migDocs, { policyRevisions: migRevs });
    const migBindings = new RoleBindingsStore(migDocs, {
      policyRevisions: migRevs,
      legacyMemberships: migMemberships,
    });
    const migProjMemberships = new ProjectMembershipsStore(migDocs, {
      policyRevisions: migRevs,
      now: () => now,
    });
    const migPdp = createPolicyPDP({
      users: migUsers,
      roles: migRoles,
      roleBindings: migBindings,
      projectMemberships: migProjMemberships,
      policyRevisions: migRevs,
      legacyMemberships: migMemberships,
      now: () => now,
    });

    await migUsers.create({
      userId: 'u-boot-owner',
      tenantId: 'tenant-mig',
      email: 'owner@mig.test',
      status: 'active',
      bootstrapManaged: true,
    });
    await migMemberships.addMembership({
      userId: 'u-boot-owner',
      tenantId: 'tenant-mig',
      groupId: 'tenant-admin',
    });
    await migUsers.create({
      userId: 'u-demoted',
      tenantId: 'tenant-mig',
      email: 'admin2@mig.test',
      status: 'active',
    });
    await migMemberships.addMembership({
      userId: 'u-demoted',
      tenantId: 'tenant-mig',
      groupId: 'tenant-admin',
    });

    // 1. Initial startup migration
    await runRbacStartupMigration({
      docs: migDocs,
      users: migUsers,
      memberships: migMemberships,
      roles: migRoles,
      roleBindings: migBindings,
      policyRevisions: migRevs,
    });

    // Migrated legacy memberships MUST be originType: 'manual' (only system:owner is 'system')
    const initialDemotedBindings = await migBindings.listBindingsForUser(
      'tenant-mig',
      'u-demoted',
    );
    expect(initialDemotedBindings).toHaveLength(1);
    expect(initialDemotedBindings[0]).toMatchObject({
      roleId: 'org-admin',
      originType: 'manual',
      originRef: 'migration:adr-0063',
    });
    const ownerBindings = await migBindings.listBindingsForUser('tenant-mig', 'u-boot-owner');
    const systemOwnerBinding = ownerBindings.find((b) => b.roleId === 'system:owner');
    expect(systemOwnerBinding).toMatchObject({
      originType: 'system',
      originRef: 'system:owner',
    });

    // 2. Demote u-demoted from org-admin to org-member
    await migBindings.setManualRolesForScope({
      tenantId: 'tenant-mig',
      scopeType: 'organization',
      userId: 'u-demoted',
      roleIds: ['org-member'],
      grantedBy: 'u-boot-owner',
    });

    // 3. Simulate restart (re-run migration on same DB where stale legacy `memberships` row still says tenant-admin)
    await runRbacStartupMigration({
      docs: migDocs,
      users: migUsers,
      memberships: migMemberships,
      roles: migRoles,
      roleBindings: migBindings,
      policyRevisions: migRevs,
    });

    const orgMemberRole = (await migRoles.getRole('tenant-mig', 'org-member'))!;
    const afterRestart = await migPdp.enumerateScopedPermissions({
      kind: 'human',
      userId: 'u-demoted',
      tenantId: 'tenant-mig',
      assurance: 'browser-operator',
    });
    expect(new Set(afterRestart.permissions)).toEqual(new Set(orgMemberRole.permissions));
    expect(afterRestart.permissions).not.toContain(PERMISSIONS.IAM_ROLES_MANAGE);

    // 4. Even removing ALL manual bindings for u-demoted MUST NOT resurrect legacy tenant-admin
    await migBindings.setManualRolesForScope({
      tenantId: 'tenant-mig',
      scopeType: 'organization',
      userId: 'u-demoted',
      roleIds: [],
      grantedBy: 'u-boot-owner',
    });
    const stripped = await migPdp.enumerateScopedPermissions({
      kind: 'human',
      userId: 'u-demoted',
      tenantId: 'tenant-mig',
      assurance: 'browser-operator',
    });
    expect(stripped.permissions).toEqual([]);
  });

  // case: S-400.5
  // case: S-400.6
  // case: S-400.7
  // case: S-400.13
  // case: S-400.14
  // case: S-400.15
  // case: S-400.17
  it('delivers 0600 break-glass Owner recovery exclusively via 0700 dir, rolls back DB digest on unsafe filesystem, revokes PATs/sessions, and exchanges atomically once', async () => {
    const platformRoot = await createTempPlatformRoot();

    // Passwordless, email-less disabled SSO Owner (`S-400.5`, `S-400.14`)
    await users.create({
      userId: 'u-sso-owner',
      tenantId: TENANT,
      username: 'sso.owner',
      status: 'disabled',
      isOwner: true,
    });
    const pat = await apiTokens.create({
      userId: 'u-sso-owner',
      tenantId: TENANT,
      name: 'Old PAT',
    });
    const oldSession = await sessions.createSession({
      userId: 'u-sso-owner',
      tenantId: TENANT,
      deviceCtx: {},
    });

    // S-400.13: Refuses execution while active services are running
    await expect(
      recoverOwner({
        platformRoot,
        tenantId: TENANT,
        docs,
        users,
        roles,
        roleBindings,
        sessions,
        apiTokens,
        recoveryTokens,
        policyRevisions,
        audit,
        checkActiveServices: async () => ({ active: true, reason: 'Gateway listening on :4000' }),
        now: () => now,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_LOCKED_OUT' });

    // S-400.15: Symlink target at `.kb/recovery/owner-recovery.code` MUST abort and roll back DB recovery token!
    const recoveryDir = path.join(platformRoot, '.kb', 'recovery');
    await fs.mkdir(recoveryDir, { recursive: true, mode: 0o700 });
    await fs.chmod(path.join(platformRoot, '.kb'), 0o700);
    await fs.chmod(recoveryDir, 0o700);
    const evilTarget = path.join(platformRoot, 'leaked.txt');
    await fs.writeFile(evilTarget, 'untouched', 'utf8');
    await fs.symlink(evilTarget, resolveOwnerRecoveryFilePath(platformRoot));

    await expect(
      recoverOwner({
        platformRoot,
        tenantId: TENANT,
        docs,
        users,
        roles,
        roleBindings,
        sessions,
        apiTokens,
        recoveryTokens,
        policyRevisions,
        audit,
        now: () => now,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_LOCKED_OUT' });

    // DB transaction rolled back: ZERO recovery_tokens rows exist!
    expect(await recoveryTokens.listByTenant(TENANT)).toHaveLength(0);
    expect(await fs.readFile(evilTarget, 'utf8')).toBe('untouched');

    // Remove symlink, test group-writable directory refusal & rollback (`S-400.15`)
    await fs.unlink(resolveOwnerRecoveryFilePath(platformRoot));
    await fs.chmod(recoveryDir, 0o777);
    await expect(
      recoverOwner({
        platformRoot,
        tenantId: TENANT,
        docs,
        users,
        roles,
        roleBindings,
        sessions,
        apiTokens,
        recoveryTokens,
        policyRevisions,
        audit,
        now: () => now,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_LOCKED_OUT' });
    expect(await recoveryTokens.listByTenant(TENANT)).toHaveLength(0);
    // M5: Existing Owner session remains valid when recovery dir validation fails!
    expect(await sessions.hasActiveFamily(oldSession.familyId, 'u-sso-owner')).toBe(true);

    // Fix directory permissions to 0700, plant symlink target -> fails BEFORE revoking sessions (`M5`)
    await fs.chmod(recoveryDir, 0o700);
    const symlinkTarget = path.join(platformRoot, 'outside-target');
    await fs.writeFile(symlinkTarget, 'do-not-overwrite');
    await fs.symlink(symlinkTarget, resolveOwnerRecoveryFilePath(platformRoot));
    await expect(
      recoverOwner({
        platformRoot,
        tenantId: TENANT,
        docs,
        users,
        roles,
        roleBindings,
        sessions,
        apiTokens,
        recoveryTokens,
        policyRevisions,
        audit,
        now: () => now,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_LOCKED_OUT' });
    expect(await sessions.hasActiveFamily(oldSession.familyId, 'u-sso-owner')).toBe(true);
    expect(await apiTokens.findActive(pat.token)).not.toBeNull();
    expect(await recoveryTokens.listByTenant(TENANT)).toHaveLength(0);
    await fs.unlink(resolveOwnerRecoveryFilePath(platformRoot));
    await fs.unlink(symlinkTarget);

    // Perform valid offline recovery (`S-400.5`)
    const recovered = await recoverOwner({
      platformRoot,
      tenantId: TENANT,
      docs,
      users,
      roles,
      roleBindings,
      sessions,
      apiTokens,
      recoveryTokens,
      policyRevisions,
      audit,
      now: () => now,
    });

    // Verify zero secret leakage in return payload or audit events (`INV-08`, `S-400.15`)
    const filePath = resolveOwnerRecoveryFilePath(platformRoot);
    const rawCode = (await fs.readFile(filePath, 'utf8')).trim();
    expect(rawCode.length).toBeGreaterThanOrEqual(43);
    expect(JSON.stringify(recovered)).not.toContain(rawCode);
    expect(JSON.stringify(await audit.listByTenant(TENANT))).not.toContain(rawCode);

    const dirStat = await fs.lstat(recoveryDir);
    const fileStat = await fs.lstat(filePath);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);

    // Owner is active, old sessions and old PATs are revoked!
    expect((await users.getById('u-sso-owner'))?.status).toBe('active');
    expect(await apiTokens.findActive(pat.token)).toBeNull();
    expect(await sessions.hasActiveFamily(oldSession.familyId, 'u-sso-owner')).toBe(false);

    // S-400.6 & S-400.7: Concurrent `exchangeRecoveryCode` race mints AT MOST ONE session and unlinks 0600 file!
    const jwtConfig = { secret: 'test-recovery-jwt-secret-with-64-bytes-of-entropy-1234567890' };
    const raceResults = await Promise.allSettled([
      exchangeRecoveryCode({
        rawCode,
        tenantId: TENANT,
        platformRoot,
        surface: 'browser',
        users,
        recoveryTokens,
        sessions,
        audit,
        jwtConfig,
      }),
      exchangeRecoveryCode({
        rawCode,
        tenantId: TENANT,
        platformRoot,
        surface: 'browser',
        users,
        recoveryTokens,
        sessions,
        audit,
        jwtConfig,
      }),
    ]);

    const fulfilled = raceResults.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof exchangeRecoveryCode>>> =>
        r.status === 'fulfilled',
    );
    const rejected = raceResults.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const exchangeWin = fulfilled[0]!.value;
    expect(exchangeWin.principal).toMatchObject({
      kind: 'human',
      userId: 'u-sso-owner',
      source: 'recovery-session',
      assurance: 'owner-reauthenticated',
      isOwner: true,
    });
    // M4: Immutable recovery surface is persisted on session family!
    const recoveryFamily = await sessions.getFamily(exchangeWin.familyId);
    expect(recoveryFamily?.surface).toBe('recovery');
    expect(recoveryFamily?.ownerStepUpUntil).toBeTypeOf('number');
    expect(recoveryFamily?.absoluteExpiresAt).toBe(recoveryFamily?.ownerStepUpUntil);
    expect(
      (recoveryFamily?.absoluteExpiresAt ?? 0) - (recoveryFamily?.createdAt ?? 0),
    ).toBeLessThanOrEqual(RECOVERY_SESSION_TTL_MS + 5_000);

    // File was unlinked on consumption (`S-400.6`, `S-400.15`)
    await expect(fs.access(filePath)).rejects.toThrow();

    // Replay fails with 401 KB_AUTH_RECOVERY_INVALID (`S-400.7`)
    await expect(
      exchangeRecoveryCode({
        rawCode,
        tenantId: TENANT,
        users,
        recoveryTokens,
        sessions,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_RECOVERY_INVALID', httpStatus: 401 });

    // Expired code (>15m) + expiry file sweep (`S-400.7`, `S-400.15`) + rate-limit 429
    await recoverOwner({
      platformRoot,
      tenantId: TENANT,
      docs,
      users,
      roles,
      roleBindings,
      sessions,
      apiTokens,
      recoveryTokens,
      policyRevisions,
      now: () => now,
    });
    const expiredCode = (await fs.readFile(filePath, 'utf8')).trim();
    // Test deterministic absoluteExpiry enforcement on recovery session using pinned `now` (R2-H3)
    const pinnedRecovery = await exchangeRecoveryCode({
      rawCode: expiredCode,
      tenantId: TENANT,
      platformRoot,
      surface: 'browser',
      users,
      recoveryTokens,
      sessions,
      now: () => now,
    });
    const pinnedFam = await sessions.getFamily(pinnedRecovery.familyId);
    expect(pinnedFam?.ownerStepUpUntil).toBe(now + RECOVERY_SESSION_TTL_MS);
    expect(pinnedFam?.absoluteExpiresAt).toBe(now + RECOVERY_SESSION_TTL_MS);

    await recoverOwner({
      platformRoot,
      tenantId: TENANT,
      docs,
      users,
      roles,
      roleBindings,
      sessions,
      apiTokens,
      recoveryTokens,
      policyRevisions,
      now: () => now,
    });
    const expiredCode2 = (await fs.readFile(filePath, 'utf8')).trim();
    now += 15 * 60 * 1000 + 1;

    await expect(
      exchangeRecoveryCode({
        rawCode: expiredCode2,
        tenantId: TENANT,
        platformRoot,
        users,
        recoveryTokens,
        sessions,
        now: () => now,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_RECOVERY_INVALID', httpStatus: 401 });
    expect(await sweepExpiredOwnerRecoveryArtifacts(recoveryTokens, platformRoot)).toBe(false);
    await expect(fs.access(filePath)).rejects.toThrow();

    const limiter = createRateLimiter(createInMemoryKVStore());
    const rlCfg = { max: 2, windowMs: 60_000 };
    await expect(
      exchangeRecoveryCode({
        rawCode: 'wrong-1',
        rateLimiter: limiter,
        rateLimitConfig: rlCfg,
        rateLimitKey: 'ip:1',
        users,
        recoveryTokens,
        sessions,
      }),
    ).rejects.toMatchObject({ httpStatus: 401 });
    await expect(
      exchangeRecoveryCode({
        rawCode: 'wrong-2',
        rateLimiter: limiter,
        rateLimitConfig: rlCfg,
        rateLimitKey: 'ip:1',
        users,
        recoveryTokens,
        sessions,
      }),
    ).rejects.toMatchObject({ httpStatus: 401 });
    await expect(
      exchangeRecoveryCode({
        rawCode: 'wrong-3',
        rateLimiter: limiter,
        rateLimitConfig: rlCfg,
        rateLimitKey: 'ip:1',
        users,
        recoveryTokens,
        sessions,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_RECOVERY_INVALID', httpStatus: 429 });
  });
});
