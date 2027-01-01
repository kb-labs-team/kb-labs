/**
 * Tests for scoped PAT creation, server-side access profile resolution,
 * strict unknown-field rejection, fail-closed PDP enforcement, and
 * `GET /auth/token-profiles` (`S-103.9`, `S-103.10`).
 */

import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import bcryptjs from 'bcryptjs';
import { createInMemoryDocumentDatabase, createInMemoryKVStore } from '@kb-labs/sdk/testing';
import { PlatformAuditStore } from '@kb-labs/core-platform';
import { PERMISSIONS, WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import {
  UsersStore,
  CredentialsStore,
  MembershipsStore,
  SessionsStore,
  ApiTokensStore,
  InvitesStore,
  PasswordResetStore,
  RolesStore,
  RoleBindingsStore,
  ProjectMembershipsStore,
  PolicyRevisionsStore,
  ProviderRegistry,
  createTenantResolver,
  createUserAuthService,
  createEmailPasswordProvider,
  createPasswordPolicy,
  createPolicyPDP,
  createStubPDP,
  resolveTokenPermissionsInput,
  type JwtConfig,
} from '@kb-labs/gateway-auth';
import { createUserAuthMiddleware } from '../user-auth-middleware.js';
import { registerUserAuthRoutes } from '../user-routes.js';

const HOUR = 60 * 60 * 1000;
const JWT: JwtConfig = { secret: 'scoped-pat-test-secret-at-least-32-chars!!' };
const TENANT_ID = 'kb-cloud';
const HOST = `${TENANT_ID}.kblabs.ru`;

async function setup(options: { useUnifiedPdp?: boolean; withCatalog?: boolean } = {}) {
  const docs = createInMemoryDocumentDatabase();
  const kv = createInMemoryKVStore();
  const users = new UsersStore(docs);
  const credentials = new CredentialsStore(docs);
  const memberships = new MembershipsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: HOUR, graceWindowMs: 5_000 });
  const apiTokens = new ApiTokensStore(docs);
  const invites = new InvitesStore(docs);
  const passwordResets = new PasswordResetStore(docs);
  const authAudit = new PlatformAuditStore(docs);
  const policyRevisions = new PolicyRevisionsStore(docs, { kv });
  const roles = new RolesStore(docs, { policyRevisions });
  const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
  const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
  const providers = new ProviderRegistry();
  providers.register(createEmailPasswordProvider({ users, credentials, tenantId: TENANT_ID, bcryptCost: 4 }));

  const pdp = options.useUnifiedPdp === false
    ? ({
        check: async () => ({ allowed: true }),
        listPermissions: async () => [],
        enumeratePermissions: async () => [],
      } as unknown as ReturnType<typeof createStubPDP>)
    : createPolicyPDP({
        users,
        legacyMemberships: memberships,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
      });

  const userAuthService = createUserAuthService({
    users,
    credentials,
    memberships,
    sessions,
    invites,
    passwordResets,
    providers,
    passwordPolicy: createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false }),
    jwtConfig: JWT,
    accessTtlSec: 900,
    refreshTtlSec: HOUR / 1000,
    bcryptCost: 4,
  });

  const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.ru' });
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  app.addHook('onRequest', createUserAuthMiddleware({
    jwtConfig: JWT,
    users,
    apiTokens,
    sessions,
    tenantResolver,
    pdp,
  }));

  await registerUserAuthRoutes(app, {
    userAuthService,
    users,
    memberships,
    sessions,
    apiTokens,
    invites,
    authAudit,
    providers,
    pdp,
    tenantResolver,
    bootstrapTenantId: TENANT_ID,
    cookieOpts: { cookieSecure: false },
    accessTtlSec: 900,
    refreshTtlSec: HOUR / 1000,
    inviteTtlMs: 7 * 24 * HOUR,
    jwtConfig: JWT,
    docs,
    kv,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    ...(options.withCatalog ? {
      rbacPluginCatalog: {
        getCatalog: async () => ({
          tenantId: TENANT_ID,
          catalogRevision: 1,
          allPermissionIds: [
            PERMISSIONS.PROJECTS_READ,
            PERMISSIONS.WORKFLOWS_READ,
            PERMISSIONS.IAM_ROLES_MANAGE,
            PERMISSIONS.USERS_WRITE,
            'plugin:@kb-labs/agents:access',
            'plugin:@kb-labs/agents:run',
          ],
          platformPermissions: [
            { id: PERMISSIONS.PROJECTS_READ, title: 'Read projects' },
            { id: PERMISSIONS.WORKFLOWS_READ, title: 'Read workflows' },
            { id: PERMISSIONS.IAM_ROLES_MANAGE, title: 'Manage roles' },
            { id: PERMISSIONS.USERS_WRITE, title: 'Write users' },
          ],
          plugins: [
            {
              pluginId: '@kb-labs/agents',
              accessPermission: { id: 'plugin:@kb-labs/agents:access', title: 'Agents' },
              capabilities: [
                { id: 'plugin:@kb-labs/agents:run', title: 'Start agent runs' },
              ],
            },
          ],
        }),
      } as unknown as Parameters<typeof registerUserAuthRoutes>[1]['rbacPluginCatalog'],
    } : {}),
  });

  await app.ready();

  // Seed user
  const user = await users.create({
    userId: 'user-dev',
    tenantId: TENANT_ID,
    email: 'dev@example.com',
    username: 'dev',
    displayName: 'Dev User',
    status: 'active',
  });
  await credentials.setCredential({
    userId: user.userId,
    providerId: 'email-password',
    hash: await bcryptjs.hash('CorrectHorse1!', 4),
  });
  await memberships.addMembership({
    userId: user.userId,
    tenantId: TENANT_ID,
    groupId: 'tenant-member',
  });
  await roles.ensureBuiltInRoles(TENANT_ID);
  await policyRevisions.ensureRevision(TENANT_ID);

  const customReadRole = await roles.createRole({
    tenantId: TENANT_ID,
    slug: 'reader-custom',
    title: 'Custom Reader',
    scope: 'project',
    permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.WORKFLOWS_READ],
  });

  await projectMemberships.setProjectVisibility(TENANT_ID, 'proj-alpha', 'organization');

  await projectMemberships.setMembership({
    tenantId: TENANT_ID,
    projectId: 'proj-alpha',
    userId: user.userId,
    mode: 'explicit',
    updatedBy: 'test-admin',
  });

  await roleBindings.addBinding({
    tenantId: TENANT_ID,
    userId: user.userId,
    roleId: 'org-member',
    scopeType: 'organization',
    originType: 'manual',
    grantedBy: 'test-admin',
  });

  await roleBindings.addBinding({
    tenantId: TENANT_ID,
    userId: user.userId,
    roleId: 'developer',
    scopeType: 'project',
    projectId: 'proj-alpha',
    originType: 'manual',
    grantedBy: 'test-admin',
  });

  const loginRes = await app.inject({
    method: 'POST',
    url: '/auth/login/cli',
    headers: { host: HOST },
    payload: { email: 'dev@example.com', password: 'CorrectHorse1!' },
  });
  expect(loginRes.statusCode).toBe(200);
  const { accessToken } = loginRes.json<{ accessToken: string }>();

  return { app, accessToken, customReadRole, policyRevisions, apiTokens, user };
}

describe('S-103.9 / S-103.10 scoped PATs and server-side access profiles', () => {
  // case: S-103.9
  it('resolves all and custom role snapshots, and rejects removed heuristic presets, conflicts, and wildcards', async () => {
    const legacyPreset = await resolveTokenPermissionsInput({ profile: 'read-only' });
    expect(legacyPreset.ok).toBe(false);

    const all = await resolveTokenPermissionsInput({ profile: 'all' });
    expect(all).toEqual({ ok: true, profileId: 'all', allowedPermissions: null });

    const conflict = await resolveTokenPermissionsInput({
      profile: 'all',
      allowedPermissions: [PERMISSIONS.PROJECTS_READ],
    });
    expect(conflict.ok).toBe(false);

    const unknown = await resolveTokenPermissionsInput({ profile: 'deploy-super' });
    expect(unknown.ok).toBe(false);

    const wildcardRole = await resolveTokenPermissionsInput({
      profile: 'role:owner',
      resolveRolePermissions: async () => [WILDCARD_PERMISSION],
    });
    expect(wildcardRole.ok).toBe(false);
  });

  // case: S-103.9
  it('creates scoped PATs with profile, project, purpose, and custom role snapshots', async () => {
    const { app, accessToken, customReadRole, policyRevisions } = await setup();

    const readRes = await app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
      payload: {
        name: 'mcp-reader',
        allowedProjectIds: ['proj-alpha'],
        allowedPermissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.WORKFLOWS_READ],
        purpose: 'mcp',
      },
    });
    const permCheck = await app.inject({
      method: 'GET',
      url: '/auth/permissions?projectId=proj-alpha',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
    });
    expect(readRes.statusCode, `${readRes.body} | perms=${permCheck.body}`).toBe(201);
    const readJson = readRes.json();
    expect(readJson.token).toMatch(/^kbl_pat_/);
    expect(readJson.tokenRecord.purpose).toBe('mcp');
    expect(readJson.tokenRecord.allowedProjectIds).toEqual(['proj-alpha']);
    expect(readJson.tokenRecord.allowedPermissions).toContain(PERMISSIONS.PROJECTS_READ);
    expect(readJson.tokenRecord.allowedPermissions).not.toContain(PERMISSIONS.WORKFLOWS_WRITE);

    const roleRes = await app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
      payload: {
        name: 'custom-role-token',
        allowedProjectIds: ['proj-alpha'],
        profile: `role:${customReadRole.roleId}`,
        purpose: 'ci',
      },
    });
    expect(roleRes.statusCode).toBe(201);
    expect(roleRes.json().tokenRecord.allowedPermissions).toEqual([
      PERMISSIONS.PROJECTS_READ,
      PERMISSIONS.WORKFLOWS_READ,
    ]);

    const emptyRes = await app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
      payload: {
        name: 'zero-auth',
        allowedProjectIds: ['proj-alpha'],
        allowedPermissions: [],
        purpose: 'agent',
      },
    });
    expect(emptyRes.statusCode).toBe(201);
    expect(emptyRes.json().tokenRecord.allowedPermissions).toEqual([]);

    const beforeRev = await policyRevisions.getRevision(TENANT_ID);
    const revokeRes = await app.inject({
      method: 'POST',
      url: `/auth/tokens/${readJson.tokenRecord.tokenId}/revoke`,
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
    });
    expect(revokeRes.statusCode).toBe(200);
    const afterRev = await policyRevisions.getRevision(TENANT_ID);
    expect(afterRev).toBeGreaterThan(beforeRev);

    await app.close();
  });

  // case: S-103.9
  it('rejects unknown fields, unknown profiles, conflicting params, and privilege escalation', async () => {
    const { app, accessToken } = await setup();

    const unknownField = await app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
      payload: { name: 'bad', bogus: true },
    });
    expect(unknownField.statusCode).toBe(400);
    expect(unknownField.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');

    const badProfile = await app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
      payload: { name: 'bad', profile: 'does-not-exist' },
    });
    expect(badProfile.statusCode).toBe(400);
    expect(badProfile.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');

    const conflict = await app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
      payload: { name: 'bad', profile: 'all', allowedPermissions: [PERMISSIONS.PROJECTS_READ] },
    });
    expect(conflict.statusCode).toBe(400);
    expect(conflict.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');

    const escalation = await app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
      payload: {
        name: 'bad-escalation',
        allowedProjectIds: ['proj-alpha'],
        allowedPermissions: [PERMISSIONS.IAM_ROLES_MANAGE],
      },
    });
    expect(escalation.statusCode).toBe(403);
    expect(escalation.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');

    await app.close();
  });

  // case: S-103.9
  it('fails closed when creating a scoped PAT without unified PDP', async () => {
    const { app, accessToken } = await setup({ useUnifiedPdp: false });
    const res = await app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
      payload: {
        name: 'needs-pdp',
        allowedProjectIds: ['proj-alpha'],
        profile: 'all',
      },
    });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    await app.close();
  });

  // case: S-103.10
  it('lists built-in access profiles and non-wildcard custom roles from GET /auth/token-profiles', async () => {
    const { app, accessToken, customReadRole } = await setup();
    const res = await app.inject({
      method: 'GET',
      url: '/auth/token-profiles',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<{ profiles: Array<{ id: string }>; roles: Array<{ id: string }> }>();
    expect(body.profiles.map((p) => p.id)).toEqual(['all']);
    expect(body.roles.some((r) => r.id === `role:${customReadRole.roleId}`)).toBe(true);
    expect(body.roles.some((r) => r.id === 'role:system:owner')).toBe(false);
    await app.close();
  });

  // case: S-103.10
  it('attenuates roles and catalog permissions in GET /auth/token-profiles to the caller ceiling', async () => {
    const { app, accessToken } = await setup({ withCatalog: true });
    const res = await app.inject({
      method: 'GET',
      url: '/auth/token-profiles?projectId=proj-alpha',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<{
      roles: Array<{ id: string; permissions: string[] }>;
      catalog?: {
        platformPermissions: Array<{ id: string }>;
        plugins: Array<{ pluginId: string; accessPermissionId?: string; capabilities: Array<{ id: string }> }>;
      };
    }>();
    expect(body.catalog).toBeDefined();
    const platformIds = body.catalog!.platformPermissions.map((p) => p.id);
    expect(platformIds).toContain(PERMISSIONS.PROJECTS_READ);
    expect(platformIds).not.toContain(PERMISSIONS.IAM_ROLES_MANAGE);
    expect(platformIds).not.toContain(PERMISSIONS.USERS_WRITE);
    for (const role of body.roles) {
      expect(role.permissions).not.toContain(PERMISSIONS.IAM_ROLES_MANAGE);
      expect(role.permissions).not.toContain(PERMISSIONS.USERS_WRITE);
    }

    const bad = await app.inject({
      method: 'GET',
      url: '/auth/token-profiles?projectId=bad%20project!',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
    });
    expect(bad.statusCode).toBe(400);

    // Non-admin user can mint a PAT using an attenuated permission from body.catalog...
    const minted = await app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
      payload: {
        name: 'attenuated-ok',
        allowedProjectIds: ['proj-alpha'],
        allowedPermissions: [PERMISSIONS.PROJECTS_READ],
        purpose: 'mcp',
      },
    });
    expect(minted.statusCode, minted.body).toBe(201);

    // ...and is rejected with privilege escalation when requesting an omitted permission.
    const escalated = await app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: { host: HOST, authorization: `Bearer ${accessToken}` },
      payload: {
        name: 'attenuated-deny',
        allowedProjectIds: ['proj-alpha'],
        allowedPermissions: [PERMISSIONS.IAM_ROLES_MANAGE],
        purpose: 'mcp',
      },
    });
    expect(escalated.statusCode).toBe(403);
    expect(escalated.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');
    await app.close();
  });
});
