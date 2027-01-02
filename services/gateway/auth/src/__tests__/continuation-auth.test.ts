import { beforeEach, describe, expect, it } from 'vitest';
import { PERMISSIONS, type HumanPrincipal } from '@kb-labs/core-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import type { IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import { ApiTokensStore } from '../api-tokens-store.js';
import { authorizePausedRunContinuation } from '../continuation-auth.js';
import { createPolicyPDP, type UnifiedPolicyDecisionPoint } from '../policy-pdp.js';
import { PolicyRevisionsStore } from '../policy-revisions-store.js';
import { ProjectMembershipsStore } from '../project-memberships-store.js';
import { GatewayAuthError } from '../rbac-errors.js';
import { RoleBindingsStore } from '../role-bindings-store.js';
import { RolesStore } from '../roles-store.js';
import { SecurityAuditStore } from '../security-audit-store.js';
import { UsersStore } from '../users-store.js';

const TENANT = 'tenant-cont';
const PROJECT = 'proj-ml';
const DAY_MS = 24 * 60 * 60 * 1000;

describe('authorizePausedRunContinuation (>24h paused runs, ADR-0063)', () => {
  let docs: IDocumentDatabase;
  let now: number;
  let users: UsersStore;
  let apiTokens: ApiTokensStore;
  let patId: string;
  let roles: RolesStore;
  let roleBindings: RoleBindingsStore;
  let projectMemberships: ProjectMembershipsStore;
  let policyRevisions: PolicyRevisionsStore;
  let audit: SecurityAuditStore;
  let pdp: UnifiedPolicyDecisionPoint;

  beforeEach(async () => {
    docs = createInMemoryDocumentDatabase();
    now = 1_700_000_000_000;
    policyRevisions = new PolicyRevisionsStore(docs);
    await policyRevisions.initializeForNewTenant(TENANT);
    users = new UsersStore(docs);
    apiTokens = new ApiTokensStore(docs, () => now);
    roles = new RolesStore(docs, { policyRevisions });
    roleBindings = new RoleBindingsStore(docs, { policyRevisions, now: () => now });
    projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions, now: () => now });
    audit = new SecurityAuditStore(docs, () => now);
    pdp = createPolicyPDP({
      users,
      apiTokens,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      now: () => now,
    });
    const createdPat = await apiTokens.create({
      userId: 'u-initiator',
      tenantId: TENANT,
      realm: 'secured',
      name: 'continuation-test-pat',
      allowedProjectIds: [PROJECT],
      allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
    });
    patId = createdPat.record.tokenId;

    await users.create({
      userId: 'u-initiator',
      tenantId: TENANT,
      email: 'alice@corp.test',
      status: 'active',
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'organization',
      userId: 'u-initiator',
      roleId: 'org-member',
      originType: 'manual',
      grantedBy: 'u-operator',
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: PROJECT,
      userId: 'u-initiator',
      roleId: 'developer',
      originType: 'manual',
      grantedBy: 'u-operator',
    });

    await users.create({
      userId: 'u-operator',
      tenantId: TENANT,
      email: 'admin@corp.test',
      status: 'active',
    });
    await roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'organization',
      userId: 'u-operator',
      roleId: 'org-admin',
      originType: 'manual',
      grantedBy: 'u-operator',
    });
  });

  // case: S-423.3
  it('revalidates an active initiator after >24h token expiry when credential is validated and records an immutable audit event', async () => {
    const expiredAt = now - 25 * 60 * 60 * 1000;
    const result = await authorizePausedRunContinuation(
      {
        runId: 'run-1',
        tenantId: TENANT,
        projectId: PROJECT,
        initiatorUserId: 'u-initiator',
        initiatorTokenExpiresAt: expiredAt,
        credentialValidated: true,
        requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
      },
      { users, pdp, audit, now: () => now },
    );

    expect(result.authorized).toBe(true);
    expect(result.mode).toBe('initiator-revalidated');
    expect(result.effectivePrincipal.userId).toBe('u-initiator');
    expect(typeof result.policyRevision).toBe('number');

    const events = await audit.listByTenant(TENANT);
    expect(events).toHaveLength(1);
    expect(events[0]?.action).toBe('workflow.continuation.initiator_revalidated');
    expect(events[0]?.outcome).toBe('allow');
  });

  // case: S-423.3
  it('fails closed when the initiator is disabled or lacks permission and no explicit browser-operator continuation is provided', async () => {
    await users.setStatus('u-initiator', 'disabled');

    await expect(
      authorizePausedRunContinuation(
        {
          runId: 'run-2',
          tenantId: TENANT,
          projectId: PROJECT,
          initiatorUserId: 'u-initiator',
          initiatorTokenExpiresAt: now - DAY_MS,
          requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
        },
        { users, pdp, audit, now: () => now },
      ),
    ).rejects.toMatchObject({
      name: 'GatewayAuthError',
      code: 'KB_AUTH_FORBIDDEN',
    } satisfies Partial<GatewayAuthError>);

    // CLI session cannot authorize operator continuation
    const cliApprover: HumanPrincipal = {
      kind: 'human',
      userId: 'u-operator',
      tenantId: TENANT,
      source: 'cli-session',
      assurance: 'human-session',
    };

    await expect(
      authorizePausedRunContinuation(
        {
          runId: 'run-2',
          tenantId: TENANT,
          projectId: PROJECT,
          initiatorUserId: 'u-initiator',
          initiatorTokenExpiresAt: now - DAY_MS,
          requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
          approver: cliApprover,
          explicitContinuationAuthorized: true,
        },
        { users, pdp, audit, now: () => now },
      ),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
    });

    // Browser operator without explicitContinuationAuthorized also fails closed
    const browserOperator: HumanPrincipal = {
      kind: 'human',
      userId: 'u-operator',
      tenantId: TENANT,
      source: 'browser-session',
      assurance: 'browser-operator',
    };

    await expect(
      authorizePausedRunContinuation(
        {
          runId: 'run-2',
          tenantId: TENANT,
          projectId: PROJECT,
          initiatorUserId: 'u-initiator',
          initiatorTokenExpiresAt: now - DAY_MS,
          requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
          approver: browserOperator,
          explicitContinuationAuthorized: false,
        },
        { users, pdp, audit, now: () => now },
      ),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
    });

    const denyEvents = await audit.listByTenant(TENANT, { outcome: 'deny' });
    expect(denyEvents).toHaveLength(3);
  });

  // case: S-423.3
  it('allows explicit audited continuation by an active browser-operator when the initiator is revoked', async () => {
    await users.setStatus('u-initiator', 'disabled');

    const browserOperator: HumanPrincipal = {
      kind: 'human',
      userId: 'u-operator',
      tenantId: TENANT,
      source: 'browser-session',
      assurance: 'browser-operator',
    };

    const result = await authorizePausedRunContinuation(
      {
        runId: 'run-3',
        tenantId: TENANT,
        projectId: PROJECT,
        initiatorUserId: 'u-initiator',
        initiatorTokenExpiresAt: now - 2 * DAY_MS,
        requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
        approver: browserOperator,
        explicitContinuationAuthorized: true,
      },
      { users, pdp, audit, now: () => now },
    );

    expect(result.authorized).toBe(true);
    expect(result.mode).toBe('operator-continuation-authorized');
    expect(result.effectivePrincipal.userId).toBe('u-operator');

    const events = await audit.listByTenant(TENANT, {
      action: 'workflow.continuation.operator_authorized',
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.outcome).toBe('allow');
    expect(events[0]?.actorId).toBe('u-operator');
    expect(events[0]?.details).toMatchObject({
      initiatorUserId: 'u-initiator',
      approverUserId: 'u-operator',
      explicitContinuationAuthorized: true,
    });
  });

  // case: S-423.3
  it('fails closed when an active initiator no longer holds required project permissions', async () => {
    await expect(
      authorizePausedRunContinuation(
        {
          runId: 'run-4',
          tenantId: TENANT,
          projectId: PROJECT,
          initiatorUserId: 'u-initiator',
          initiatorTokenExpiresAt: now - DAY_MS,
          credentialValidated: true,
          requiredPermissions: [PERMISSIONS.IAM_ROLES_MANAGE],
        },
        { users, pdp, audit, now: () => now },
      ),
    ).rejects.toMatchObject({
      name: 'GatewayAuthError',
      code: 'KB_AUTH_FORBIDDEN',
      details: { reason: 'initiator_missing_permission' },
    });
  });

  // case: S-423.3
  it('fails closed on operator-authorized continuation when audit store is missing', async () => {
    await users.setStatus('u-initiator', 'disabled');

    const browserOperator: HumanPrincipal = {
      kind: 'human',
      userId: 'u-operator',
      tenantId: TENANT,
      source: 'browser-session',
      assurance: 'browser-operator',
    };

    await expect(
      authorizePausedRunContinuation(
        {
          runId: 'run-no-audit',
          tenantId: TENANT,
          projectId: PROJECT,
          initiatorUserId: 'u-initiator',
          initiatorTokenExpiresAt: now - 2 * DAY_MS,
          requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
          approver: browserOperator,
          explicitContinuationAuthorized: true,
        },
        { users, pdp, now: () => now },
      ),
    ).rejects.toMatchObject({
      name: 'GatewayAuthError',
      code: 'KB_AUTH_FORBIDDEN',
    });
  });

  // case: S-423.3
  it('intersects live initiator permissions with initiatorPermissionsCeiling when supplied', async () => {
    // Ceiling allows only read, even though initiator live role grants workflows:write
    await expect(
      authorizePausedRunContinuation(
        {
          runId: 'run-ceiling-deny',
          tenantId: TENANT,
          projectId: PROJECT,
          initiatorUserId: 'u-initiator',
          initiatorPrincipalType: 'pat',
          initiatorCredentialId: patId,
          initiatorPermissionsCeiling: [PERMISSIONS.WORKFLOWS_READ],
          requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
        },
        { users, pdp, audit, now: () => now },
      ),
    ).rejects.toMatchObject({
      name: 'GatewayAuthError',
      code: 'KB_AUTH_FORBIDDEN',
    });

    // Ceiling covers required permission -> allowed
    const allowed = await authorizePausedRunContinuation(
      {
        runId: 'run-ceiling-allow',
        tenantId: TENANT,
        projectId: PROJECT,
        initiatorUserId: 'u-initiator',
        initiatorPrincipalType: 'pat',
        initiatorCredentialId: patId,
        initiatorPermissionsCeiling: [PERMISSIONS.WORKFLOWS_WRITE],
        requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
      },
      { users, pdp, audit, now: () => now },
    );
    expect(allowed.authorized).toBe(true);
    expect(allowed.mode).toBe('initiator-revalidated');
  });

  // case: S-423.3
  it('refuses initiator-revalidated when authorityValidUntil <= now unless credentialValidated is true or operator authorizes', async () => {
    await expect(
      authorizePausedRunContinuation(
        {
          runId: 'run-expired-auth',
          tenantId: TENANT,
          projectId: PROJECT,
          initiatorUserId: 'u-initiator',
          authorityValidUntil: now,
          requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
        },
        { users, pdp, audit, now: () => now },
      ),
    ).rejects.toMatchObject({
      name: 'GatewayAuthError',
      code: 'KB_AUTH_FORBIDDEN',
    });

    // With live credential proof, revalidation succeeds
    const revalidated = await authorizePausedRunContinuation(
      {
        runId: 'run-expired-auth-proof',
        tenantId: TENANT,
        projectId: PROJECT,
        initiatorUserId: 'u-initiator',
        authorityValidUntil: now - 1000,
        credentialValidated: true,
        requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
      },
      { users, pdp, audit, now: () => now },
    );
    expect(revalidated.authorized).toBe(true);
    expect(revalidated.mode).toBe('initiator-revalidated');

    // Or explicit audited operator continuation succeeds
    const browserOperator: HumanPrincipal = {
      kind: 'human',
      userId: 'u-operator',
      tenantId: TENANT,
      source: 'browser-session',
      assurance: 'browser-operator',
    };
    const operatorRes = await authorizePausedRunContinuation(
      {
        runId: 'run-expired-auth-operator',
        tenantId: TENANT,
        projectId: PROJECT,
        initiatorUserId: 'u-initiator',
        authorityValidUntil: now - 1000,
        requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
        approver: browserOperator,
        explicitContinuationAuthorized: true,
      },
      { users, pdp, audit, now: () => now },
    );
    expect(operatorRes.authorized).toBe(true);
    expect(operatorRes.mode).toBe('operator-continuation-authorized');
  });

  // case: S-423.3
  it('fails closed when requireAudit is true and no audit store is provided', async () => {
    await expect(
      authorizePausedRunContinuation(
        {
          runId: 'run-require-audit',
          tenantId: TENANT,
          projectId: PROJECT,
          initiatorUserId: 'u-initiator',
          requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
        },
        { users, pdp, requireAudit: true, now: () => now },
      ),
    ).rejects.toMatchObject({
      name: 'GatewayAuthError',
      code: 'KB_AUTH_FORBIDDEN',
      details: { reason: 'audit_store_required', projectId: PROJECT },
    });
  });

  // case: S-423.3
  it('enforces PAT ceiling, strips org-only permissions, and rejects expired token without credentialValidated', async () => {
    // Expired token without live credential proof fails with initiator_token_expired
    await expect(
      authorizePausedRunContinuation(
        {
          runId: 'run-pat-expired',
          tenantId: TENANT,
          projectId: PROJECT,
          initiatorUserId: 'u-operator',
          initiatorPrincipalType: 'pat',
          initiatorCredentialId: 'pat-123',
          initiatorTokenExpiresAt: now - 1000,
          requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
        },
        { users, pdp, audit, now: () => now },
      ),
    ).rejects.toMatchObject({
      name: 'GatewayAuthError',
      code: 'KB_AUTH_FORBIDDEN',
      details: { reason: 'initiator_token_expired' },
    });

    // Project-scoped PAT cannot use owner's org-admin permission (iam:roles:manage)
    await expect(
      authorizePausedRunContinuation(
        {
          runId: 'run-pat-org-perm',
          tenantId: TENANT,
          projectId: PROJECT,
          initiatorUserId: 'u-operator',
          initiatorPrincipalType: 'pat',
          initiatorCredentialId: 'pat-123',
          requiredPermissions: [PERMISSIONS.IAM_ROLES_MANAGE],
        },
        { users, pdp, audit, now: () => now },
      ),
    ).rejects.toMatchObject({
      name: 'GatewayAuthError',
      code: 'KB_AUTH_FORBIDDEN',
      details: { reason: 'initiator_missing_permission' },
    });

    // PAT with ceiling allows covered permission and returns non-browser principal metadata
    const allowed = await authorizePausedRunContinuation(
      {
        runId: 'run-pat-ok',
        tenantId: TENANT,
        projectId: PROJECT,
        initiatorUserId: 'u-initiator',
        initiatorPrincipalType: 'pat',
        initiatorCredentialId: patId,
        initiatorPermissionsCeiling: [PERMISSIONS.WORKFLOWS_WRITE],
        requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
      },
      { users, pdp, audit, now: () => now },
    );
    expect(allowed.authorized).toBe(true);
    expect(allowed.effectivePrincipal.source).toBe('cli-session');
    expect(allowed.effectivePrincipal.assurance).toBe('none');
  });

  // case: S-423.3
  it('evaluates proxy-session initiators with proxy-session principal kind in PDP', async () => {
    const seenPrincipals: unknown[] = [];
    const spyingPdp: UnifiedPolicyDecisionPoint = {
      ...pdp,
      async enumerateScopedPermissions(principal, scope) {
        seenPrincipals.push(principal);
        return pdp.enumerateScopedPermissions(principal, scope);
      },
    };

    const result = await authorizePausedRunContinuation(
      {
        runId: 'run-proxy',
        tenantId: TENANT,
        projectId: PROJECT,
        initiatorUserId: 'u-initiator',
        initiatorPrincipalType: 'proxy-session',
        requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
      },
      { users, pdp: spyingPdp, audit, now: () => now },
    );

    expect(result.authorized).toBe(true);
    expect(seenPrincipals[0]).toMatchObject({
      kind: 'proxy-session',
      userId: 'u-initiator',
      providerNamespaceId: `${TENANT}:proxy`,
      tenantId: TENANT,
      assurance: 'none',
    });
    expect(result.effectivePrincipal.source).toBe('cli-session');
    expect(result.effectivePrincipal.assurance).toBe('none');
  });
});
