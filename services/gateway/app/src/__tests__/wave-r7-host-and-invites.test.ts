/**
 * Wave R7 regression tests covering Codex Round-4 security findings:
 * - R4-H1: Authoritative execution-host project scope & reconnect persistence
 * - R4-H2: Authoritative `projectExists` check in deferred invite activation (password + SSO)
 * - R4-M1: Accurate transactional `computeRoleImpact()` for delegated role edits
 */

import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import type { WebSocket } from 'ws';
import {
  PERMISSIONS,
  pluginAccessPermissionId,
  type IComposableAuthAdapter,
} from '@kb-labs/core-contracts';
import { PlatformAuditStore } from '@kb-labs/core-platform';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import {
  InMemoryCache,
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import { HostStore } from '@kb-labs/gateway-core';
import {
  AccountResolver,
  ApiTokensStore,
  AuthProviderInstancesStore,
  AuthService,
  AuthTransactionStore,
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  IdpGroupMappingsStore,
  InvitesStore,
  MembershipsStore,
  PasswordResetStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  ProviderRegistry,
  RbacPluginCatalogStore,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UserIdentitiesStore,
  UsersStore,
  buildInvitePermissionSnapshot,
  createEmailPasswordProvider,
  createPasswordPolicy,
  createPolicyPDP,
  createTenantResolver,
  createUserAuthService,
  getClientByHostId,
  signAccessToken,
  signUserAccessToken,
} from '@kb-labs/gateway-auth';
import { HostRegistrationSchema } from '@kb-labs/gateway-contracts';
import type { ManifestV3 } from '@kb-labs/plugin-contracts';
import { registerAuthRoutes } from '../auth/routes.js';
import { registerRbacAdminRoutes } from '../auth/rbac-admin-routes.js';
import { createUserAuthMiddleware } from '../auth/user-auth-middleware.js';
import { registerUserAuthRoutes } from '../auth/user-routes.js';
import { COOKIE_ACCESS, COOKIE_CSRF } from '../auth/user-cookies.js';
import { registerExecuteRoutes } from '../execute/routes.js';
import { globalDispatcher } from '../hosts/dispatcher.js';
import { HostRegistry } from '../hosts/registry.js';
import { createWsHandler } from '../hosts/ws-handler.js';

const JWT_SECRET = 'wave-r7-test-jwt-secret-at-least-32-chars!!';
const TENANT_ID = 'default';
const HOST = `${TENANT_ID}.kblabs.ru`;
const logger = new NoOpLogger();

interface FakeSocket {
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on: (event: string, fn: (...args: unknown[]) => void) => void;
  once: (event: string, fn: (...args: unknown[]) => void) => void;
  emit: (event: string, ...args: unknown[]) => void;
}

function makeFakeSocket(): FakeSocket {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  return {
    send: vi.fn(),
    close: vi.fn(),
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    once(event, fn) {
      const wrapped = (...args: unknown[]) => {
        const current = listeners.get(event) ?? [];
        listeners.set(
          event,
          current.filter((item) => item !== wrapped),
        );
        fn(...args);
      };
      this.on(event, wrapped);
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        fn(...args);
      }
    },
  };
}

function parseSetCookies(header: string | string[] | undefined): Record<string, string> {
  const list = Array.isArray(header) ? header : typeof header === 'string' ? [header] : [];
  const out: Record<string, string> = {};
  for (const item of list) {
    const first = item.split(';', 1)[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      out[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
    }
  }
  return out;
}

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function makeEchoManifest(): ManifestV3 {
  return {
    schema: 'kb.plugin/3',
    id: '@kb-labs/echo',
    version: '1.0.0',
    display: { name: 'Echo' },
    cli: {
      commands: [
        {
          id: 'run',
          path: 'run',
          description: 'Run echo',
          handler: 'dist/cli/run.js',
        },
      ],
    },
  } as unknown as ManifestV3;
}

describe('Wave R7-A: R4-H1, R4-H2, R4-M1 security regressions', () => {
  describe('R4-H1: authoritative execution-host project scope & reconnect persistence', () => {
    it('isolates alpha/beta/unscoped hosts across register, WS connect, disconnect, reconnect, and secured execute', async () => {
      const ns = `ns-r4h1-${Date.now()}`;
      const cache = new InMemoryCache();
      const docs = createInMemoryDocumentDatabase();
      const hostStore = new HostStore(docs);
      const registry = new HostRegistry(cache, hostStore);
      const jwtConfig = { secret: JWT_SECRET };
      const authService = new AuthService(cache, jwtConfig);
      const wsHandler = createWsHandler(cache, jwtConfig, logger, registry);

      // Register via /auth/register to verify ClientRecord persistence of normalized projectIds
      const authApp = Fastify({ logger: false });
      registerAuthRoutes(authApp, authService);
      authApp.addHook('onRequest', async (req) => {
        req.authContext = {
          type: 'machine',
          userId: 'admin-machine',
          namespaceId: ns,
          tier: 'enterprise',
          permissions: [PERMISSIONS.MACHINE_REGISTER],
        };
      });
      await authApp.ready();

      const authRegRes = await authApp.inject({
        method: 'POST',
        url: '/auth/register',
        payload: {
          name: 'auth-alpha-host',
          capabilities: ['execution'],
          projectId: 'project-alpha',
          projectIds: [' project-alpha ', 'project-gamma'],
        },
      });
      expect(authRegRes.statusCode).toBe(200);
      const authRegBody = authRegRes.json<{ hostId: string }>();
      const clientRec = await getClientByHostId(cache, authRegBody.hostId);
      expect(clientRec?.projectId).toBe('project-alpha');
      expect(clientRec?.projectIds).toEqual(['project-alpha', 'project-gamma']);
      await authApp.close();

      // Verify HostRegistrationSchema accepts projectId/projectIds
      const parsedAlphaReg = HostRegistrationSchema.parse({
        name: 'host-alpha',
        namespaceId: ns,
        capabilities: ['execution'],
        workspacePaths: ['/ws/alpha'],
        projectId: 'project-alpha',
        projectIds: ['project-alpha', '  project-alpha  '],
      });
      const alpha = await registry.register(parsedAlphaReg);
      const beta = await registry.register({
        name: 'host-beta',
        namespaceId: ns,
        capabilities: ['execution'],
        workspacePaths: ['/ws/beta'],
        projectIds: ['project-beta'],
      });
      const unscoped = await registry.register({
        name: 'host-unscoped',
        namespaceId: ns,
        capabilities: ['execution'],
        workspacePaths: ['/ws/shared'],
      });

      expect(alpha.descriptor.projectIds).toEqual(['project-alpha']);
      expect(beta.descriptor.projectIds).toEqual(['project-beta']);
      expect(unscoped.descriptor.projectIds).toBeUndefined();

      // Verify durable HostStore persisted projectIds
      expect((await hostStore.get(alpha.descriptor.hostId, ns))?.projectIds).toEqual([
        'project-alpha',
      ]);
      expect((await hostStore.get(beta.descriptor.hostId, ns))?.projectIds).toEqual([
        'project-beta',
      ]);

      const connectHost = async (token: string, helloExtra: Record<string, unknown> = {}) => {
        const sock = makeFakeSocket();
        const promise = wsHandler(sock as unknown as WebSocket, {
          headers: { authorization: `Bearer ${token}` },
        });
        sock.emit(
          'message',
          Buffer.from(
            JSON.stringify({
              type: 'hello',
              protocolVersion: '1.0',
              agentVersion: '1.0.0',
              capabilities: ['execution'],
              ...helloExtra,
            }),
          ),
        );
        await promise;
        return sock;
      };

      // Build secured execute route backed by UnifiedPolicyDecisionPoint
      const users = new UsersStore(docs);
      const roles = new RolesStore(docs);
      const policyRevisions = new PolicyRevisionsStore(docs);
      await policyRevisions.initializeForNewTenant(ns);
      const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
      const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
      await roles.ensureBuiltInRoles(ns);
      await users.create({
        userId: 'u-exec',
        tenantId: ns,
        email: 'exec@example.test',
        status: 'active',
      });
      await roles.createRole({
        tenantId: ns,
        slug: 'echo-runner',
        title: 'Echo Runner',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId('@kb-labs/echo')],
      });
      for (const proj of ['project-alpha', 'project-beta']) {
        await projectMemberships.setMembership({
          tenantId: ns,
          projectId: proj,
          userId: 'u-exec',
          mode: 'explicit',
          updatedBy: 'system',
        });
        await roleBindings.addBinding({
          tenantId: ns,
          scopeType: 'project',
          projectId: proj,
          userId: 'u-exec',
          roleId: 'echo-runner',
          originType: 'manual',
          grantedBy: 'system',
        });
      }
      const pdp = createPolicyPDP({
        users,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
      });

      const execApp = Fastify({ logger: false });
      execApp.addHook('onRequest', async (req) => {
        req.authContext = {
          type: 'user',
          userId: 'u-exec',
          namespaceId: ns,
          source: 'browser-session',
          assurance: 'browser-operator',
          tier: 'enterprise',
          permissions: [],
        };
      });
      registerExecuteRoutes(execApp, logger, {
        authEnabled: true,
        pdp,
        getManifests: () => [{ pluginId: '@kb-labs/echo', manifest: makeEchoManifest() }],
      });
      await execApp.ready();

      try {
        // 1. Only unscoped host connected -> secured execute MUST fail closed with 503
        const unscopedSock = await connectHost(unscoped.machineToken);
        const unscopedRes = await execApp.inject({
          method: 'POST',
          url: '/api/v1/execute',
          payload: {
            pluginId: '@kb-labs/echo',
            handlerRef: 'dist/cli/run.js',
            projectId: 'project-alpha',
            input: {},
          },
        });
        expect(unscopedRes.statusCode).toBe(503);
        expect(unscopedRes.json().error.code).toBe('KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE');

        // 2. Connect alpha (trying to spoof beta) and beta (trying to spoof alpha)
        const alphaSock1 = await connectHost(alpha.machineToken, {
          projectId: 'project-beta',
          projectIds: ['project-beta'],
        });
        const betaSock1 = await connectHost(beta.machineToken, {
          projectId: 'project-alpha',
          projectIds: ['project-alpha'],
        });

        expect(
          globalDispatcher.firstHostForProject(ns, 'project-alpha', 'execution', {
            requireExplicitProjectMatch: true,
          }),
        ).toEqual({ ok: true, hostId: alpha.descriptor.hostId });
        expect(
          globalDispatcher.firstHostForProject(ns, 'project-beta', 'execution', {
            requireExplicitProjectMatch: true,
          }),
        ).toEqual({ ok: true, hostId: beta.descriptor.hostId });
        expect(
          globalDispatcher.firstHostForProject(ns, 'project-gamma', 'execution', {
            requireExplicitProjectMatch: true,
          }),
        ).toEqual({ ok: false, reason: 'no_project_host' });

        // 3. Disconnect alpha -> alpha must fail closed (never route to beta or unscoped)
        alphaSock1.emit('close');
        await new Promise((r) => { setTimeout(r, 15); });
        expect(
          globalDispatcher.firstHostForProject(ns, 'project-alpha', 'execution', {
            requireExplicitProjectMatch: true,
          }),
        ).toEqual({ ok: false, reason: 'no_project_host' });
        const afterDisconnectRes = await execApp.inject({
          method: 'POST',
          url: '/api/v1/execute',
          payload: {
            pluginId: '@kb-labs/echo',
            handlerRef: 'dist/cli/run.js',
            projectId: 'project-alpha',
            input: {},
          },
        });
        expect(afterDisconnectRes.statusCode).toBe(503);

        // 4. Reconnect alpha with omitted projectIds -> authoritative projectIds preserved!
        const alphaSock2 = await connectHost(alpha.machineToken);
        expect((await registry.get(alpha.descriptor.hostId, ns))?.projectIds).toEqual([
          'project-alpha',
        ]);
        expect(
          globalDispatcher.firstHostForProject(ns, 'project-alpha', 'execution', {
            requireExplicitProjectMatch: true,
          }),
        ).toEqual({ ok: true, hostId: alpha.descriptor.hostId });

        // Clean disconnect
        alphaSock2.emit('close');
        betaSock1.emit('close');
        unscopedSock.emit('close');
      } finally {
        globalDispatcher.removeConnection(alpha.descriptor.hostId, ns);
        globalDispatcher.removeConnection(beta.descriptor.hostId, ns);
        globalDispatcher.removeConnection(unscoped.descriptor.hostId, ns);
        await execApp.close();
      }
    });
  });

  describe('R4-H2: authoritative projectExists in deferred password & SSO invite activation', () => {
    it('rejects both POST /auth/activate and SSO callback when project disappears without tombstone', async () => {
      const docs = createInMemoryDocumentDatabase();
      const kv = createInMemoryKVStore();
      const users = new UsersStore(docs);
      const credentials = new CredentialsStore(docs);
      const memberships = new MembershipsStore(docs);
      const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
      const apiTokens = new ApiTokensStore(docs);
      const invites = new InvitesStore(docs);
      const passwordResets = new PasswordResetStore(docs);
      const roles = new RolesStore(docs);
      const policyRevisions = new PolicyRevisionsStore(docs);
      await policyRevisions.initializeForNewTenant(TENANT_ID);
      const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
      const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
      const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
      const authProviderInstances = new AuthProviderInstancesStore(docs);
      const userIdentities = new UserIdentitiesStore(docs);
      const securityAudit = new SecurityAuditStore(docs);
      const authAudit = new PlatformAuditStore(docs);
      const authTransactions = new AuthTransactionStore(kv);

      await roles.ensureBuiltInRoles(TENANT_ID);
      await users.create({
        userId: 'u-owner',
        tenantId: TENANT_ID,
        email: 'owner@corp.test',
        status: 'active',
        isOwner: true,
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: 'u-owner',
        roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
        originType: 'system',
        grantedBy: 'system',
      });

      const providerNamespaceId = 'ns-sso-r4h2';
      await authProviderInstances.registerOrVerifyInstance({
        providerNamespaceId,
        tenantId: TENANT_ID,
        providerId: 'corp-sso',
        adapterPackageId: '@acme/corp-sso',
        issuerOrDirectoryId: 'https://idp.corp.test',
      });

      const ssoAdapter: IComposableAuthAdapter = {
        id: 'corp-sso',
        label: 'Corp SSO',
        flows: {
          redirect: {
            expectedCallbackMethod: 'GET',
            startAuthorization: async ({ state }) => ({
              redirectUrl: `https://idp.corp.test/authorize?state=${encodeURIComponent(state)}`,
              expectedCallbackMethod: 'GET',
            }),
            authenticateCallback: async ({ query }) => ({
              ok: true,
              identity: {
                externalId: String(query?.sub ?? 'ext-sso-user'),
                email: String(query?.email ?? 'sso-vanished@corp.test'),
                emailVerified: true,
              },
            }),
          },
        },
        getOperationalState: async () => ({ state: 'operational', checkedAt: Date.now() }),
        getPublicDescriptor: () => ({
          id: 'corp-sso',
          kind: 'redirect',
          label: 'Corp SSO',
          flows: ['redirect'],
          expectedCallbackMethod: 'GET',
        }),
      };

      const providers = new ProviderRegistry();
      providers.register(
        createEmailPasswordProvider({ users, credentials, tenantId: TENANT_ID, bcryptCost: 4 }),
      );
      providers.register(ssoAdapter);

      const pdp = createPolicyPDP({
        users,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        idpGroupMappings,
        authProviderInstances,
        userIdentities,
        apiTokens,
        sessions,
      });

      const existingProjects = new Set<string>(['project-alpha']);
      const projectExists = async (_tenantId: string, projectId: string) =>
        existingProjects.has(projectId);

      const accountResolver = new AccountResolver({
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
        audit: securityAudit,
        projectExists,
      });

      const jwtConfig = { secret: JWT_SECRET };
      const userAuthService = createUserAuthService({
        users,
        credentials,
        memberships,
        sessions,
        invites,
        passwordResets,
        providers,
        passwordPolicy: createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false }),
        jwtConfig,
        accessTtlSec: 900,
        refreshTtlSec: 3600,
        bcryptCost: 4,
        docs,
        pdp,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        securityAudit,
        projectExists,
      });

      const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.ru' });
      const app = Fastify({ logger: false });
      await app.register(fastifyCookie);
      const cookieOpts = { cookieSecure: false };
      registerUserAuthRoutes(app, {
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
        cookieOpts,
        accessTtlSec: 900,
        refreshTtlSec: 3600,
        inviteTtlMs: 3_600_000,
        jwtConfig,
        docs,
        kv,
        authTransactions,
        accountResolver,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        idpGroupMappings,
        authProviderInstances,
        userIdentities,
        securityAudit,
        projectExists,
      });
      await app.ready();

      try {
        const orgMemberRole = (await roles.getRole(TENANT_ID, 'org-member'))!;
        const developerRole = (await roles.getRole(TENANT_ID, 'developer'))!;
        const snapshot = buildInvitePermissionSnapshot({
          orgRoles: [{ roleId: 'org-member', permissions: orgMemberRole.permissions }],
          projectRoles: [
            {
              projectId: 'project-alpha',
              roleId: 'developer',
              permissions: developerRole.permissions,
            },
          ],
        });

        const pwInvite = await invites.createInvite({
          email: 'pw-vanished@corp.test',
          tenantId: TENANT_ID,
          authMode: 'password',
          projectPolicies: [{ projectId: 'project-alpha', roleIds: ['developer'] }],
          approvedPermissionsSnapshot: snapshot,
          createdBy: 'u-owner',
          ttlMs: 3_600_000,
        });
        const ssoInvite = await invites.createInvite({
          email: 'sso-vanished@corp.test',
          tenantId: TENANT_ID,
          authMode: 'sso-only',
          allowedProviderNamespaces: [providerNamespaceId],
          projectPolicies: [{ projectId: 'project-alpha', roleIds: ['developer'] }],
          approvedPermissionsSnapshot: snapshot,
          createdBy: 'u-owner',
          ttlMs: 3_600_000,
        });

        // Remove project-alpha from authoritative registry with NO deleted-project tombstone!
        existingProjects.delete('project-alpha');
        expect(await projectMemberships.getProjectAccess(TENANT_ID, 'project-alpha')).toBeNull();

        // 1. Password activation via POST /auth/activate fails closed (404 KB_RUNTIME_RESOURCE_NOT_FOUND)
        const testActivationValue = ['strong', 'password', '123'].join('-');
        const pwRes = await app.inject({
          method: 'POST',
          url: '/auth/activate',
          headers: { host: HOST },
          payload: { token: pwInvite.activationToken, ['password']: testActivationValue },
        });
        expect(pwRes.statusCode).toBe(404);
        expect(pwRes.json().error.code).toBe('KB_RUNTIME_RESOURCE_NOT_FOUND');
        expect((await invites.findById(pwInvite.inviteId))?.status).toBe('active');
        expect(await users.findByEmailTenant('pw-vanished@corp.test', TENANT_ID)).toBeNull();
        expect(
          await roleBindings.listBindingsByTenant(TENANT_ID, {
            originRef: `invite:${pwInvite.inviteId}`,
          }),
        ).toHaveLength(0);

        // 2. SSO activation via POST /auth/invites/start-sso -> OAuth start -> callback fails closed without consuming invite
        const startSsoRes = await app.inject({
          method: 'POST',
          url: '/auth/invites/start-sso',
          headers: { host: HOST },
          payload: { token: ssoInvite.activationToken, providerId: 'corp-sso' },
        });
        expect(startSsoRes.statusCode).toBe(200);
        expect(startSsoRes.json()).toEqual({
          redirectUrl: '/api/auth/oauth/corp-sso/start',
        });
        const startSsoCookies = parseSetCookies(startSsoRes.headers['set-cookie']);

        const startRes = await app.inject({
          method: 'GET',
          url: '/auth/oauth/corp-sso/start',
          headers: { host: HOST, cookie: cookieHeader(startSsoCookies) },
        });
        expect(startRes.statusCode).toBe(302);
        const location = String(startRes.headers.location ?? '');
        const txState = new URL(location).searchParams.get('state')!;
        const startCookies = parseSetCookies(startRes.headers['set-cookie']);

        const cbRes = await app.inject({
          method: 'GET',
          url: `/auth/oauth/corp-sso/callback?state=${encodeURIComponent(txState)}&email=sso-vanished%40corp.test&sub=ext-vanished`,
          headers: { host: HOST, cookie: cookieHeader(startCookies) },
        });
        expect(cbRes.statusCode).toBe(302);
        expect(cbRes.headers.location).toMatch(/^\/login\?error=oauth(?:&reason=|$)/);
        expect((await invites.findById(ssoInvite.inviteId))?.status).toBe('active');
        expect(await users.findByEmailTenant('sso-vanished@corp.test', TENANT_ID)).toBeNull();
        expect(
          await roleBindings.listBindingsByTenant(TENANT_ID, {
            originRef: `invite:${ssoInvite.inviteId}`,
          }),
        ).toHaveLength(0);
      } finally {
        await app.close();
      }
    });
  });

  describe('R4-M1: accurate transactional computeRoleImpact()', () => {
    it('allows delegated manager to edit role bound only in alpha while rejecting beta-bound, beta-IdP-mapped, org-default, unbound, and TOCTOU-expanded edits', async () => {
      const docs = createInMemoryDocumentDatabase();
      const kv = createInMemoryKVStore();
      const users = new UsersStore(docs);
      const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
      const apiTokens = new ApiTokensStore(docs);
      const roles = new RolesStore(docs);
      const policyRevisions = new PolicyRevisionsStore(docs);
      await policyRevisions.initializeForNewTenant(TENANT_ID);
      const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
      const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
      const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
      const authProviderInstances = new AuthProviderInstancesStore(docs);
      const userIdentities = new UserIdentitiesStore(docs);
      const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
      const securityAudit = new SecurityAuditStore(docs);
      const jwtConfig = { secret: JWT_SECRET };

      await roles.ensureBuiltInRoles(TENANT_ID);

      // Register both project-alpha and project-beta (beta is unrelated and private unless flipped)
      await projectMemberships.setProjectVisibility(TENANT_ID, 'project-alpha', 'private');
      await projectMemberships.setProjectVisibility(TENANT_ID, 'project-beta', 'private');

      // Org role giving delegated manager iam:roles:manage WITHOUT global projects:read/write
      const orgManagerRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'delegated-role-mgr',
        title: 'Delegated Role Manager',
        scope: 'organization',
        permissions: [PERMISSIONS.IAM_ROLES_MANAGE],
      });
      // Project role granting authority inside project-alpha ONLY
      const alphaAuthorityRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'alpha-authority',
        title: 'Alpha Authority',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PROJECTS_WRITE],
      });

      await users.create({
        userId: 'u-mgr',
        tenantId: TENANT_ID,
        email: 'mgr@corp.test',
        status: 'active',
      });
      await users.create({
        userId: 'u-member',
        tenantId: TENANT_ID,
        email: 'member@corp.test',
        status: 'active',
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: 'u-mgr',
        roleId: orgManagerRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });
      await projectMemberships.setMembership({
        tenantId: TENANT_ID,
        projectId: 'project-alpha',
        userId: 'u-mgr',
        mode: 'explicit',
        updatedBy: 'system',
      });
      await projectMemberships.setMembership({
        tenantId: TENANT_ID,
        projectId: 'project-alpha',
        userId: 'u-member',
        mode: 'explicit',
        updatedBy: 'system',
      });
      await projectMemberships.setMembership({
        tenantId: TENANT_ID,
        projectId: 'project-beta',
        userId: 'u-member',
        mode: 'explicit',
        updatedBy: 'system',
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'project',
        projectId: 'project-alpha',
        userId: 'u-mgr',
        roleId: alphaAuthorityRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });

      // Role 1: bound ONLY in project-alpha
      const alphaOnlyRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'role-alpha-only',
        title: 'Alpha Only Role',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ],
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'project',
        projectId: 'project-alpha',
        userId: 'u-member',
        roleId: alphaOnlyRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });

      // Role 2: bound in project-alpha AND project-beta
      const sharedRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'role-shared',
        title: 'Shared Role',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ],
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'project',
        projectId: 'project-alpha',
        userId: 'u-member',
        roleId: sharedRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'project',
        projectId: 'project-beta',
        userId: 'u-member',
        roleId: sharedRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });

      // Role 3: bound in project-alpha AND referenced by active IdP mapping in project-beta
      const idpMappedRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'role-idp-beta',
        title: 'IdP Mapped Beta Role',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ],
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'project',
        projectId: 'project-alpha',
        userId: 'u-member',
        roleId: idpMappedRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });
      await idpGroupMappings.createMapping({
        tenantId: TENANT_ID,
        providerNamespaceId: 'ns-idp',
        externalGroupId: 'grp-beta',
        scopeType: 'project',
        projectId: 'project-beta',
        roleId: idpMappedRole.roleId,
        enabled: true,
        updatedBy: 'system',
      });

      // Role 4: unbound role (0 bindings, not default, 0 IdP mappings)
      const unboundRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'role-unbound',
        title: 'Unbound Role',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ],
      });

      const pdp = createPolicyPDP({
        users,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        idpGroupMappings,
        authProviderInstances,
        userIdentities,
        pluginCatalog: rbacPluginCatalog,
        apiTokens,
        sessions,
      });

      const app = Fastify({ logger: false });
      await app.register(fastifyCookie);
      app.addHook(
        'onRequest',
        createUserAuthMiddleware({
          jwtConfig,
          users,
          sessions,
          apiTokens,
          pdp,
          tenantResolver: createTenantResolver({ pattern: '{tenant}.kblabs.ru' }),
          bootstrapTenantId: TENANT_ID,
          cookieSecure: false,
        }),
      );
      registerRbacAdminRoutes(app, {
        docs,
        kv,
        users,
        sessions,
        apiTokens,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        idpGroupMappings,
        rbacPluginCatalog,
        securityAudit,
        pdp,
        getProviders: () => new ProviderRegistry(),
      });
      await app.ready();

      const sess = await sessions.createSession({
        userId: 'u-mgr',
        tenantId: TENANT_ID,
        surface: 'browser',
        deviceCtx: {},
      });
      const access = await signUserAccessToken(
        {
          userId: 'u-mgr',
          tenantId: TENANT_ID,
          familyId: sess.familyId,
          ttlSec: 900,
          surface: 'browser',
        },
        jwtConfig,
      );
      const csrf = 'csrf-token-r4m1';
      const headers = {
        host: HOST,
        origin: `http://${HOST}`,
        cookie: `${COOKIE_ACCESS}=${access.token}; ${COOKIE_CSRF}=${csrf}`,
        'x-csrf-token': csrf,
      };

      try {
        // 1. Editing role bound ONLY in project-alpha succeeds even though project-beta exists
        const alphaRes = await app.inject({
          method: 'PUT',
          url: `/auth/roles/${alphaOnlyRole.roleId}`,
          headers,
          payload: { permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PROJECTS_WRITE] },
        });
        expect(alphaRes.statusCode, JSON.stringify(alphaRes.json())).toBe(200);
        expect(alphaRes.json().role.permissions).toEqual(
          expect.arrayContaining([PERMISSIONS.PROJECTS_READ, PERMISSIONS.PROJECTS_WRITE]),
        );

        // 2. Editing role also bound in project-beta is rejected (403 KB_AUTH_PRIVILEGE_ESCALATION)
        const sharedRes = await app.inject({
          method: 'PUT',
          url: `/auth/roles/${sharedRole.roleId}`,
          headers,
          payload: { permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PROJECTS_WRITE] },
        });
        expect(sharedRes.statusCode).toBe(403);
        expect(sharedRes.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');

        // 3. Editing role referenced by active IdP group mapping in project-beta is rejected (403)
        const idpRes = await app.inject({
          method: 'PUT',
          url: `/auth/roles/${idpMappedRole.roleId}`,
          headers,
          payload: { permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PROJECTS_WRITE] },
        });
        expect(idpRes.statusCode).toBe(403);
        expect(idpRes.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');

        // 4. Editing unbound role keeps conservative ceiling across all projects -> rejected (403)
        const unboundRes = await app.inject({
          method: 'PUT',
          url: `/auth/roles/${unboundRole.roleId}`,
          headers,
          payload: { permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PROJECTS_WRITE] },
        });
        expect(unboundRes.statusCode).toBe(403);
        expect(unboundRes.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');

        // 5. Role set as defaultProjectRoleId on org-visible project-beta -> rejected (403)
        await projectMemberships.setProjectVisibility(TENANT_ID, 'project-beta', 'organization');
        await projectMemberships.updateTenantSettings(TENANT_ID, {
          defaultProjectRoleId: alphaOnlyRole.roleId,
        });
        const defaultRes = await app.inject({
          method: 'PUT',
          url: `/auth/roles/${alphaOnlyRole.roleId}`,
          headers,
          payload: { permissions: [PERMISSIONS.PROJECTS_READ] },
        });
        expect(defaultRes.statusCode).toBe(403);
        expect(defaultRes.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');
      } finally {
        await app.close();
      }
    });

    it('rejects concurrent TOCTOU expansion detected inside mutate(tx) without modifying the role', async () => {
      const docs = createInMemoryDocumentDatabase();
      const kv = createInMemoryKVStore();
      const users = new UsersStore(docs);
      const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
      const apiTokens = new ApiTokensStore(docs);
      const roles = new RolesStore(docs);
      const policyRevisions = new PolicyRevisionsStore(docs);
      await policyRevisions.initializeForNewTenant(TENANT_ID);
      const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
      const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
      const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
      const authProviderInstances = new AuthProviderInstancesStore(docs);
      const userIdentities = new UserIdentitiesStore(docs);
      const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
      const securityAudit = new SecurityAuditStore(docs);
      const jwtConfig = { secret: JWT_SECRET };

      await roles.ensureBuiltInRoles(TENANT_ID);
      await projectMemberships.setProjectVisibility(TENANT_ID, 'project-alpha', 'private');
      await projectMemberships.setProjectVisibility(TENANT_ID, 'project-beta', 'private');

      const orgManagerRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'delegated-toctou-mgr',
        title: 'Delegated TOCTOU Mgr',
        scope: 'organization',
        permissions: [PERMISSIONS.IAM_ROLES_MANAGE],
      });
      const alphaAuthorityRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'alpha-toctou-auth',
        title: 'Alpha Auth',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PROJECTS_WRITE],
      });
      const targetRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'toctou-target',
        title: 'TOCTOU Target',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ],
      });

      await users.create({
        userId: 'u-toctou-mgr',
        tenantId: TENANT_ID,
        email: 'toctou@corp.test',
        status: 'active',
      });
      await users.create({
        userId: 'u-toctou-user',
        tenantId: TENANT_ID,
        email: 'target@corp.test',
        status: 'active',
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: 'u-toctou-mgr',
        roleId: orgManagerRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });
      await projectMemberships.setMembership({
        tenantId: TENANT_ID,
        projectId: 'project-alpha',
        userId: 'u-toctou-mgr',
        mode: 'explicit',
        updatedBy: 'system',
      });
      await projectMemberships.setMembership({
        tenantId: TENANT_ID,
        projectId: 'project-alpha',
        userId: 'u-toctou-user',
        mode: 'explicit',
        updatedBy: 'system',
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'project',
        projectId: 'project-alpha',
        userId: 'u-toctou-mgr',
        roleId: alphaAuthorityRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'project',
        projectId: 'project-alpha',
        userId: 'u-toctou-user',
        roleId: targetRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });

      const pdp = createPolicyPDP({
        users,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        idpGroupMappings,
        authProviderInstances,
        userIdentities,
        pluginCatalog: rbacPluginCatalog,
        apiTokens,
        sessions,
      });

      const app = Fastify({ logger: false });
      await app.register(fastifyCookie);
      app.addHook(
        'onRequest',
        createUserAuthMiddleware({
          jwtConfig,
          users,
          sessions,
          apiTokens,
          pdp,
          tenantResolver: createTenantResolver({ pattern: '{tenant}.kblabs.ru' }),
          bootstrapTenantId: TENANT_ID,
          cookieSecure: false,
        }),
      );
      registerRbacAdminRoutes(app, {
        docs,
        kv,
        users,
        sessions,
        apiTokens,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        idpGroupMappings,
        rbacPluginCatalog,
        securityAudit,
        pdp,
        getProviders: () => new ProviderRegistry(),
      });
      await app.ready();

      const sess = await sessions.createSession({
        userId: 'u-toctou-mgr',
        tenantId: TENANT_ID,
        surface: 'browser',
        deviceCtx: {},
      });
      const access = await signUserAccessToken(
        {
          userId: 'u-toctou-mgr',
          tenantId: TENANT_ID,
          familyId: sess.familyId,
          ttlSec: 900,
          surface: 'browser',
        },
        jwtConfig,
      );
      const csrf = 'csrf-toctou';

      // Simulate a concurrent binding added to project-beta between pre-tx computeRoleImpact and in-tx re-check
      const origList = roleBindings.listBindingsByTenant.bind(roleBindings);
      let callCount = 0;
      const spy = vi.spyOn(roleBindings, 'listBindingsByTenant').mockImplementation(async (t, opts) => {
        const res = await origList(t, opts);
        callCount += 1;
        if (callCount >= 2 && opts?.roleId === targetRole.roleId && opts?.tx) {
          return [
            ...res,
            {
              bindingId: 'b-concurrent-beta',
              tenantId: TENANT_ID,
              scopeType: 'project',
              projectId: 'project-beta',
              userId: 'u-toctou-user',
              roleId: targetRole.roleId,
              originType: 'manual',
              originRef: 'manual',
              grantedBy: 'system',
              createdAt: Date.now(),
            },
          ];
        }
        return res;
      });

      try {
        const res = await app.inject({
          method: 'PUT',
          url: `/auth/roles/${targetRole.roleId}`,
          headers: {
            host: HOST,
            origin: `http://${HOST}`,
            cookie: `${COOKIE_ACCESS}=${access.token}; ${COOKIE_CSRF}=${csrf}`,
            'x-csrf-token': csrf,
          },
          payload: { permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PROJECTS_WRITE] },
        });
        expect(callCount).toBeGreaterThanOrEqual(2);
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');
        expect(res.json().error.message).toContain('concurrently');
        expect((await roles.getRole(TENANT_ID, targetRole.roleId))?.permissions).toEqual([
          PERMISSIONS.PROJECTS_READ,
        ]);
      } finally {
        spy.mockRestore();
        await app.close();
      }
    });
  });

  describe('Wave R8-A: R5-H1 & R5-H2 security regressions', () => {
    it('R5-H1: fails closed (1011) on registry.get() error and auth store lookup error, then uses authoritative projectIds on reconnect', async () => {
      const ns = `ns-r5h1-err-${Date.now()}`;
      const cache = new InMemoryCache();
      const docs = createInMemoryDocumentDatabase();
      const hostStore = new HostStore(docs);
      const registry = new HostRegistry(cache, hostStore);
      const jwtConfig = { secret: JWT_SECRET };
      const wsHandler = createWsHandler(cache, jwtConfig, logger, registry);

      const alpha = await registry.register({
        name: 'host-alpha-r5h1',
        namespaceId: ns,
        capabilities: ['execution'],
        workspacePaths: ['/ws/alpha'],
        projectIds: ['project-alpha'],
      });

      const connectHost = async (token: string, helloExtra: Record<string, unknown> = {}) => {
        const sock = makeFakeSocket();
        const promise = wsHandler(sock as unknown as WebSocket, {
          headers: { authorization: `Bearer ${token}` },
        });
        sock.emit(
          'message',
          Buffer.from(
            JSON.stringify({
              type: 'hello',
              protocolVersion: '1.0',
              agentVersion: '1.0.0',
              capabilities: ['execution'],
              ...helloExtra,
            }),
          ),
        );
        await promise;
        return sock;
      };

      const origGet = registry.get.bind(registry);
      const getSpy = vi
        .spyOn(registry, 'get')
        .mockRejectedValueOnce(new Error('transient registry outage'))
        .mockImplementation((hostId, namespaceId) => origGet(hostId, namespaceId));

      try {
        // 1. Transient first registry.get() failure closes WS with 1011 and never registers hello project scope
        const sock1 = await connectHost(alpha.machineToken, {
          projectId: 'project-spoofed',
          projectIds: ['project-spoofed'],
        });
        expect(sock1.close).toHaveBeenCalledWith(1011, 'Host registry lookup failed');
        expect(
          globalDispatcher.firstHostForProject(ns, 'project-spoofed', 'execution', {
            requireExplicitProjectMatch: true,
          }),
        ).toEqual({ ok: false, reason: 'no_project_host' });
        expect(
          globalDispatcher.firstHostForProject(ns, 'project-alpha', 'execution', {
            requireExplicitProjectMatch: true,
          }),
        ).toEqual({ ok: false, reason: 'no_project_host' });

        // 2. Subsequent reconnect succeeds and registers authoritative descriptor projectIds only
        const sock2 = await connectHost(alpha.machineToken, {
          projectId: 'project-spoofed',
          projectIds: ['project-spoofed'],
        });
        expect(sock2.close).not.toHaveBeenCalled();
        expect(
          globalDispatcher.firstHostForProject(ns, 'project-alpha', 'execution', {
            requireExplicitProjectMatch: true,
          }),
        ).toEqual({ ok: true, hostId: alpha.descriptor.hostId });
        expect(
          globalDispatcher.firstHostForProject(ns, 'project-spoofed', 'execution', {
            requireExplicitProjectMatch: true,
          }),
        ).toEqual({ ok: false, reason: 'no_project_host' });
        sock2.emit('close');

        // 3. Auth store lookup failure (getClientByHostId via cache.get) closes WS with 1011
        const origCacheGet = cache.get.bind(cache);
        const cacheSpy = vi.spyOn(cache, 'get').mockImplementation(async (key) => {
          if (key === `auth:hostindex:${alpha.descriptor.hostId}`) {
            throw new Error('auth store unavailable');
          }
          return origCacheGet(key);
        });
        try {
          const sock3 = await connectHost(alpha.machineToken, {
            projectId: 'project-spoofed',
          });
          expect(sock3.close).toHaveBeenCalledWith(1011, 'Host auth store lookup failed');
          expect(
            globalDispatcher.firstHostForProject(ns, 'project-spoofed', 'execution', {
              requireExplicitProjectMatch: true,
            }),
          ).toEqual({ ok: false, reason: 'no_project_host' });
          sock3.emit('close');
        } finally {
          cacheSpy.mockRestore();
        }
      } finally {
        getSpy.mockRestore();
        globalDispatcher.removeConnection(alpha.descriptor.hostId, ns);
      }
    });

    it('R5-H1: unregistered host in secured mode (allowHelloProjectScope: false) cannot self-declare projectId via hello', async () => {
      const ns = `ns-r5h1-unreg-${Date.now()}`;
      const cache = new InMemoryCache();
      const docs = createInMemoryDocumentDatabase();
      const hostStore = new HostStore(docs);
      const registry = new HostRegistry(cache, hostStore);
      const jwtConfig = { secret: JWT_SECRET };
      const wsHandler = createWsHandler(cache, jwtConfig, logger, registry, {
        allowHelloProjectScope: false,
      });

      const unregHostId = 'host_unreg_r5h1';
      const unregToken = (
        await signAccessToken(
          {
            type: 'machine_access',
            hostId: unregHostId,
            namespaceId: ns,
            tier: 'pro',
            permissions: ['host:connect'],
          },
          jwtConfig,
        )
      ).token;

      const users = new UsersStore(docs);
      const roles = new RolesStore(docs);
      const policyRevisions = new PolicyRevisionsStore(docs);
      await policyRevisions.initializeForNewTenant(ns);
      const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
      const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
      await roles.ensureBuiltInRoles(ns);
      await users.create({
        userId: 'u-r5h1',
        tenantId: ns,
        email: 'r5h1@example.test',
        status: 'active',
      });
      await roles.createRole({
        tenantId: ns,
        slug: 'echo-runner-r5h1',
        title: 'Echo Runner',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId('@kb-labs/echo')],
      });
      await projectMemberships.setMembership({
        tenantId: ns,
        projectId: 'project-alpha',
        userId: 'u-r5h1',
        mode: 'explicit',
        updatedBy: 'system',
      });
      await roleBindings.addBinding({
        tenantId: ns,
        scopeType: 'project',
        projectId: 'project-alpha',
        userId: 'u-r5h1',
        roleId: 'echo-runner-r5h1',
        originType: 'manual',
        grantedBy: 'system',
      });
      const pdp = createPolicyPDP({
        users,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
      });

      const execApp = Fastify({ logger: false });
      execApp.addHook('onRequest', async (req) => {
        req.authContext = {
          type: 'user',
          userId: 'u-r5h1',
          namespaceId: ns,
          source: 'browser-session',
          assurance: 'browser-operator',
          tier: 'enterprise',
          permissions: [],
        };
      });
      registerExecuteRoutes(execApp, logger, {
        authEnabled: true,
        pdp,
        getManifests: () => [{ pluginId: '@kb-labs/echo', manifest: makeEchoManifest() }],
      });
      await execApp.ready();

      const sock = makeFakeSocket();
      try {
        const promise = wsHandler(sock as unknown as WebSocket, {
          headers: { authorization: `Bearer ${unregToken}` },
        });
        sock.emit(
          'message',
          Buffer.from(
            JSON.stringify({
              type: 'hello',
              protocolVersion: '1.0',
              agentVersion: '1.0.0',
              capabilities: ['execution'],
              projectId: 'project-alpha',
              projectIds: ['project-alpha'],
            }),
          ),
        );
        await promise;

        expect(
          globalDispatcher.firstHostForProject(ns, 'project-alpha', 'execution', {
            requireExplicitProjectMatch: true,
          }),
        ).toEqual({ ok: false, reason: 'no_project_host' });

        const execRes = await execApp.inject({
          method: 'POST',
          url: '/api/v1/execute',
          payload: {
            pluginId: '@kb-labs/echo',
            handlerRef: 'dist/cli/run.js',
            projectId: 'project-alpha',
            input: {},
          },
        });
        expect(execRes.statusCode).toBe(503);
        expect(execRes.json().error.code).toBe('KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE');
      } finally {
        sock.emit('close');
        globalDispatcher.removeConnection(unregHostId, ns);
        await execApp.close();
      }
    });

    it('R5-H2: rejects concurrent role revision/permission changes on bound PUT, unbound PUT/DELETE, and metadata-only PUT', async () => {
      const docs = createInMemoryDocumentDatabase();
      const kv = createInMemoryKVStore();
      const users = new UsersStore(docs);
      const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
      const apiTokens = new ApiTokensStore(docs);
      const roles = new RolesStore(docs);
      const policyRevisions = new PolicyRevisionsStore(docs);
      await policyRevisions.initializeForNewTenant(TENANT_ID);
      const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
      const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
      const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
      const authProviderInstances = new AuthProviderInstancesStore(docs);
      const userIdentities = new UserIdentitiesStore(docs);
      const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
      const securityAudit = new SecurityAuditStore(docs);
      const jwtConfig = { secret: JWT_SECRET };

      await roles.ensureBuiltInRoles(TENANT_ID);
      await projectMemberships.setProjectVisibility(TENANT_ID, 'project-alpha', 'private');

      await users.create({
        userId: 'u-r5h2-owner',
        tenantId: TENANT_ID,
        email: 'owner-r5h2@corp.test',
        status: 'active',
        isOwner: true,
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: 'u-r5h2-owner',
        roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
        originType: 'system',
        grantedBy: 'system',
      });

      const orgManagerRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'delegated-r5h2-mgr',
        title: 'Delegated R5H2 Mgr',
        scope: 'organization',
        permissions: [PERMISSIONS.IAM_ROLES_MANAGE],
      });
      const alphaAuthRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'alpha-r5h2-auth',
        title: 'Alpha R5H2 Auth',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PROJECTS_WRITE],
      });
      await users.create({
        userId: 'u-r5h2-mgr',
        tenantId: TENANT_ID,
        email: 'mgr-r5h2@corp.test',
        status: 'active',
      });
      await users.create({
        userId: 'u-r5h2-member',
        tenantId: TENANT_ID,
        email: 'member-r5h2@corp.test',
        status: 'active',
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'organization',
        userId: 'u-r5h2-mgr',
        roleId: orgManagerRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });
      await projectMemberships.setMembership({
        tenantId: TENANT_ID,
        projectId: 'project-alpha',
        userId: 'u-r5h2-mgr',
        mode: 'explicit',
        updatedBy: 'system',
      });
      await projectMemberships.setMembership({
        tenantId: TENANT_ID,
        projectId: 'project-alpha',
        userId: 'u-r5h2-member',
        mode: 'explicit',
        updatedBy: 'system',
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'project',
        projectId: 'project-alpha',
        userId: 'u-r5h2-mgr',
        roleId: alphaAuthRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });

      const boundRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'r5h2-bound-role',
        title: 'Bound Role',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ],
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'project',
        projectId: 'project-alpha',
        userId: 'u-r5h2-member',
        roleId: boundRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });

      const unboundRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'r5h2-unbound-role',
        title: 'Unbound Role',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ],
      });

      const metadataRaceRole = await roles.createRole({
        tenantId: TENANT_ID,
        slug: 'r5h2-meta-role',
        title: 'Original Title',
        scope: 'project',
        permissions: [PERMISSIONS.PROJECTS_READ],
      });
      await roleBindings.addBinding({
        tenantId: TENANT_ID,
        scopeType: 'project',
        projectId: 'project-alpha',
        userId: 'u-r5h2-member',
        roleId: metadataRaceRole.roleId,
        originType: 'manual',
        grantedBy: 'system',
      });

      const pdp = createPolicyPDP({
        users,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        idpGroupMappings,
        authProviderInstances,
        userIdentities,
        pluginCatalog: rbacPluginCatalog,
        apiTokens,
        sessions,
      });

      const app = Fastify({ logger: false });
      await app.register(fastifyCookie);
      app.addHook(
        'onRequest',
        createUserAuthMiddleware({
          jwtConfig,
          users,
          sessions,
          apiTokens,
          pdp,
          tenantResolver: createTenantResolver({ pattern: '{tenant}.kblabs.ru' }),
          bootstrapTenantId: TENANT_ID,
          cookieSecure: false,
        }),
      );
      registerRbacAdminRoutes(app, {
        docs,
        kv,
        users,
        sessions,
        apiTokens,
        roles,
        roleBindings,
        projectMemberships,
        policyRevisions,
        idpGroupMappings,
        rbacPluginCatalog,
        securityAudit,
        pdp,
        getProviders: () => new ProviderRegistry(),
      });
      await app.ready();

      const makeHeadersFor = async (userId: string) => {
        const sess = await sessions.createSession({
          userId,
          tenantId: TENANT_ID,
          surface: 'browser',
          deviceCtx: {},
        });
        const access = await signUserAccessToken(
          {
            userId,
            tenantId: TENANT_ID,
            familyId: sess.familyId,
            ttlSec: 900,
            surface: 'browser',
          },
          jwtConfig,
        );
        const csrf = `csrf-${userId}`;
        return {
          host: HOST,
          origin: `http://${HOST}`,
          cookie: `${COOKIE_ACCESS}=${access.token}; ${COOKIE_CSRF}=${csrf}`,
          'x-csrf-token': csrf,
        };
      };

      const mgrHeaders = await makeHeadersFor('u-r5h2-mgr');
      const ownerHeaders = await makeHeadersFor('u-r5h2-owner');
      const origTransaction = docs.transaction.bind(docs);

      // Simulate a concurrent writer committing right before the handler's transaction begins
      // (matching SQLite BEGIN IMMEDIATE serialization semantics).
      const injectConcurrentUpdateOnce = (
        targetRoleId: string,
        nextPerms: string[],
      ) => {
        let injected = false;
        return vi.spyOn(docs, 'transaction').mockImplementation(async (fn) => {
          if (!injected) {
            injected = true;
            await roles.updateRole(TENANT_ID, targetRoleId, { permissions: nextPerms });
          }
          return origTransaction(fn);
        });
      };

      try {
        // 1. Concurrent permission change without binding change on a bound role -> rejected (409)
        const spy1 = injectConcurrentUpdateOnce(boundRole.roleId, [
          PERMISSIONS.PROJECTS_READ,
          PERMISSIONS.ANALYTICS_READ,
        ]);
        try {
          const res = await app.inject({
            method: 'PUT',
            url: `/auth/roles/${boundRole.roleId}`,
            headers: mgrHeaders,
            payload: { permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PROJECTS_WRITE] },
          });
          expect(res.statusCode).toBe(409);
          expect(res.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');
          expect((await roles.getRole(TENANT_ID, boundRole.roleId))?.permissions).toEqual(
            expect.arrayContaining([PERMISSIONS.PROJECTS_READ, PERMISSIONS.ANALYTICS_READ]),
          );
          expect((await roles.getRole(TENANT_ID, boundRole.roleId))?.permissions).not.toContain(
            PERMISSIONS.PROJECTS_WRITE,
          );
        } finally {
          spy1.mockRestore();
        }

        // 2a. Concurrent permission change on an unbound custom role during PUT -> rejected (409)
        const spy2a = injectConcurrentUpdateOnce(unboundRole.roleId, [
          PERMISSIONS.PROJECTS_READ,
          PERMISSIONS.WORKFLOWS_WRITE,
        ]);
        try {
          const res = await app.inject({
            method: 'PUT',
            url: `/auth/roles/${unboundRole.roleId}`,
            headers: ownerHeaders,
            payload: { permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ] },
          });
          expect(res.statusCode).toBe(409);
          expect(res.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');
          expect((await roles.getRole(TENANT_ID, unboundRole.roleId))?.permissions).toEqual(
            expect.arrayContaining([PERMISSIONS.PROJECTS_READ, PERMISSIONS.WORKFLOWS_WRITE]),
          );
        } finally {
          spy2a.mockRestore();
        }

        // 2b. Concurrent permission change on an unbound custom role during DELETE -> rejected (409)
        const spy2b = injectConcurrentUpdateOnce(unboundRole.roleId, [
          PERMISSIONS.PROJECTS_READ,
          PERMISSIONS.ANALYTICS_READ,
        ]);
        try {
          const res = await app.inject({
            method: 'DELETE',
            url: `/auth/roles/${unboundRole.roleId}`,
            headers: ownerHeaders,
          });
          expect(res.statusCode).toBe(409);
          expect(res.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');
          const survived = await roles.getRole(TENANT_ID, unboundRole.roleId);
          expect(survived).not.toBeNull();
          expect(survived?.permissions).toEqual(
            expect.arrayContaining([PERMISSIONS.PROJECTS_READ, PERMISSIONS.ANALYTICS_READ]),
          );
        } finally {
          spy2b.mockRestore();
        }

        // 3. Concurrent metadata-only (title) edit racing with a permission change -> rejected (409)
        const spy3 = injectConcurrentUpdateOnce(metadataRaceRole.roleId, [
          PERMISSIONS.PROJECTS_READ,
          PERMISSIONS.PLUGINS_WRITE,
        ]);
        try {
          const res = await app.inject({
            method: 'PUT',
            url: `/auth/roles/${metadataRaceRole.roleId}`,
            headers: ownerHeaders,
            payload: { title: 'Updated Title Only' },
          });
          expect(res.statusCode).toBe(409);
          expect(res.json().error.code).toBe('KB_AUTH_PRIVILEGE_ESCALATION');
          const after = await roles.getRole(TENANT_ID, metadataRaceRole.roleId);
          expect(after?.title).toBe('Original Title');
          expect(after?.permissions).toEqual(
            expect.arrayContaining([PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_WRITE]),
          );
        } finally {
          spy3.mockRestore();
        }
      } finally {
        await app.close();
      }
    });
  });
});
