import { describe, expect, it } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import type { BaseDocument } from '@kb-labs/core-platform/adapters';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { createWorkflowDaemonRbacDeps } from '../rbac-deps.js';

const TENANT = 'tenant-wf-rev';
const PROJECT = 'proj-wf-rev';

describe('Workflow Daemon RBAC provider revocation & strict revision fail-closed (S-507.9, S-507.11)', () => {
  it('revokes idp-sync step authority immediately when provider is disabled and fails closed when policy revision disappears', async () => {
    const docs = createInMemoryDocumentDatabase();
    const rbac = createWorkflowDaemonRbacDeps(docs, undefined, {
      defaultTenantId: TENANT,
      localMode: false,
    });
    const now = Date.now();

    await rbac.policyRevisions.initializeForNewTenant(TENANT);
    await rbac.roles.ensureBuiltInRoles(TENANT);

    const owner = await rbac.users.create({
      userId: 'u-wf-owner',
      tenantId: TENANT,
      email: 'owner@wf.test',
      status: 'active',
      isOwner: true,
    });
    const alice = await rbac.users.create({
      userId: 'u-wf-alice',
      tenantId: TENANT,
      email: 'alice@wf.test',
      status: 'active',
    });
    const sess = await rbac.sessions.createSession({
      userId: alice.userId,
      tenantId: TENANT,
      deviceCtx: {},
      surface: 'browser',
    });

    const instance = await rbac.authProviderInstances.registerOrVerifyInstance({
      providerNamespaceId: 'ns-wf-corp',
      tenantId: TENANT,
      providerId: 'corp-sso',
      adapterPackageId: 'builtin:oidc',
      issuerOrDirectoryId: 'https://idp.wf.test',
    });

    await rbac.userIdentities.create({
      tenantId: TENANT,
      userId: alice.userId,
      providerNamespaceId: instance.providerNamespaceId,
      providerId: 'corp-sso',
      externalId: 'sub-alice',
      lastAuthoritativeGroupsAt: now,
    });

    await rbac.idpGroupMappings.createMapping({
      mappingId: 'M-wf-dev',
      tenantId: TENANT,
      providerNamespaceId: instance.providerNamespaceId,
      externalGroupId: 'wf-devs',
      scopeType: 'project',
      projectId: PROJECT,
      roleId: 'developer',
      updatedBy: owner.userId,
    });

    await rbac.roleBindings.addBinding({
      tenantId: TENANT,
      scopeType: 'project',
      projectId: PROJECT,
      userId: alice.userId,
      roleId: 'developer',
      originType: 'idp-sync',
      originRef: 'M-wf-dev',
      grantedBy: 'system:idp',
    });

    const ref = {
      principalKind: 'human' as const,
      principalId: alice.userId,
      initiatorUserId: alice.userId,
      tenantId: TENANT,
      projectId: PROJECT,
      credentialId: sess.familyId,
    };

    const allowed = await rbac.pdp.evaluateWorkflowStepAuthority(ref, {
      projectId: PROJECT,
      requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
    });
    expect(allowed.allow).toBe(true);

    // Disabling provider instance revokes Workflow step authority immediately
    await rbac.authProviderInstances.setStatus(TENANT, 'corp-sso', 'disabled');
    const denied = await rbac.pdp.evaluateWorkflowStepAuthority(ref, {
      projectId: PROJECT,
      requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
    });
    expect(denied.allow).toBe(false);

    // Re-enable to warm cache again, then delete policy_revisions doc -> must fail closed
    await rbac.authProviderInstances.setStatus(TENANT, 'corp-sso', 'active');
    expect(
      (
        await rbac.pdp.evaluateWorkflowStepAuthority(ref, {
          projectId: PROJECT,
          requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
        })
      ).allow,
    ).toBe(true);

    await docs.deleteMany<BaseDocument & { tenantId: string }>('policy_revisions', {
      tenantId: { $eq: TENANT },
    });
    await expect(
      rbac.pdp.evaluateWorkflowStepAuthority(ref, {
        projectId: PROJECT,
        requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_CONFIG_SYNC_FAILED', httpStatus: 503 });
  });
});
