/**
 * Integration tests for S-393.2 (scoped personal API tokens, human-only
 * boundaries, immediate revocation, secret redaction) and S-393.3
 * (webhook provisioning, HMAC verification, idempotency deduplication).
 *
 * Uses real createServer() in secured mode, real InMemoryCache, real
 * NoOpLogger, real ResourceBroker(InMemoryRateLimitBackend), real
 * createInMemoryDocumentDatabase, and real globalDispatcher host registration
 * — zero vi.mock() stubs and zero hand-rolled logger/cache mocks.
 */

import { createHmac } from 'node:crypto';
import bcryptjs from 'bcryptjs';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import {
  PLATFORM_AUDIT_COLLECTION,
  PlatformAuditStore,
  type IServiceTransport,
} from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { InMemoryRateLimitBackend, ResourceBroker } from '@kb-labs/core-resource-broker';
import { platform } from '@kb-labs/core-runtime';
import { GatewayConfigSchema } from '@kb-labs/gateway-contracts';
import type { ManifestV3 } from '@kb-labs/plugin-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import {
  ApiTokensStore,
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  InvitesStore,
  MembershipsStore,
  PasswordResetStore,
  PlatformAppsStore,
  ProviderRegistry,
  SessionsStore,
  UsersStore,
  createEmailPasswordProvider,
  createPasswordPolicy,
  createPolicyPDP,
  RolesStore,
  RoleBindingsStore,
  ProjectMembershipsStore,
  PolicyRevisionsStore,
  createTenantResolver,
  createUserAuthService,
  type JwtConfig,
} from '@kb-labs/gateway-auth';
import { globalDispatcher } from '../hosts/dispatcher.js';
import { COOKIE_ACCESS, COOKIE_CSRF, COOKIE_REFRESH } from '../auth/user-cookies.js';
import { createServer, type UserAuthServerDeps } from '../server.js';
import type { WebhookManifestEntry } from '../webhook/router.js';

const TENANT_ID = 's393-tenant';
const HOST = `${TENANT_ID}.kblabs.test`;
const JWT_CONFIG: JwtConfig = { secret: 's393-test-jwt-secret-at-least-32-chars!' };
const PLUGIN_ID = 's393-ci-plugin';
const WEBHOOK_EVENT = 'workflow_trigger';
const HOST_ID = 's393-execution-host';

const WEBHOOK_MANIFEST: ManifestV3 = {
  schema: 'kb.plugin/3',
  id: PLUGIN_ID,
  version: '1.0.0',
  webhooks: {
    handlers: [
      {
        event: WEBHOOK_EVENT,
        handler: './dist/webhooks/trigger.js#default',
        auth: {
          type: 'hmac',
          header: 'x-kb-signature-256',
          prefix: 'sha256=',
        },
        idempotencyKey: 'delivery.id',
      },
    ],
  },
};

const WEBHOOK_ENTRIES: WebhookManifestEntry[] = [
  {
    pluginId: PLUGIN_ID,
    manifest: WEBHOOK_MANIFEST,
    pluginRoot: '/plugins/s393-ci-plugin',
  },
];

const NOOP_TRANSPORT: IServiceTransport = {
  connectionInfo: () => undefined,
  resolveProjectService: async () => undefined,
  call: async () => ({ ok: true, statusCode: 200, payload: null }),
  stream: async () => {
    throw new Error('stream transport is not used in S-393 integration tests');
  },
};

interface Harness {
  app: FastifyInstance;
  cache: InMemoryCache;
  docs: ReturnType<typeof createInMemoryDocumentDatabase>;
  apiTokens: ApiTokensStore;
  authAudit: PlatformAuditStore;
  users: UsersStore;
  memberships: MembershipsStore;
  sessions: SessionsStore;
  dispatches: Array<{ adapter: string; method: string; args: unknown[] }>;
  close: () => Promise<void>;
}

async function createSecuredHarness(): Promise<Harness> {
  platform.reset();
  const docs = createInMemoryDocumentDatabase();
  platform.setAdapter('documentDatabase', docs);
  platform.initResourceBroker(new ResourceBroker(new InMemoryRateLimitBackend()));

  const cache = new InMemoryCache();
  const logger = new NoOpLogger();

  const users = new UsersStore(docs);
  const credentials = new CredentialsStore(docs);
  const memberships = new MembershipsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3600_000, graceWindowMs: 5_000 });
  const apiTokens = new ApiTokensStore(docs);
  const platformApps = new PlatformAppsStore(docs);
  const invites = new InvitesStore(docs);
  const passwordResets = new PasswordResetStore(docs);
  const authAudit = new PlatformAuditStore(docs);
  const providers = new ProviderRegistry();
  const passwordPolicy = createPasswordPolicy({
    minLength: 8,
    maxLength: 256,
    hibpEnabled: false,
  });

  providers.register(
    createEmailPasswordProvider({
      users,
      credentials,
      tenantId: TENANT_ID,
      bcryptCost: 4,
    }),
  );

  const roles = new RolesStore(docs);
  const roleBindings = new RoleBindingsStore(docs);
  const projectMemberships = new ProjectMembershipsStore(docs);
  const policyRevisions = new PolicyRevisionsStore(docs);
  await policyRevisions.initializeForNewTenant(TENANT_ID);
  const pdp = createPolicyPDP({
    users,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    legacyMemberships: memberships,
    apiTokens,
  });
  const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.test' });
  const userAuthService = createUserAuthService({
    providers,
    users,
    credentials,
    memberships,
    sessions,
    invites,
    passwordResets,
    passwordPolicy,
    jwtConfig: JWT_CONFIG,
    accessTtlSec: 600,
    refreshTtlSec: 3600,
    bcryptCost: 4,
  });

  const userAuth: UserAuthServerDeps = {
    userAuthService,
    users,
    memberships,
    sessions,
    apiTokens,
    platformApps,
    invites,
    authAudit,
    providers,
    pdp,
    tenantResolver,
    bootstrapTenantId: TENANT_ID,
    cookieSecure: false,
    accessTtlSec: 600,
    refreshTtlSec: 3600,
    inviteTtlMs: 3600_000,
  };

  const dispatches: Array<{ adapter: string; method: string; args: unknown[] }> = [];
  globalDispatcher.registerConnection(
    HOST_ID,
    TENANT_ID,
    {
      send(raw: string) {
        const message = JSON.parse(raw) as {
          type: string;
          requestId: string;
          adapter: string;
          method: string;
          args: unknown[];
        };
        if (message.type !== 'call') {
          return;
        }
        dispatches.push({ adapter: message.adapter, method: message.method, args: message.args });
        queueMicrotask(() => {
          globalDispatcher.handleInbound({
            type: 'chunk',
            requestId: message.requestId,
            data: {
              runId: `wf-run-${dispatches.length}`,
              status: 'completed',
              artifacts: [`artifact-${dispatches.length}.json`],
            },
          });
          globalDispatcher.handleInbound({
            type: 'result',
            requestId: message.requestId,
          });
        });
      },
    },
    ['execution'],
  );

  const config = GatewayConfigSchema.parse({
    port: 0,
    access: { mode: 'secured' },
    upstreams: {},
    staticTokens: {},
  });

  const app = await createServer(
    config,
    cache,
    logger,
    JWT_CONFIG,
    undefined,
    NOOP_TRANSPORT,
    userAuth,
    WEBHOOK_ENTRIES,
  );
  await app.ready();

  // Seed one member and one admin with real email/password credentials via provider store.
  const member = await users.create({
    userId: 'member-s393',
    email: 'member@s393.test',
    tenantId: TENANT_ID,
    status: 'active',
  });
  await memberships.addMembership({
    userId: member.userId,
    tenantId: TENANT_ID,
    groupId: 'tenant-member',
  });
  await credentials.setCredential({
    userId: member.userId,
    providerId: 'email-password',
    hash: await bcryptjs.hash('MemberPass123!', 4),
  });

  const admin = await users.create({
    userId: 'admin-s393',
    email: 'admin@s393.test',
    tenantId: TENANT_ID,
    status: 'active',
  });
  await memberships.addMembership({
    userId: admin.userId,
    tenantId: TENANT_ID,
    groupId: 'tenant-admin',
  });
  await credentials.setCredential({
    userId: admin.userId,
    providerId: 'email-password',
    hash: await bcryptjs.hash('AdminPass123!', 4),
  });

  await roles.ensureBuiltInRoles(TENANT_ID);
  const memberRole = await roles.createRole({
    tenantId: TENANT_ID,
    slug: 's393-ci-reader',
    title: 'S393 CI Reader',
    scope: 'organization',
    permissions: [
      PERMISSIONS.ACCOUNT_READ,
      PERMISSIONS.ACCOUNT_WRITE,
      PERMISSIONS.PROJECTS_READ,
      PERMISSIONS.WORKFLOWS_READ,
      PERMISSIONS.PLUGINS_READ,
    ],
  });
  await roleBindings.addBinding({
    tenantId: TENANT_ID,
    userId: member.userId,
    roleId: memberRole.roleId,
    scopeType: 'organization',
    originType: 'manual',
    grantedBy: 'test-bootstrap',
  });
  await roleBindings.addBinding({
    tenantId: TENANT_ID,
    userId: admin.userId,
    roleId: BUILTIN_ROLE_IDS.ORG_ADMIN,
    scopeType: 'organization',
    originType: 'manual',
    grantedBy: 'test-bootstrap',
  });

  return {
    app,
    cache,
    docs,
    apiTokens,
    authAudit,
    users,
    memberships,
    sessions,
    dispatches,
    close: async () => {
      globalDispatcher.removeConnection(HOST_ID, TENANT_ID);
      await app.close();
      platform.reset();
    },
  };
}

async function signIn(app: FastifyInstance, email: string, password: string): Promise<{ cookieHeader: string; csrfToken: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { host: HOST },
    payload: { email, password },
  });
  expect(res.statusCode, `login failed for ${email}: ${res.body}`).toBe(200);
  const cookies = new Map<string, string>();
  for (const cookie of res.cookies) {
    cookies.set(cookie.name, cookie.value);
  }
  const access = cookies.get(COOKIE_ACCESS);
  const refresh = cookies.get(COOKIE_REFRESH);
  const csrf = cookies.get(COOKIE_CSRF);
  expect(access).toBeTruthy();
  expect(refresh).toBeTruthy();
  expect(csrf).toBeTruthy();
  return {
    cookieHeader: `${COOKIE_ACCESS}=${access}; ${COOKIE_REFRESH}=${refresh}; ${COOKIE_CSRF}=${csrf}`,
    csrfToken: csrf!,
  };
}

function signHmac(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function unwrapData<T>(payload: { ok: boolean; data: T }): T {
  expect(payload.ok).toBe(true);
  return payload.data;
}

let activeHarness: Harness | undefined;

afterEach(async () => {
  if (activeHarness) {
    const current = activeHarness;
    activeHarness = undefined;
    await current.close();
  } else {
    globalDispatcher.removeConnection(HOST_ID, TENANT_ID);
    platform.reset();
  }
});

describe('S-393.2 — secured personal API tokens enforce scope, human-only routes, revocation, and redaction', () => {
  // case: S-393.2
  it('allows scoped reads, fails closed with 403 on over-scoped/human-only routes, revokes immediately to 401, and never leaks token', async () => {
    const harness = await createSecuredHarness();
    activeHarness = harness;

    const { cookieHeader, csrfToken } = await signIn(harness.app, 'member@s393.test', 'MemberPass123!');

    const created = await harness.app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: { host: HOST, cookie: cookieHeader, 'x-csrf-token': csrfToken },
      payload: { name: 's393-ci-member', expiresInDays: 30 },
    });
    expect(created.statusCode).toBe(201);
    const { token, tokenRecord } = unwrapData<{
      token: string;
      tokenRecord: { tokenId: string; name: string; userId: string };
    }>(created.json());
    expect(token).toMatch(/^kbl_pat_/);
    expect(tokenRecord.name).toBe('s393-ci-member');

    const bearerHeaders = { host: HOST, authorization: `Bearer ${token}` };

    // Allowed calls succeed cleanly.
    const meRes = await harness.app.inject({ method: 'GET', url: '/auth/me', headers: bearerHeaders });
    expect(meRes.statusCode).toBe(200);
    expect(unwrapData(meRes.json())).toMatchObject({ email: 'member@s393.test', tenantId: TENANT_ID });
    expect(meRes.body).not.toContain(token);

    const permsRes = await harness.app.inject({ method: 'GET', url: '/auth/permissions', headers: bearerHeaders });
    expect(permsRes.statusCode).toBe(200);
    expect(permsRes.body).not.toContain(token);

    const webhooksRes = await harness.app.inject({ method: 'GET', url: '/api/v1/webhooks', headers: bearerHeaders });
    expect(webhooksRes.statusCode).toBe(200);
    expect(webhooksRes.body).not.toContain(token);

    // Human token list never reveals the raw secret.
    const listRes = await harness.app.inject({
      method: 'GET',
      url: '/auth/tokens',
      headers: { host: HOST, cookie: cookieHeader },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toContain(token);

    // Over-scoped (admin-only / machine-only) operations fail closed with 403.
    const overScopedRequests: Array<{ method: 'GET' | 'POST'; url: string; payload?: Record<string, unknown> }> = [
      { method: 'GET', url: '/auth/users' },
      { method: 'GET', url: '/auth/invites' },
      { method: 'POST', url: '/auth/register', payload: { name: 'unprivileged-machine' } },
    ];
    for (const req of overScopedRequests) {
      const res = await harness.app.inject({
        method: req.method,
        url: req.url,
        headers: bearerHeaders,
        ...(req.payload ? { payload: req.payload } : {}),
      });
      expect(res.statusCode, `over-scoped ${req.method} ${req.url}`).toBe(403);
      expect(res.json(), `over-scoped ${req.method} ${req.url}`).toMatchObject({
        ok: false,
        error: { code: 'KB_AUTH_FORBIDDEN' },
      });
      expect(res.body).not.toContain(token);
    }

    // Human-only credential/session/password routes fail closed with 403 even for valid API tokens.
    const humanOnlyRequests: Array<{ method: 'GET' | 'POST'; url: string; payload?: Record<string, unknown> }> = [
      { method: 'GET', url: '/auth/tokens' },
      { method: 'POST', url: '/auth/tokens', payload: { name: 'nested-token' } },
      { method: 'POST', url: `/auth/tokens/${tokenRecord.tokenId}/revoke` },
      { method: 'GET', url: '/auth/sessions' },
      { method: 'POST', url: '/auth/sessions/revoke-all' },
      { method: 'POST', url: '/auth/sessions/fam-s393/revoke' },
      { method: 'POST', url: '/auth/password/change', payload: { currentPassword: 'MemberPass123!', newPassword: 'NewMemberPass123!' } },
    ];
    for (const req of humanOnlyRequests) {
      const res = await harness.app.inject({
        method: req.method,
        url: req.url,
        headers: bearerHeaders,
        ...(req.payload ? { payload: req.payload } : {}),
      });
      expect(res.statusCode, `human-only ${req.method} ${req.url}`).toBe(403);
      expect(res.json(), `human-only ${req.method} ${req.url}`).toMatchObject({
        ok: false,
        error: { code: 'KB_AUTH_FORBIDDEN' },
      });
      expect(res.body).not.toContain(token);
    }

    // Revoke the token as the human owner and verify immediate 401 on the very next calls.
    const revokeRes = await harness.app.inject({
      method: 'POST',
      url: `/auth/tokens/${tokenRecord.tokenId}/revoke`,
      headers: { host: HOST, cookie: cookieHeader, 'x-csrf-token': csrfToken },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.body).not.toContain(token);

    for (const url of ['/auth/me', '/auth/permissions', '/api/v1/webhooks']) {
      const afterRevoke = await harness.app.inject({ method: 'GET', url, headers: bearerHeaders });
      expect(afterRevoke.statusCode, `post-revoke ${url}`).toBe(401);
      expect(afterRevoke.body).not.toContain(token);
    }

    // Audit records must never persist the raw API token.
    const auditEntries = await harness.docs.find(PLATFORM_AUDIT_COLLECTION, {});
    expect(JSON.stringify(auditEntries)).not.toContain(token);
  });
});

describe('S-393.3 — signed webhook provisioning, dispatch, idempotency dedup, and rejection', () => {
  // case: S-393.3
  it('provisions a webhook secret, dispatches once on valid HMAC, deduplicates replay, and rejects invalid/missing signatures', async () => {
    const harness = await createSecuredHarness();
    activeHarness = harness;

    const { cookieHeader, csrfToken } = await signIn(harness.app, 'admin@s393.test', 'AdminPass123!');

    // Unauthenticated provisioning fails closed with 401.
    const unauthProvision = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/provision',
      headers: { host: HOST },
      payload: { pluginId: PLUGIN_ID, event: WEBHOOK_EVENT },
    });
    expect(unauthProvision.statusCode).toBe(401);

    // Authenticated provisioning returns webhook URL + secret.
    const provisionRes = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/provision',
      headers: { host: HOST, cookie: cookieHeader, 'x-csrf-token': csrfToken },
      payload: { pluginId: PLUGIN_ID, event: WEBHOOK_EVENT },
    });
    expect(provisionRes.statusCode).toBe(200);
    const provisioned = unwrapData<{ url: string; secret: string; rotated: boolean }>(provisionRes.json());
    expect(provisioned.rotated).toBe(false);
    expect(provisioned.url).toContain(`/webhooks/${PLUGIN_ID}/${WEBHOOK_EVENT}`);
    expect(provisioned.secret).toHaveLength(64);

    // Invalid signature is rejected with 401 without dispatching or leaking secret.
    const badPayload = JSON.stringify({ delivery: { id: 'del-s393-poison' }, event: 'trigger' });
    const invalidSigRes = await harness.app.inject({
      method: 'POST',
      url: `/webhooks/${PLUGIN_ID}/${WEBHOOK_EVENT}`,
      headers: {
        host: HOST,
        'x-kb-namespace': TENANT_ID,
        'x-kb-signature-256': 'sha256=deadbeef',
        'content-type': 'application/json',
      },
      payload: badPayload,
    });
    expect(invalidSigRes.statusCode).toBe(401);
    expect(invalidSigRes.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED' } });
    expect(invalidSigRes.body).not.toContain(provisioned.secret);
    expect(harness.dispatches).toHaveLength(0);

    // Missing signature is rejected with 401 without dispatching or leaking secret.
    const missingSigRes = await harness.app.inject({
      method: 'POST',
      url: `/webhooks/${PLUGIN_ID}/${WEBHOOK_EVENT}`,
      headers: {
        host: HOST,
        'x-kb-namespace': TENANT_ID,
        'content-type': 'application/json',
      },
      payload: badPayload,
    });
    expect(missingSigRes.statusCode).toBe(401);
    expect(missingSigRes.body).not.toContain(provisioned.secret);
    expect(harness.dispatches).toHaveLength(0);

    // Valid signed delivery triggers exactly one execution dispatch and records retrievable history.
    const validPayload = JSON.stringify({ delivery: { id: 'del-s393-001' }, event: 'trigger' });
    const validSig = signHmac(validPayload, provisioned.secret);
    const firstDelivery = await harness.app.inject({
      method: 'POST',
      url: `/webhooks/${PLUGIN_ID}/${WEBHOOK_EVENT}`,
      headers: {
        host: HOST,
        'x-kb-namespace': TENANT_ID,
        'x-kb-signature-256': validSig,
        'content-type': 'application/json',
      },
      payload: validPayload,
    });
    expect(firstDelivery.statusCode).toBe(200);
    const firstBody = unwrapData<{
      status: string;
      webhookId: string;
      result: { runId: string; status: string; artifacts: string[] };
    }>(firstDelivery.json());
    expect(firstBody.status).toBe('ok');
    expect(firstBody.webhookId).toBeTruthy();
    expect(firstBody.result).toEqual({
      runId: 'wf-run-1',
      status: 'completed',
      artifacts: ['artifact-1.json'],
    });
    expect(firstDelivery.body).not.toContain(provisioned.secret);
    expect(harness.dispatches).toHaveLength(1);

    // History endpoint returns delivered status without leaking secret or payload.
    const historyRes = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/webhooks/history/${firstBody.webhookId}`,
      headers: { host: HOST, cookie: cookieHeader },
    });
    expect(historyRes.statusCode).toBe(200);
    expect(unwrapData<{ record: Record<string, unknown> }>(historyRes.json()).record).toMatchObject({
      webhookId: firstBody.webhookId,
      pluginId: PLUGIN_ID,
      event: WEBHOOK_EVENT,
      outcome: { type: 'delivered' },
    });
    expect(historyRes.body).not.toContain(provisioned.secret);

    // Replay with identical idempotency key is deduplicated cleanly without a duplicate dispatch.
    const replayDelivery = await harness.app.inject({
      method: 'POST',
      url: `/webhooks/${PLUGIN_ID}/${WEBHOOK_EVENT}`,
      headers: {
        host: HOST,
        'x-kb-namespace': TENANT_ID,
        'x-kb-signature-256': validSig,
        'content-type': 'application/json',
      },
      payload: validPayload,
    });
    expect(replayDelivery.statusCode).toBe(200);
    expect(unwrapData(replayDelivery.json())).toEqual({ status: 'duplicate' });
    expect(replayDelivery.body).not.toContain(provisioned.secret);
    expect(harness.dispatches).toHaveLength(1);

    // Unauthenticated rejected key ('del-s393-poison') must not have been poisoned in idempotency store.
    const recoveredDelivery = await harness.app.inject({
      method: 'POST',
      url: `/webhooks/${PLUGIN_ID}/${WEBHOOK_EVENT}`,
      headers: {
        host: HOST,
        'x-kb-namespace': TENANT_ID,
        'x-kb-signature-256': signHmac(badPayload, provisioned.secret),
        'content-type': 'application/json',
      },
      payload: badPayload,
    });
    expect(recoveredDelivery.statusCode).toBe(200);
    expect(unwrapData<{ status: string }>(recoveredDelivery.json()).status).toBe('ok');
    expect(harness.dispatches).toHaveLength(2);
  });
});
