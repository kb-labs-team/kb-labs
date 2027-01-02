import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import {
  ApiTokensStore,
  AuthProviderInstancesStore,
  AutomationGrantsStore,
  BUILTIN_ROLE_IDS,
  IdpGroupMappingsStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  RbacPluginCatalogStore,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UserIdentitiesStore,
  UsersStore,
  createPolicyPDP,
} from '@kb-labs/gateway-auth';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { buildInitiatingPrincipalRef } from '../auth-guard.js';
import { registerAutomationsAPI } from '../automations-api.js';

const TENANT_ID = 'tenant-r3m3';
const PROJECT_ID = 'proj-r3m3';
const INTERNAL_SECRET = ['r3m3', 'wf', 'test', 'secret'].join('-');

describe('Wave R6-2 R3-M3 — workflow automations-api grant identity guard', () => {
  it('returns 409 when grant disappears or swaps grantId with matching revision inside tx', async () => {
    const prevSecret = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
    const docs = createInMemoryDocumentDatabase();
    const users = new UsersStore(docs);
    const userIdentities = new UserIdentitiesStore(docs);
    const authProviderInstances = new AuthProviderInstancesStore(docs);
    const roles = new RolesStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const automationGrants = new AutomationGrantsStore(docs, { policyRevisions });
    const apiTokens = new ApiTokensStore(docs);
    const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
    const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
    const securityAudit = new SecurityAuditStore(docs);
    await policyRevisions.initializeForNewTenant(TENANT_ID);
    await roles.ensureBuiltInRoles(TENANT_ID);

    const owner = await users.create({
      userId: 'usr-owner-r3m3',
      tenantId: TENANT_ID,
      email: 'owner@r3m3.test',
      status: 'active',
      isOwner: true,
    });
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'organization',
      userId: owner.userId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: 'system',
      originRef: 'system:owner',
      grantedBy: 'system',
    });

    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      pluginCatalog: rbacPluginCatalog,
    });

    const app = Fastify({ logger: false });
    registerAutomationsAPI({
      server: app,
      projectId: PROJECT_ID,
      rbac: {
        pdp,
        docs,
        users,
        userIdentities,
        authProviderInstances,
        roles,
        roleBindings,
        projectMemberships,
        idpGroupMappings,
        automationGrants,
        rbacPluginCatalog,
        policyRevisions,
        securityAudit,
        apiTokens,
        sessions,
        defaultTenantId: TENANT_ID,
      },
    });
    await app.ready();

    const headers = forwardedIdentityHeaders(
      {
        type: 'user',
        userId: owner.userId,
        namespaceId: TENANT_ID,
        source: 'browser-session',
        assurance: 'owner-reauthenticated',
        tier: 'pro',
        permissions: [PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE, PERMISSIONS.PROJECTS_READ],
      },
      INTERNAL_SECRET,
    );

    try {
      const created = await app.inject({
        method: 'PUT',
        url: '/api/v1/automations/grants',
        headers,
        payload: {
          automationId: 'wf-auto-1',
          trigger: 'cron',
          allowedPluginIds: [],
          allowedPermissions: [PERMISSIONS.PROJECTS_READ],
        },
      });
      expect(created.statusCode).toBe(200);
      const originalGrant = created.json().data.grant as { grantId: string; revision: number };

      const findSpy = vi.spyOn(automationGrants, 'findByAutomation');
      // 1. Grant disappears between pre-read and tx
      findSpy.mockImplementationOnce(async () => originalGrant as never);
      findSpy.mockImplementationOnce(async () => null);
      const disappeared = await app.inject({
        method: 'PUT',
        url: '/api/v1/automations/grants',
        headers,
        payload: {
          automationId: 'wf-auto-1',
          trigger: 'cron',
          allowedPluginIds: [],
          allowedPermissions: [PERMISSIONS.PROJECTS_READ],
        },
      });
      expect(disappeared.statusCode).toBe(409);

      // 2. Grant replaced with different grantId and same revision
      findSpy.mockImplementationOnce(async () => originalGrant as never);
      findSpy.mockImplementationOnce(
        async () => ({ ...originalGrant, grantId: 'grant-swapped-wf' }) as never,
      );
      const swapped = await app.inject({
        method: 'PUT',
        url: '/api/v1/automations/grants',
        headers,
        payload: {
          automationId: 'wf-auto-1',
          trigger: 'cron',
          allowedPluginIds: [],
          allowedPermissions: [PERMISSIONS.PROJECTS_READ],
        },
      });
      expect(swapped.statusCode).toBe(409);
      findSpy.mockRestore();
    } finally {
      await app.close();
      if (prevSecret === undefined) {
        delete process.env.GATEWAY_INTERNAL_SECRET;
      } else {
        process.env.GATEWAY_INTERNAL_SECRET = prevSecret;
      }
    }
  });

  it('attributes PAT caller denials to pat:<tokenId>:<ownerUserId> and never local-admin', async () => {
    const prevSecret = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
    const docs = createInMemoryDocumentDatabase();
    const users = new UsersStore(docs);
    const userIdentities = new UserIdentitiesStore(docs);
    const authProviderInstances = new AuthProviderInstancesStore(docs);
    const roles = new RolesStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const automationGrants = new AutomationGrantsStore(docs, { policyRevisions });
    const apiTokens = new ApiTokensStore(docs);
    const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
    const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
    const securityAudit = new SecurityAuditStore(docs);
    await policyRevisions.initializeForNewTenant(TENANT_ID);
    await roles.ensureBuiltInRoles(TENANT_ID);

    const owner = await users.create({
      userId: 'usr-owner-pat-wf',
      tenantId: TENANT_ID,
      email: 'owner-pat@r3m3.test',
      status: 'active',
      isOwner: true,
    });
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'organization',
      userId: owner.userId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: 'system',
      originRef: 'system:owner',
      grantedBy: 'system',
    });

    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      pluginCatalog: rbacPluginCatalog,
      apiTokens,
    });
    const upsertSpy = vi.spyOn(automationGrants, 'upsertGrant');
    const app = Fastify({ logger: false });
    registerAutomationsAPI({
      server: app,
      projectId: PROJECT_ID,
      rbac: {
        pdp,
        docs,
        users,
        userIdentities,
        authProviderInstances,
        roles,
        roleBindings,
        projectMemberships,
        idpGroupMappings,
        automationGrants,
        rbacPluginCatalog,
        policyRevisions,
        securityAudit,
        apiTokens,
        sessions,
        defaultTenantId: TENANT_ID,
      },
    });
    await app.ready();

    const patHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        userId: owner.userId,
        tokenId: 'pat-tok-wf-1',
        namespaceId: TENANT_ID,
        source: 'api-token',
        tier: 'pro',
        permissions: [PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE, PERMISSIONS.PROJECTS_READ],
      },
      INTERNAL_SECRET,
    );

    try {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/automations/grants',
        headers: patHeaders,
        payload: {
          automationId: 'wf-auto-pat',
          trigger: 'cron',
          allowedPluginIds: [],
          allowedPermissions: [PERMISSIONS.PROJECTS_READ],
        },
      });
      expect(res.statusCode).toBe(403);
      expect(upsertSpy).not.toHaveBeenCalled();

      const auditEvents = await securityAudit.listByTenant(TENANT_ID);
      expect(auditEvents.some((event) => event.actorId === `pat:pat-tok-wf-1:${owner.userId}`)).toBe(true);
      expect(auditEvents.some((event) => event.actorId === 'local-admin')).toBe(false);
    } finally {
      upsertSpy.mockRestore();
      await app.close();
      if (prevSecret === undefined) {
        delete process.env.GATEWAY_INTERNAL_SECRET;
      } else {
        process.env.GATEWAY_INTERNAL_SECRET = prevSecret;
      }
    }
  });

  it('does not classify machine local-admin in secured/non-local/tokenized contexts as local', () => {
    const prevSecured = process.env.KB_SECURED_MODE;
    const prevDeployment = process.env.KB_DEPLOYMENT_MODE;
    const prevSecret = process.env.GATEWAY_INTERNAL_SECRET;
    try {
      process.env.KB_SECURED_MODE = 'true';
      delete process.env.KB_DEPLOYMENT_MODE;
      process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;

      const securedMachine = buildInitiatingPrincipalRef(
        {
          kind: 'identity',
          auth: {
            type: 'machine',
            userId: 'local-admin',
            namespaceId: 'local',
            tier: 'enterprise',
            permissions: [PERMISSIONS.WORKFLOWS_WRITE],
          },
        },
        PROJECT_ID,
      );
      expect(securedMachine).toMatchObject({
        principalKind: 'machine',
        principalId: 'local-admin',
        credentialId: 'machine:local-admin',
      });

      process.env.KB_SECURED_MODE = 'false';
      process.env.KB_DEPLOYMENT_MODE = 'local';
      delete process.env.GATEWAY_INTERNAL_SECRET;

      const foreignTenantMachine = buildInitiatingPrincipalRef(
        {
          kind: 'identity',
          auth: {
            type: 'machine',
            userId: 'local-admin',
            namespaceId: TENANT_ID,
            tier: 'pro',
            permissions: [PERMISSIONS.WORKFLOWS_WRITE],
          },
        },
        PROJECT_ID,
      );
      expect(foreignTenantMachine?.principalKind).toBe('machine');

      const tokenizedMachine = buildInitiatingPrincipalRef(
        {
          kind: 'identity',
          auth: {
            type: 'machine',
            userId: 'local-admin',
            namespaceId: 'local',
            tokenId: 'tok-machine-1',
            tier: 'enterprise',
            permissions: [PERMISSIONS.WORKFLOWS_WRITE],
          },
        },
        PROJECT_ID,
      );
      expect(tokenizedMachine).toMatchObject({
        principalKind: 'machine',
        credentialId: 'tok-machine-1',
      });

      const genuineLocal = buildInitiatingPrincipalRef(
        {
          kind: 'identity',
          auth: {
            type: 'machine',
            userId: 'local-admin',
            namespaceId: 'local',
            tier: 'enterprise',
            permissions: ['*'],
          },
        },
        PROJECT_ID,
      );
      expect(genuineLocal?.principalKind).toBe('local');
    } finally {
      if (prevSecured === undefined) {
        delete process.env.KB_SECURED_MODE;
      } else {
        process.env.KB_SECURED_MODE = prevSecured;
      }
      if (prevDeployment === undefined) {
        delete process.env.KB_DEPLOYMENT_MODE;
      } else {
        process.env.KB_DEPLOYMENT_MODE = prevDeployment;
      }
      if (prevSecret === undefined) {
        delete process.env.GATEWAY_INTERNAL_SECRET;
      } else {
        process.env.GATEWAY_INTERNAL_SECRET = prevSecret;
      }
    }
  });
});
