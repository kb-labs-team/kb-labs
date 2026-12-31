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
  resolveRegistryAuthorRateLimitFromEnv,
  type RegistryAuthorRateLimitConfig,
} from '../registry-author-routes.js';

const TENANT_ID = 'hub-routes';
const HOST = `${TENANT_ID}.kblabs.test`;

async function createRouteApp(options: {
  publicSignupEnabled?: boolean;
  isPublicSignupSuspended?: () => boolean;
  rateLimit?: RegistryAuthorRateLimitConfig;
  trustProxy?: boolean | string | string[];
  rateLimiter?: ReturnType<typeof createRateLimiter>;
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

  const app = Fastify({ trustProxy: options.trustProxy ?? false });
  registerRegistryAuthorRoutes(app, {
    registryAuthorService,
    rateLimiter: options.rateLimiter ?? createRateLimiter(kv),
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

  it('enforces hourly per-IP, daily per-IP, and global hourly signup limits with max Retry-After', async () => {
    const secret = `HubA!${randomBytes(6).toString('hex')}`;
    const makePayload = (handle: string): Record<string, unknown> => {
      const payload: Record<string, unknown> = { handle };
      payload['password'] = secret;
      return payload;
    };

    // Hourly per-IP default (10/hr)
    const hourlyApp = await createRouteApp({
      rateLimit: {
        signupPerIpPerMinute: 100,
        signupPerHandlePerMinute: 100,
        signupPerIpPerDay: 100,
        signupGlobalPerHour: 200,
      },
    });
    apps.push(hourlyApp);
    for (let i = 0; i < 10; i++) {
      const res = await hourlyApp.inject({
        method: 'POST',
        url: '/auth/signup',
        headers: { host: HOST },
        payload: makePayload(`hour-dev-${i}`),
      });
      expect(res.statusCode).toBe(201);
    }
    const hourlyBlocked = await hourlyApp.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      payload: makePayload('hour-dev-blocked'),
    });
    expect(hourlyBlocked.statusCode).toBe(429);
    expect(hourlyBlocked.json().error.code).toBe('KB_RUNTIME_RATE_LIMITED');
    expect(Number(hourlyBlocked.headers['retry-after'])).toBeGreaterThan(60);

    // Daily per-IP default (20/day)
    const dailyApp = await createRouteApp({
      rateLimit: {
        signupPerIpPerMinute: 100,
        signupPerHandlePerMinute: 100,
        signupPerIpPerHour: 100,
        signupGlobalPerHour: 200,
      },
    });
    apps.push(dailyApp);
    for (let i = 0; i < 20; i++) {
      const res = await dailyApp.inject({
        method: 'POST',
        url: '/auth/signup',
        headers: { host: HOST },
        payload: makePayload(`day-dev-${i}`),
      });
      expect(res.statusCode).toBe(201);
    }
    const dailyBlocked = await dailyApp.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      payload: makePayload('day-dev-blocked'),
    });
    expect(dailyBlocked.statusCode).toBe(429);
    expect(Number(dailyBlocked.headers['retry-after'])).toBeGreaterThan(3600);

    // Global hourly default (100/hr) across distinct client IPs
    const globalApp = await createRouteApp({
      trustProxy: 'loopback',
      rateLimit: {
        signupPerIpPerMinute: 100,
        signupPerHandlePerMinute: 100,
        signupPerIpPerHour: 100,
        signupPerIpPerDay: 100,
      },
    });
    apps.push(globalApp);
    for (let i = 0; i < 100; i++) {
      const res = await globalApp.inject({
        method: 'POST',
        url: '/auth/signup',
        remoteAddress: '127.0.0.1',
        headers: {
          host: HOST,
          'x-forwarded-for': `203.0.113.${(i % 250) + 1}`,
        },
        payload: makePayload(`global-dev-${i}`),
      });
      expect(res.statusCode).toBe(201);
    }
    const globalBlocked = await globalApp.inject({
      method: 'POST',
      url: '/auth/signup',
      remoteAddress: '127.0.0.1',
      headers: {
        host: HOST,
        'x-forwarded-for': '198.51.100.77',
      },
      payload: makePayload('global-dev-blocked'),
    });
    expect(globalBlocked.statusCode).toBe(429);
    expect(globalBlocked.json().error.code).toBe('KB_RUNTIME_RATE_LIMITED');
    expect(Number(globalBlocked.headers['retry-after'])).toBeGreaterThan(60);

    // When multiple windows fail, Retry-After uses the maximum retryAfterSec among failed checks.
    const maxRetryLimiter = {
      peek: async () => ({ allowed: true, remaining: 10, retryAfterSec: 0 }),
      check: async (key: string) => {
        if (key === 'rl:signup:ip:127.0.0.1') {
          return { allowed: false, remaining: 0, retryAfterSec: 42 };
        }
        if (key === 'rl:signup:ip:day:127.0.0.1') {
          return { allowed: false, remaining: 0, retryAfterSec: 7200 };
        }
        if (key === 'rl:signup:global:hour') {
          return { allowed: false, remaining: 0, retryAfterSec: 1800 };
        }
        return { allowed: true, remaining: 10, retryAfterSec: 0 };
      },
    };
    const multiFailApp = await createRouteApp({
      rateLimiter: maxRetryLimiter,
    });
    apps.push(multiFailApp);
    const multiFailRes = await multiFailApp.inject({
      method: 'POST',
      url: '/auth/signup',
      remoteAddress: '127.0.0.1',
      headers: { host: HOST },
      payload: makePayload('multi-fail-dev'),
    });
    expect(multiFailRes.statusCode).toBe(429);
    expect(multiFailRes.headers['retry-after']).toBe('7200');
  });

  it('respects trustProxy when deriving client IP for signup rate limits', async () => {
    const secret = `HubA!${randomBytes(6).toString('hex')}`;
    const makePayload = (handle: string): Record<string, unknown> => {
      const payload: Record<string, unknown> = { handle };
      payload['password'] = secret;
      return payload;
    };

    // trustProxy: false ignores spoofed X-Forwarded-For headers.
    const untrustedApp = await createRouteApp({
      trustProxy: false,
      rateLimit: {
        signupPerIpPerMinute: 1,
        signupPerHandlePerMinute: 10,
        signupPerIpPerHour: 10,
        signupPerIpPerDay: 20,
        signupGlobalPerHour: 100,
      },
    });
    apps.push(untrustedApp);
    const u1 = await untrustedApp.inject({
      method: 'POST',
      url: '/auth/signup',
      remoteAddress: '127.0.0.1',
      headers: { host: HOST, 'x-forwarded-for': '203.0.113.10' },
      payload: makePayload('untrusted-a'),
    });
    expect(u1.statusCode).toBe(201);
    const u2 = await untrustedApp.inject({
      method: 'POST',
      url: '/auth/signup',
      remoteAddress: '127.0.0.1',
      headers: { host: HOST, 'x-forwarded-for': '203.0.113.11' },
      payload: makePayload('untrusted-b'),
    });
    expect(u2.statusCode).toBe(429);

    // trustProxy: 'loopback' trusts X-Forwarded-For from loopback proxy.
    const loopbackApp = await createRouteApp({
      trustProxy: 'loopback',
      rateLimit: {
        signupPerIpPerMinute: 1,
        signupPerHandlePerMinute: 10,
        signupPerIpPerHour: 10,
        signupPerIpPerDay: 20,
        signupGlobalPerHour: 100,
      },
    });
    apps.push(loopbackApp);
    const l1 = await loopbackApp.inject({
      method: 'POST',
      url: '/auth/signup',
      remoteAddress: '127.0.0.1',
      headers: { host: HOST, 'x-forwarded-for': '203.0.113.20' },
      payload: makePayload('loopback-a'),
    });
    expect(l1.statusCode).toBe(201);
    const l2 = await loopbackApp.inject({
      method: 'POST',
      url: '/auth/signup',
      remoteAddress: '127.0.0.1',
      headers: { host: HOST, 'x-forwarded-for': '203.0.113.21' },
      payload: makePayload('loopback-b'),
    });
    expect(l2.statusCode).toBe(201);
    const l3 = await loopbackApp.inject({
      method: 'POST',
      url: '/auth/signup',
      remoteAddress: '127.0.0.1',
      headers: { host: HOST, 'x-forwarded-for': '203.0.113.20' },
      payload: makePayload('loopback-c'),
    });
    expect(l3.statusCode).toBe(429);
  });

  it('parses only positive integers in resolveRegistryAuthorRateLimitFromEnv', () => {
    expect(resolveRegistryAuthorRateLimitFromEnv({
      GATEWAY_SIGNUP_RATE_LIMIT_IP_MIN: '7',
      GATEWAY_SIGNUP_RATE_LIMIT_IP_HOUR: '12',
      GATEWAY_SIGNUP_RATE_LIMIT_IP_DAY: '0',
      GATEWAY_SIGNUP_RATE_LIMIT_GLOBAL_HOUR: '250',
      GATEWAY_SIGNUP_RATE_LIMIT_HANDLE_MIN: '-3',
    })).toEqual({
      signupPerIpPerMinute: 7,
      signupPerIpPerHour: 12,
      signupGlobalPerHour: 250,
    });
    expect(resolveRegistryAuthorRateLimitFromEnv({
      GATEWAY_SIGNUP_RATE_LIMIT_IP_MIN: '10abc',
      GATEWAY_SIGNUP_RATE_LIMIT_IP_HOUR: '3.5',
      GATEWAY_SIGNUP_RATE_LIMIT_IP_DAY: '',
    })).toEqual({});
  });
});
