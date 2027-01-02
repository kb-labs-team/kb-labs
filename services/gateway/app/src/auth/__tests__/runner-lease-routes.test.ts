/**
 * Zero-mock full-stack integration tests for internal ephemeral CLI runner MCP leases
 * (`ADR-0077`, `S-508.4`, `S-508.5`).
 *
 * Exercises real stores, real `SessionsStore`, real `createPolicyPDP`, real
 * `createAuthMiddleware` (local and secured modes), real `ApiTokensStore`,
 * real `PolicyRevisionsStore`, real `RbacPluginCatalogStore`, and real
 * `SecurityAuditStore`.
 */

import Fastify from 'fastify';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import type { BaseDocument } from '@kb-labs/core-platform/adapters';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import {
  ApiTokensStore,
  BUILTIN_ROLE_IDS,
  MembershipsStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  RbacPluginCatalogStore,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UsersStore,
  createPolicyPDP,
  createTenantResolver,
} from '@kb-labs/gateway-auth';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { describe, expect, it } from 'vitest';
import { createAuthMiddleware } from '../middleware.js';
import {
  createRunnerLeaseInternalAuthRejectionAuditor,
  registerRunnerLeaseRoutes,
} from '../runner-lease-routes.js';

const INTERNAL_SECRET = 'm3-test-internal-secret-value';
const JWT_CONFIG = { secret: 'm3-test-jwt-secret-at-least-32-chars-long!!' };
const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const PROJECT_VALID = 'prj_valid00001';

type AuditLogDoc = BaseDocument & { fields?: Record<string, unknown> };

async function setupFullGateway(options: { localMode?: boolean; now?: () => number } = {}) {
  const localMode = options.localMode ?? false;
  const tenantId = localMode ? 'local' : TENANT_A;
  const docs = createInMemoryDocumentDatabase();
  const cache = new InMemoryCache();
  const now = options.now ?? Date.now;

  const users = new UsersStore(docs);
  const memberships = new MembershipsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000, now });
  const apiTokens = new ApiTokensStore(docs, now);
  const policyRevisions = new PolicyRevisionsStore(docs);
  const roles = new RolesStore(docs, { policyRevisions });
  const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships: memberships });
  const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
  const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
  const securityAudit = new SecurityAuditStore(docs, { now });

  await roles.ensureBuiltInRoles(tenantId);
  await rbacPluginCatalog.syncInstalledPlugins(tenantId, [
    {
      pluginId: '@kb-labs/agents',
      rbacPermissions: [
        { id: 'run', title: 'Run agents', defaultGrant: 'developer' },
        { id: 'fs-write', title: 'Write workspace files', defaultGrant: 'developer' },
        { id: 'sessions-read', title: 'Read sessions', defaultGrant: 'developer' },
        { id: 'mcp-manage', title: 'Manage MCP config', defaultGrant: 'developer' },
        { id: 'shell-exec', title: 'Execute shell', defaultGrant: 'admin' },
      ],
    },
  ]);

  const ownerUser = await users.create({
    userId: localMode ? 'local-admin' : 'usr_owner',
    tenantId,
    email: localMode ? 'local-admin@localhost' : 'owner@example.com',
    displayName: 'Owner',
    status: 'active',
    isOwner: true,
  });
  await roleBindings.addBinding({
    tenantId,
    scopeType: 'organization',
    userId: ownerUser.userId,
    roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
    originType: 'manual',
    grantedBy: 'system',
  });

  const devUser = await users.create({
    userId: 'usr_dev',
    tenantId,
    email: 'dev@example.com',
    displayName: 'Developer',
    status: 'active',
  });
  await roleBindings.addBinding({
    tenantId,
    scopeType: 'project',
    projectId: PROJECT_VALID,
    userId: devUser.userId,
    roleId: BUILTIN_ROLE_IDS.DEVELOPER,
    originType: 'manual',
    grantedBy: ownerUser.userId,
  });
  await projectMemberships.setMembership({
    tenantId,
    projectId: PROJECT_VALID,
    userId: devUser.userId,
    mode: 'explicit',
    updatedBy: ownerUser.userId,
  });

  const ownerSession = await sessions.createSession({
    userId: ownerUser.userId,
    tenantId,
    deviceCtx: { userAgent: 'vitest' },
  });
  const devSession = await sessions.createSession({
    userId: devUser.userId,
    tenantId,
    deviceCtx: { userAgent: 'vitest' },
  });
  const revokedSession = await sessions.createSession({
    userId: devUser.userId,
    tenantId,
    deviceCtx: { userAgent: 'vitest' },
  });
  await sessions.revokeFamily(revokedSession.familyId);

  const pendingUser = await users.create({
    userId: 'usr_pending',
    tenantId,
    email: 'pending@example.com',
    status: 'pending',
  });

  const disabledUser = await users.create({
    userId: 'usr_disabled',
    tenantId,
    email: 'disabled@example.com',
    status: 'active',
  });
  await users.setStatus(disabledUser.userId, 'disabled');

  const noPermUser = await users.create({
    userId: 'usr_empty',
    tenantId,
    email: 'empty@example.com',
    status: 'active',
  });
  const noPermSession = await sessions.createSession({
    userId: noPermUser.userId,
    tenantId,
    deviceCtx: { userAgent: 'vitest' },
  });

  const otherTenantUser = await users.create({
    userId: 'usr_other',
    tenantId: TENANT_B,
    email: 'other@example.com',
    status: 'active',
  });
  const otherTenantSession = await sessions.createSession({
    userId: otherTenantUser.userId,
    tenantId: TENANT_B,
    deviceCtx: { userAgent: 'vitest' },
  });

  const pdp = createPolicyPDP({
    users,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    pluginCatalog: rbacPluginCatalog,
    apiTokens,
    sessions,
    legacyMemberships: memberships,
    localMode,
  });

  const app = Fastify({ logger: false });
  app.addHook(
    'onRequest',
    createAuthMiddleware(cache, JWT_CONFIG, {
      authEnabled: !localMode,
      internalSecret: INTERNAL_SECRET,
      onInternalAuthRejected: createRunnerLeaseInternalAuthRejectionAuditor({
        localMode,
        bootstrapTenantId: tenantId,
        securityAudit,
      }),
      userAuth: {
        jwtConfig: JWT_CONFIG,
        users,
        apiTokens,
        sessions,
        pdp,
        tenantResolver: createTenantResolver({ pattern: '{tenant}.kblabs.ru' }),
      },
    }),
  );

  app.get(
    '/api/v1/projects/:projectId/lease-probe',
    { config: { authScope: 'project', ux: 'raw' } },
    async (request) => ({
      ok: true,
      auth: request.authContext,
    }),
  );
  app.get(
    '/internal/echo-headers',
    { config: { authScope: 'internal-service', ux: 'raw' } },
    async (request) => ({
      internalSecretPresent: Boolean(request.headers['x-internal-secret']),
      forgedSource: request.headers['x-kb-auth-source'] ?? null,
      forgedUserId: request.headers['x-kb-auth-user-id'] ?? null,
    }),
  );

  registerRunnerLeaseRoutes(app, {
    internalSecret: INTERNAL_SECRET,
    localMode,
    docs,
    apiTokens,
    users,
    sessions,
    pdp,
    rbacPluginCatalog,
    securityAudit,
    policyRevisions,
    projectExists: async (tid, pid) => tid === tenantId && pid === PROJECT_VALID,
  });
  await app.ready();

  return {
    app,
    docs,
    apiTokens,
    policyRevisions,
    securityAudit,
    tenantId,
    ownerUser,
    ownerSession,
    devUser,
    devSession,
    revokedSession,
    pendingUser,
    disabledUser,
    noPermUser,
    noPermSession,
    otherTenantUser,
    otherTenantSession,
  };
}

describe('internal runner lease routes (S-508.4, S-508.5)', () => {
  // case: S-508.4
  it('enforces x-internal-secret, active session family, single-project scope, TTL bounds, user status, tenant isolation, wildcard expansion, dev narrowing, and canonical read-only narrowing', async () => {
    const ctx = await setupFullGateway();
    try {
      const noSecret = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, projectId: PROJECT_VALID, runId: 'run-1', backendId: 'agy' },
      });
      expect(noSecret.statusCode).toBe(401);
      const afterNoSecret = (await ctx.docs.find<AuditLogDoc>('logs', {})).filter(
        (d) => d.fields?.event === 'auth.runner_lease.denied' && (d.fields?.details as Record<string, unknown> | undefined)?.reason === 'invalid_internal_secret',
      );
      expect(afterNoSecret).toHaveLength(1);
      expect((afterNoSecret[0]?.fields?.details as Record<string, unknown> | undefined)?.secretState).toBe('missing');

      const badSecret = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': 'wrong' },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, projectId: PROJECT_VALID, runId: 'run-1', backendId: 'agy' },
      });
      expect(badSecret.statusCode).toBe(401);
      const afterBadSecret = (await ctx.docs.find<AuditLogDoc>('logs', {})).filter(
        (d) => d.fields?.event === 'auth.runner_lease.denied' && (d.fields?.details as Record<string, unknown> | undefined)?.reason === 'invalid_internal_secret',
      );
      expect(afterBadSecret).toHaveLength(2);
      expect((afterBadSecret[1]?.fields?.details as Record<string, unknown> | undefined)?.secretState).toBe('invalid');

      const badSecretRevoke = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases/lease-1/revoke',
        headers: { 'x-internal-secret': 'wrong' },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, projectId: PROJECT_VALID },
      });
      expect(badSecretRevoke.statusCode).toBe(401);
      const afterBadRevoke = (await ctx.docs.find<AuditLogDoc>('logs', {})).filter(
        (d) => d.fields?.event === 'auth.runner_lease.denied' && (d.fields?.details as Record<string, unknown> | undefined)?.reason === 'invalid_internal_secret',
      );
      expect(afterBadRevoke).toHaveLength(3);
      expect((afterBadRevoke[2]?.fields?.details as Record<string, unknown> | undefined)?.path).toBe('/internal/auth/runner-leases/lease-1/revoke');

      const noSecretRevoke = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases/lease-1/revoke',
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, projectId: PROJECT_VALID },
      });
      expect(noSecretRevoke.statusCode).toBe(401);
      const afterNoSecretRevoke = (await ctx.docs.find<AuditLogDoc>('logs', {})).filter(
        (d) => d.fields?.event === 'auth.runner_lease.denied' && (d.fields?.details as Record<string, unknown> | undefined)?.reason === 'invalid_internal_secret',
      );
      expect(afterNoSecretRevoke).toHaveLength(4);
      expect((afterNoSecretRevoke[3]?.fields?.details as Record<string, unknown> | undefined)?.secretState).toBe('missing');
      expect((afterNoSecretRevoke[3]?.fields?.details as Record<string, unknown> | undefined)?.path).toBe('/internal/auth/runner-leases/lease-1/revoke');

      const foreignTenantProject = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_B, userId: ctx.otherTenantUser.userId, sessionFamilyId: ctx.otherTenantSession.familyId, projectId: PROJECT_VALID, runId: 'run-foreign', backendId: 'agy' },
      });
      expect(foreignTenantProject.statusCode).toBe(400);

      const missingProject = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, sessionFamilyId: ctx.devSession.familyId, runId: 'run-1', backendId: 'agy' },
      });
      expect(missingProject.statusCode).toBe(400);

      const unknownProject = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, sessionFamilyId: ctx.devSession.familyId, projectId: 'prj_unknown', runId: 'run-1', backendId: 'agy' },
      });
      expect(unknownProject.statusCode).toBe(400);

      const badTtl = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, sessionFamilyId: ctx.devSession.familyId, projectId: PROJECT_VALID, runId: 'run-1', backendId: 'agy', ttlMs: 1_000 },
      });
      expect(badTtl.statusCode).toBe(400);

      // Missing and revoked sessionFamilyId must fail closed in secured mode.
      const missingFamily = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, projectId: PROJECT_VALID, runId: 'run-1', backendId: 'agy' },
      });
      expect(missingFamily.statusCode).toBe(403);

      const revokedFamily = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, sessionFamilyId: ctx.revokedSession.familyId, projectId: PROJECT_VALID, runId: 'run-1', backendId: 'agy' },
      });
      expect(revokedFamily.statusCode).toBe(403);

      const delegated = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: {
          tenantId: TENANT_A,
          userId: ctx.devUser.userId,
          projectId: PROJECT_VALID,
          runId: 'run-1',
          backendId: 'agy',
          principalKind: 'pat',
        },
      });
      expect(delegated.statusCode).toBe(403);

      const pending = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.pendingUser.userId, sessionFamilyId: ctx.devSession.familyId, projectId: PROJECT_VALID, runId: 'run-1', backendId: 'agy' },
      });
      expect(pending.statusCode).toBe(403);

      const disabled = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.disabledUser.userId, sessionFamilyId: ctx.devSession.familyId, projectId: PROJECT_VALID, runId: 'run-1', backendId: 'agy' },
      });
      expect(disabled.statusCode).toBe(403);

      const crossTenant = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.otherTenantUser.userId, sessionFamilyId: ctx.otherTenantSession.familyId, projectId: PROJECT_VALID, runId: 'run-1', backendId: 'agy' },
      });
      expect(crossTenant.statusCode).toBe(403);

      const emptyCeiling = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.noPermUser.userId, sessionFamilyId: ctx.noPermSession.familyId, projectId: PROJECT_VALID, runId: 'run-1', backendId: 'agy' },
      });
      expect(emptyCeiling.statusCode).toBe(403);

      const wildcardReq = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: {
          tenantId: TENANT_A,
          userId: ctx.ownerUser.userId,
          sessionFamilyId: ctx.ownerSession.familyId,
          projectId: PROJECT_VALID,
          runId: 'run-1',
          backendId: 'agy',
          permissions: ['*'],
        },
      });
      expect(wildcardReq.statusCode).toBe(403);
      expect(wildcardReq.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');

      // Owner role holds ['*'] in PDP — lease must expand it to non-empty project-scoped perms minus org/IAM perms.
      const ownerLeaseRes = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: {
          tenantId: TENANT_A,
          userId: ctx.ownerUser.userId,
          sessionFamilyId: ctx.ownerSession.familyId,
          projectId: PROJECT_VALID,
          runId: 'run-owner',
          backendId: 'codex',
          executionScope: 'all',
        },
      });
      expect(ownerLeaseRes.statusCode).toBe(201);
      const ownerBody = ownerLeaseRes.json() as {
        leaseId: string;
        token: string;
        envVarName: string;
        isolatedEnvVarName: string;
      };
      expect(ownerBody.token.startsWith('kbl_pat_')).toBe(true);
      expect(ownerBody.envVarName).toBe('KB_MCP_TOKEN');
      expect(ownerBody.isolatedEnvVarName).toMatch(/^KB_MCP_TOKEN_[A-F0-9]{8}$/);

      const ownerRecord = await ctx.apiTokens.findActive(ownerBody.token, { realm: 'secured' });
      expect(ownerRecord).not.toBeNull();
      expect(ownerRecord?.credentialKind).toBe('runner-lease');
      expect(ownerRecord?.allowedProjectIds).toEqual([PROJECT_VALID]);
      expect(ownerRecord?.allowedPermissions?.length).toBeGreaterThan(0);
      expect(ownerRecord?.allowedPermissions).not.toContain('*');
      expect(ownerRecord?.allowedPermissions).not.toContain(PERMISSIONS.ACCOUNT_READ);
      expect(ownerRecord?.allowedPermissions).not.toContain(PERMISSIONS.ACCOUNT_WRITE);
      expect(ownerRecord?.allowedPermissions).not.toContain('users:write');
      expect(ownerRecord?.allowedPermissions).not.toContain('roles:manage');
      expect(ownerRecord?.allowedPermissions).not.toContain('project:members:manage');

      // Dev scope must strip MCP configuration & plugin write permissions.
      const devLeaseRes = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: {
          tenantId: TENANT_A,
          userId: ctx.devUser.userId,
          sessionFamilyId: ctx.devSession.familyId,
          projectId: PROJECT_VALID,
          runId: 'run-dev',
          backendId: 'agy',
          executionScope: 'dev',
        },
      });
      expect(devLeaseRes.statusCode).toBe(201);
      const devBody = devLeaseRes.json() as { token: string };
      const devRecord = await ctx.apiTokens.findActive(devBody.token, { realm: 'secured' });
      expect(devRecord?.allowedPermissions).toContain('plugin:@kb-labs/agents:run');
      expect(devRecord?.allowedPermissions).not.toContain('plugin:@kb-labs/agents:mcp-manage');
      expect(devRecord?.allowedPermissions).not.toContain(PERMISSIONS.PLUGINS_WRITE);
      expect(devRecord?.allowedPermissions).not.toContain(PERMISSIONS.PLATFORM_SETTINGS_WRITE);

      // Read-only scope must apply canonical fail-closed allowlist.
      const roLeaseRes = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: {
          tenantId: TENANT_A,
          userId: ctx.devUser.userId,
          sessionFamilyId: ctx.devSession.familyId,
          projectId: PROJECT_VALID,
          runId: 'run-ro',
          backendId: 'claude',
          executionScope: 'read-only',
        },
      });
      expect(roLeaseRes.statusCode).toBe(201);
      const roBody = roLeaseRes.json() as { token: string };
      const roRecord = await ctx.apiTokens.findActive(roBody.token, { realm: 'secured' });
      expect(roRecord?.allowedPermissions).toContain(PERMISSIONS.PLUGINS_READ);
      expect(roRecord?.allowedPermissions).toContain('plugin:@kb-labs/agents:access');
      expect(roRecord?.allowedPermissions).toContain('plugin:@kb-labs/agents:sessions-read');
      expect(roRecord?.allowedPermissions).not.toContain(PERMISSIONS.PROJECTS_WRITE);
      expect(roRecord?.allowedPermissions).not.toContain('plugin:@kb-labs/agents:fs-write');
      expect(roRecord?.allowedPermissions).not.toContain('plugin:@kb-labs/agents:run');
      expect(roRecord?.allowedPermissions).not.toContain('plugin:@kb-labs/agents:mcp-manage');

      // Security audit records issue/deny with zero raw tokens.
      const auditDocs = await ctx.docs.find<AuditLogDoc>('logs', {});
      const actions = auditDocs
        .filter((d) => d.fields?.origin === 'platform' && d.fields?.tenantId === TENANT_A)
        .map((d) => String(d.fields?.event ?? ''));
      expect(actions).toContain('auth.runner_lease.issued');
      expect(actions).toContain('auth.runner_lease.denied');
      expect(JSON.stringify(auditDocs)).not.toContain(ownerBody.token);
      expect(JSON.stringify(auditDocs)).not.toContain(devBody.token);
      expect(JSON.stringify(auditDocs)).not.toContain(roBody.token);
    } finally {
      await ctx.app.close();
    }
  });

  // case: S-508.5
  it('verifies real HTTP auth, hides leases from listByUser, preserves ordinary agent PATs, enforces project/run binding on revoke, records provenance audit, bumps policy revision, and invalidates on revoke/expiry', async () => {
    let clock = 1_700_000_000_000;
    const ctx = await setupFullGateway({ now: () => clock });
    try {
      const ordinaryPat = await ctx.apiTokens.create({
        userId: ctx.devUser.userId,
        tenantId: TENANT_A,
        realm: 'secured',
        name: 'my-ordinary-agent-pat',
        ttlMs: 3_600_000,
        allowedProjectIds: [PROJECT_VALID],
        allowedPermissions: [PERMISSIONS.PLUGINS_READ],
        purpose: 'agent',
      });

      const res = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: {
          tenantId: TENANT_A,
          userId: ctx.devUser.userId,
          sessionFamilyId: ctx.devSession.familyId,
          projectId: PROJECT_VALID,
          runId: 'run-revoke',
          backendId: 'agy',
          ttlMs: 60_000,
        },
      });
      expect(res.statusCode).toBe(201);
      const { leaseId, token } = res.json() as { leaseId: string; token: string };

      const visibleTokens = await ctx.apiTokens.listByUser(ctx.devUser.userId, { realm: 'secured' });
      expect(visibleTokens.map((t) => t.tokenId)).toEqual([ordinaryPat.record.tokenId]);

      const wrongRevoke = await ctx.app.inject({
        method: 'POST',
        url: `/internal/auth/runner-leases/${ordinaryPat.record.tokenId}/revoke`,
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, projectId: PROJECT_VALID },
      });
      expect(wrongRevoke.statusCode).toBe(404);
      expect(await ctx.apiTokens.findActive(ordinaryPat.token, { realm: 'secured' })).not.toBeNull();

      // Mismatched projectId or runId on revoke must return 404 and leave lease active.
      const wrongProject = await ctx.app.inject({
        method: 'POST',
        url: `/internal/auth/runner-leases/${leaseId}/revoke`,
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, projectId: 'prj_other00002', runId: 'run-revoke' },
      });
      expect(wrongProject.statusCode).toBe(404);
      const wrongRun = await ctx.app.inject({
        method: 'POST',
        url: `/internal/auth/runner-leases/${leaseId}/revoke`,
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, projectId: PROJECT_VALID, runId: 'run-wrong' },
      });
      expect(wrongRun.statusCode).toBe(404);

      for (const badRunId of ['', 123, 'bad\nid']) {
        const malformedRun = await ctx.app.inject({
          method: 'POST',
          url: `/internal/auth/runner-leases/${leaseId}/revoke`,
          headers: { 'x-internal-secret': INTERNAL_SECRET },
          payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, projectId: PROJECT_VALID, runId: badRunId },
        });
        expect(malformedRun.statusCode).toBe(400);
      }

      const okProbe = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${PROJECT_VALID}/lease-probe`,
        headers: {
          host: `${TENANT_A}.kblabs.ru`,
          authorization: `Bearer ${token}`,
        },
      });
      expect(okProbe.statusCode).toBe(200);

      const revBefore = await ctx.policyRevisions.getRevision(TENANT_A);
      const revoked = await ctx.app.inject({
        method: 'POST',
        url: `/internal/auth/runner-leases/${leaseId}/revoke`,
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, projectId: PROJECT_VALID, runId: 'run-revoke' },
      });
      expect(revoked.statusCode).toBe(200);
      expect(revoked.json()).toEqual({ revoked: true, status: 'revoked' });

      const revAfter = await ctx.policyRevisions.getRevision(TENANT_A);
      expect(revAfter).toBeGreaterThan(revBefore);

      // Revocation audit event includes projectId, runId, and backendId provenance.
      const auditDocs = await ctx.docs.find<AuditLogDoc>('logs', {});
      const revokedDoc = auditDocs.find((d) => d.fields?.event === 'auth.runner_lease.revoked');
      expect(revokedDoc?.fields?.projectId).toBe(PROJECT_VALID);
      expect(revokedDoc?.fields?.runId).toBe('run-revoke');
      expect((revokedDoc?.fields?.details as Record<string, unknown> | undefined)?.backendId).toBe('agy');

      const afterRevokeProbe = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${PROJECT_VALID}/lease-probe`,
        headers: {
          host: `${TENANT_A}.kblabs.ru`,
          authorization: `Bearer ${token}`,
        },
      });
      expect(afterRevokeProbe.statusCode).toBe(401);

      const res2 = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: {
          tenantId: TENANT_A,
          userId: ctx.devUser.userId,
          sessionFamilyId: ctx.devSession.familyId,
          projectId: PROJECT_VALID,
          runId: 'run-expire',
          backendId: 'gemini',
          ttlMs: 60_000,
        },
      });
      expect(res2.statusCode).toBe(201);
      const { token: token2 } = res2.json() as { token: string };
      clock += 60_001;
      const expiredProbe = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${PROJECT_VALID}/lease-probe`,
        headers: {
          host: `${TENANT_A}.kblabs.ru`,
          authorization: `Bearer ${token2}`,
        },
      });
      expect(expiredProbe.statusCode).toBe(401);
    } finally {
      await ctx.app.close();
    }
  });

  // case: S-508.5
  it('rolls back revocation when policy revision bump fails inside the transaction and commits atomically on retry', async () => {
    const ctx = await setupFullGateway();
    try {
      const issued = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: {
          tenantId: TENANT_A,
          userId: ctx.devUser.userId,
          sessionFamilyId: ctx.devSession.familyId,
          projectId: PROJECT_VALID,
          runId: 'run-tx-rollback',
          backendId: 'agy',
          ttlMs: 300_000,
        },
      });
      expect(issued.statusCode).toBe(201);
      const { leaseId, token } = issued.json() as { leaseId: string; token: string };

      const beforeRev = await ctx.policyRevisions.getRevision(TENANT_A);
      const beforeRevokedAudits = (await ctx.docs.find<AuditLogDoc>('logs', {})).filter(
        (d) => d.fields?.event === 'auth.runner_lease.revoked' && d.fields?.credentialId === leaseId,
      ).length;
      expect(beforeRevokedAudits).toBe(0);

      // Inject a one-shot failure after revokeRunnerLease executes inside the transaction.
      const originalBump = ctx.policyRevisions.bumpRevision.bind(ctx.policyRevisions);
      let failedOnce = false;
      ctx.policyRevisions.bumpRevision = async (...args) => {
        if (!failedOnce) {
          failedOnce = true;
          throw new Error('simulated revision store failure');
        }
        return originalBump(...args);
      };

      const failedRevoke = await ctx.app.inject({
        method: 'POST',
        url: `/internal/auth/runner-leases/${leaseId}/revoke`,
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, projectId: PROJECT_VALID, runId: 'run-tx-rollback' },
      });
      expect(failedRevoke.statusCode).toBe(500);

      // Lease MUST still be active, policyRevision unchanged, and no revoked audit persisted.
      const stillValidProbe = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${PROJECT_VALID}/lease-probe`,
        headers: {
          host: `${TENANT_A}.kblabs.ru`,
          authorization: `Bearer ${token}`,
        },
      });
      expect(stillValidProbe.statusCode).toBe(200);
      expect(await ctx.policyRevisions.getRevision(TENANT_A)).toBe(beforeRev);
      const midRevokedAudits = (await ctx.docs.find<AuditLogDoc>('logs', {})).filter(
        (d) => d.fields?.event === 'auth.runner_lease.revoked' && d.fields?.credentialId === leaseId,
      ).length;
      expect(midRevokedAudits).toBe(0);

      // Retry succeeds atomically: lease revoked, revision +1, provenance audit recorded.
      const retryRevoke = await ctx.app.inject({
        method: 'POST',
        url: `/internal/auth/runner-leases/${leaseId}/revoke`,
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: ctx.devUser.userId, projectId: PROJECT_VALID, runId: 'run-tx-rollback' },
      });
      expect(retryRevoke.statusCode).toBe(200);
      expect(retryRevoke.json()).toEqual({ revoked: true, status: 'revoked' });
      expect(await ctx.policyRevisions.getRevision(TENANT_A)).toBe(beforeRev + 1);

      const postRevokedAudits = (await ctx.docs.find<AuditLogDoc>('logs', {})).filter(
        (d) => d.fields?.event === 'auth.runner_lease.revoked' && d.fields?.credentialId === leaseId,
      );
      expect(postRevokedAudits).toHaveLength(1);
      expect(postRevokedAudits[0]?.fields?.projectId).toBe(PROJECT_VALID);
      expect(postRevokedAudits[0]?.fields?.runId).toBe('run-tx-rollback');
      expect((postRevokedAudits[0]?.fields?.details as Record<string, unknown> | undefined)?.backendId).toBe('agy');

      const revokedProbe = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${PROJECT_VALID}/lease-probe`,
        headers: {
          host: `${TENANT_A}.kblabs.ru`,
          authorization: `Bearer ${token}`,
        },
      });
      expect(revokedProbe.statusCode).toBe(401);
    } finally {
      await ctx.app.close();
    }
  });

  // case: S-508.4
  it('in local mode preserves valid x-internal-secret on /internal/*, honors simulatedPermissions, and restricts leases to local-admin', async () => {
    const ctx = await setupFullGateway({ localMode: true });
    try {
      const cleanEcho = await ctx.app.inject({
        method: 'GET',
        url: '/internal/echo-headers',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
      });
      expect(cleanEcho.statusCode).toBe(200);
      expect(cleanEcho.json()).toEqual({
        internalSecretPresent: true,
        forgedSource: null,
        forgedUserId: null,
      });

      const forgedEcho = await ctx.app.inject({
        method: 'GET',
        url: '/internal/echo-headers',
        headers: {
          'x-internal-secret': INTERNAL_SECRET,
          'x-kb-auth-source': 'browser-session',
          'x-kb-auth-user-id': 'spoofed-admin',
        },
      });
      expect(forgedEcho.statusCode).toBe(200);
      expect(forgedEcho.json()).toEqual({
        internalSecretPresent: false,
        forgedSource: null,
        forgedUserId: null,
      });

      const badLocal = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: { tenantId: TENANT_A, userId: 'usr_dev', projectId: PROJECT_VALID, runId: 'run-bad', backendId: 'agy' },
      });
      expect(badLocal.statusCode).toBe(403);

      const goodLocal = await ctx.app.inject({
        method: 'POST',
        url: '/internal/auth/runner-leases',
        headers: { 'x-internal-secret': INTERNAL_SECRET },
        payload: {
          tenantId: 'local',
          userId: 'local-admin',
          principalKind: 'local',
          projectId: PROJECT_VALID,
          runId: 'run-local',
          backendId: 'agy',
          simulatedPermissions: [PERMISSIONS.PLUGINS_READ],
        },
      });
      expect(goodLocal.statusCode).toBe(201);
      const { token } = goodLocal.json() as { token: string };
      const record = await ctx.apiTokens.findActive(token, { realm: 'local' });
      expect(record).not.toBeNull();
      expect(record?.allowedPermissions).toEqual([PERMISSIONS.PLUGINS_READ]);
    } finally {
      await ctx.app.close();
    }
  });
});
