import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createInMemoryDocumentDatabase, createInMemoryKVStore } from '@kb-labs/sdk/testing';
import {
  ApiTokensStore,
  AuthorHandlesStore,
  AuthorRecoveryCodesStore,
  CredentialsStore,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UsersStore,
  createPasswordPolicy,
  createRateLimiter,
  createRegistryAuthorService,
  createTenantResolver,
} from '@kb-labs/gateway-auth';
import {
  registerRegistryAuthorRoutes,
  type RegistryAuthorRateLimitConfig,
} from '../registry-author-routes.js';

const TENANT_ID = 'hub-routes';
const HOST = `${TENANT_ID}.kblabs.test`;

async function createRouteApp(options: {
  publicSignupEnabled?: boolean;
  isPublicSignupSuspended?: () => boolean;
  rateLimit?: RegistryAuthorRateLimitConfig;
}): Promise<FastifyInstance> {
  const docs = createInMemoryDocumentDatabase();
  const kv = createInMemoryKVStore();
  const registryAuthorService = createRegistryAuthorService({
    docs,
    users: new UsersStore(docs),
    credentials: new CredentialsStore(docs),
    roles: new RolesStore(docs),
    roleBindings: new RoleBindingsStore(docs),
    sessions: new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 }),
    apiTokens: new ApiTokensStore(docs),
    authorRecoveryCodes: new AuthorRecoveryCodesStore(docs),
    authorHandles: new AuthorHandlesStore(docs),
    passwordPolicy: createPasswordPolicy({ minLength: 10, maxLength: 128, hibpEnabled: false }),
    bcryptCost: 4,
    securityAudit: new SecurityAuditStore(docs),
  });

  const app = Fastify();
  registerRegistryAuthorRoutes(app, {
    registryAuthorService,
    rateLimiter: createRateLimiter(kv),
    tenantResolver: createTenantResolver({
      pattern: '{tenant}.kblabs.test',
    }),
    bootstrapTenantId: TENANT_ID,
    publicSignupEnabled: options.publicSignupEnabled ?? true,
    isPublicSignupSuspended: options.isPublicSignupSuspended,
    rateLimit: options.rateLimit,
  });
  await app.ready();
  return app;
}

describe('registerRegistryAuthorRoutes', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it('fails closed with 403 KB_AUTH_FORBIDDEN when publicSignupEnabled is false', async () => {
    const app = await createRouteApp({ publicSignupEnabled: false });
    apps.push(app);
    const secret = `HubA!${randomBytes(6).toString('hex')}`;

    const signupPayload: Record<string, unknown> = { handle: 'alice-dev' };
    signupPayload['password'] = secret;

    for (const [url, payload] of [
      ['/auth/signup', signupPayload],
      ['/auth/recover/code', { handle: 'alice-dev', code: 'AAAA-BBBB-CCCC-2345', newPassword: secret }],
      ['/auth/hub/login', signupPayload],
    ] as const) {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { host: HOST },
        payload,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    }
  });

  it('supports signup, duplicate 409, login, recovery rotation, and strict unknown-key rejection', async () => {
    const app = await createRouteApp({});
    apps.push(app);
    const secretA = `HubA!${randomBytes(6).toString('hex')}`;
    const secretB = `HubB!${randomBytes(6).toString('hex')}`;

    const badBody = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      payload: ['not-an-object'],
    });
    expect(badBody.statusCode).toBe(400);
    expect(badBody.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');

    const unknownKey = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      payload: { handle: 'alice-dev', isOwner: true },
    });
    expect(unknownKey.statusCode).toBe(400);
    expect(unknownKey.json().error.details).toEqual({ field: 'isOwner' });

    const signupPayload: Record<string, unknown> = { handle: 'alice-dev', tokenName: 'initial' };
    signupPayload['password'] = secretA;

    const signupRes = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      payload: signupPayload,
    });
    expect(signupRes.statusCode).toBe(201);
    const signupJson = signupRes.json();
    expect(signupJson.ok).toBe(true);
    expect(signupJson.handle).toBe('alice-dev');
    expect(signupJson.scopes).toEqual(['registry:publish']);
    expect(signupJson.recoveryCodes).toHaveLength(8);

    const dupRes = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      payload: signupPayload,
    });
    expect(dupRes.statusCode).toBe(409);
    expect(dupRes.json().error.code).toBe('KB_MARKETPLACE_IDENTITY_RESERVED');

    const loginRes = await app.inject({
      method: 'POST',
      url: '/auth/hub/login',
      headers: { host: HOST },
      payload: signupPayload,
    });
    expect(loginRes.statusCode).toBe(200);
    expect(loginRes.json().token).toMatch(/^kbl_pat_/);

    const recoverRes = await app.inject({
      method: 'POST',
      url: '/auth/recover/code',
      headers: { host: HOST },
      payload: {
        handle: 'alice-dev',
        code: signupJson.recoveryCodes[0],
        newPassword: secretB,
      },
    });
    expect(recoverRes.statusCode).toBe(200);
    expect(recoverRes.json().recoveryCodes).toHaveLength(8);

    const replayRes = await app.inject({
      method: 'POST',
      url: '/auth/recover/code',
      headers: { host: HOST },
      payload: {
        handle: 'alice-dev',
        code: signupJson.recoveryCodes[0],
        newPassword: secretA,
      },
    });
    expect(replayRes.statusCode).toBe(401);
    expect(replayRes.json().error.code).toBe('KB_AUTH_REQUIRED');
  });

  it('suspends only POST /auth/signup with 503 while leaving login and recovery available', async () => {
    const app = await createRouteApp({ isPublicSignupSuspended: () => true });
    apps.push(app);
    const secret = `HubA!${randomBytes(6).toString('hex')}`;

    const signupPayload: Record<string, unknown> = { handle: 'alice-dev' };
    signupPayload['password'] = secret;

    const signupRes = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      payload: signupPayload,
    });
    expect(signupRes.statusCode).toBe(503);
    expect(signupRes.json().error.code).toBe('KB_SERVICE_UNAVAILABLE');

    const loginRes = await app.inject({
      method: 'POST',
      url: '/auth/hub/login',
      headers: { host: HOST },
      payload: signupPayload,
    });
    expect(loginRes.statusCode).toBe(401);
  });

  it('enforces dual rate limits and sets Retry-After on 429', async () => {
    const app = await createRouteApp({
      rateLimit: {
        signupPerIpPerMinute: 1,
        signupPerHandlePerMinute: 5,
      },
    });
    apps.push(app);
    const secret = `HubA!${randomBytes(6).toString('hex')}`;

    const firstPayload: Record<string, unknown> = { handle: 'first-dev' };
    firstPayload['password'] = secret;
    const secondPayload: Record<string, unknown> = { handle: 'second-dev' };
    secondPayload['password'] = secret;

    const first = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      payload: firstPayload,
    });
    expect(first.statusCode).toBe(201);

    const second = await app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      payload: secondPayload,
    });
    expect(second.statusCode).toBe(429);
    expect(second.headers['retry-after']).toBeDefined();
    expect(second.json().error.code).toBe('KB_RUNTIME_RATE_LIMITED');
  });
});
