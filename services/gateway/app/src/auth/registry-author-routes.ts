/**
 * @module @kb-labs/gateway-app/auth/registry-author-routes
 *
 * Public Hub publisher account routes (`S-026.8`, `S-026.9`, P0.5):
 *   - `POST /auth/signup`        — register unique `registry-author` handle + scoped PAT + 8 recovery codes
 *   - `POST /auth/recover/code`  — atomic single-use recovery code rotation (revokes all sessions/PATs/codes)
 *   - `POST /auth/hub/login`     — exchange handle + password for a scoped `registry:publish` PAT
 *
 * Fail-closed gating:
 *   - When `publicSignupEnabled` is false (default), all three routes are NOT public
 *     in auth middleware and return `403 KB_AUTH_FORBIDDEN`.
 *   - Operational kill-switch (`isPublicSignupSuspended`) pauses ONLY `POST /auth/signup`
 *     with `503`, keeping recovery and login available for existing authors.
 *   - Generic `/auth/tokens` is NEVER exposed as a public route.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import {
  RegistryAuthorError,
  canonicalizeAuthorHandle,
  type RateLimiter,
  type RegistryAuthorService,
  type TenantResolver,
} from '@kb-labs/gateway-auth';
import { gatewayRequestUrl } from './tokens.js';

export interface RegistryAuthorRateLimitConfig {
  readonly signupPerIpPerMinute?: number;
  readonly signupPerHandlePerMinute?: number;
  readonly signupPerIpPerHour?: number;
  readonly signupPerIpPerDay?: number;
  readonly signupGlobalPerHour?: number;
  readonly recoverPerIpPerMinute?: number;
  readonly recoverPerHandlePerMinute?: number;
  readonly loginPerIpPerMinute?: number;
  readonly loginPerHandlePerMinute?: number;
}

export interface RegistryAuthorRouteDeps {
  readonly registryAuthorService?: RegistryAuthorService;
  readonly rateLimiter?: RateLimiter;
  readonly tenantResolver: TenantResolver;
  readonly bootstrapTenantId: string;
  readonly publicSignupEnabled?: boolean;
  readonly isPublicSignupSuspended?: () => boolean;
  readonly rateLimit?: RegistryAuthorRateLimitConfig;
}

const DEFAULT_LIMITS: Required<RegistryAuthorRateLimitConfig> = Object.freeze({
  signupPerIpPerMinute: 5,
  signupPerHandlePerMinute: 5,
  signupPerIpPerHour: 10,
  signupPerIpPerDay: 20,
  signupGlobalPerHour: 100,
  recoverPerIpPerMinute: 5,
  recoverPerHandlePerMinute: 5,
  loginPerIpPerMinute: 10,
  loginPerHandlePerMinute: 5,
});

function parsePositiveIntEnv(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function resolveRegistryAuthorRateLimitFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): RegistryAuthorRateLimitConfig {
  const signupPerIpPerMinute = parsePositiveIntEnv(env, 'GATEWAY_SIGNUP_RATE_LIMIT_IP_MIN');
  const signupPerHandlePerMinute = parsePositiveIntEnv(env, 'GATEWAY_SIGNUP_RATE_LIMIT_HANDLE_MIN');
  const signupPerIpPerHour = parsePositiveIntEnv(env, 'GATEWAY_SIGNUP_RATE_LIMIT_IP_HOUR');
  const signupPerIpPerDay = parsePositiveIntEnv(env, 'GATEWAY_SIGNUP_RATE_LIMIT_IP_DAY');
  const signupGlobalPerHour = parsePositiveIntEnv(env, 'GATEWAY_SIGNUP_RATE_LIMIT_GLOBAL_HOUR');

  return {
    ...(signupPerIpPerMinute !== undefined ? { signupPerIpPerMinute } : {}),
    ...(signupPerHandlePerMinute !== undefined ? { signupPerHandlePerMinute } : {}),
    ...(signupPerIpPerHour !== undefined ? { signupPerIpPerHour } : {}),
    ...(signupPerIpPerDay !== undefined ? { signupPerIpPerDay } : {}),
    ...(signupGlobalPerHour !== undefined ? { signupGlobalPerHour } : {}),
  };
}

function resolveTenant(
  request: FastifyRequest,
  tenantResolver: TenantResolver,
  bootstrapTenantId: string,
  bodyTenantId?: string,
): string {
  const host = typeof request.headers.host === 'string' ? request.headers.host : '';
  return tenantResolver.resolve(host) ?? bodyTenantId ?? bootstrapTenantId;
}

function validateJsonObjectKeys(
  body: unknown,
  allowedKeys: ReadonlySet<string>,
  reply: FastifyReply,
): body is Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    void reply.code(400).send({
      ok: false,
      error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
        details: { field: 'body' },
        message: 'Request body must be a JSON object.',
      }),
    });
    return false;
  }
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      void reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: key },
          message: `Unknown field "${key}" in request body.`,
        }),
      });
      return false;
    }
  }
  return true;
}

function sendDisabled(reply: FastifyReply): FastifyReply {
  return reply.code(403).send({
    ok: false,
    error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
      details: { permission: PERMISSIONS.REGISTRY_PUBLISH },
      message: 'Public Hub publisher signup is disabled on this gateway.',
      hint: 'Set GATEWAY_ALLOW_PUBLIC_SIGNUP=true on the dedicated Hub gateway to enable public author registration.',
    }),
  });
}

function sendRateLimited(reply: FastifyReply, retryAfterSec: number): FastifyReply {
  const retryAfter = String(Math.max(1, Math.ceil(retryAfterSec)));
  reply.header('Retry-After', retryAfter);
  return reply.code(429).send({
    ok: false,
    error: createErrorEnvelope('KB_RUNTIME_RATE_LIMITED', {
      details: { retryAfter },
      message: 'Too many requests; please wait and try again.',
    }),
  });
}

interface RateLimitCheckSpec {
  readonly key: string;
  readonly max: number;
  readonly windowMs: number;
}

async function checkMultiRateLimit(
  rateLimiter: RateLimiter | undefined,
  reply: FastifyReply,
  checks: readonly RateLimitCheckSpec[],
): Promise<boolean> {
  if (!rateLimiter || checks.length === 0) {
    return true;
  }
  const results = await Promise.all(
    checks.map((spec) => rateLimiter.check(spec.key, { max: spec.max, windowMs: spec.windowMs })),
  );
  const failed = results.filter((result) => !result.allowed);
  if (failed.length > 0) {
    const retryAfter = Math.max(1, ...failed.map((result) => result.retryAfterSec));
    void sendRateLimited(reply, retryAfter);
    return false;
  }
  return true;
}

async function checkDualRateLimit(
  rateLimiter: RateLimiter | undefined,
  reply: FastifyReply,
  ipKey: string,
  ipMax: number,
  handleKey: string,
  handleMax: number,
): Promise<boolean> {
  return checkMultiRateLimit(rateLimiter, reply, [
    { key: ipKey, max: ipMax, windowMs: 60_000 },
    { key: handleKey, max: handleMax, windowMs: 60_000 },
  ]);
}

function handleAuthorError(
  request: FastifyRequest,
  reply: FastifyReply,
  err: RegistryAuthorError,
): FastifyReply {
  switch (err.code) {
    case 'invalid_handle':
    case 'reserved_handle':
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'handle' },
          message: err.message,
          hint: 'Choose a lowercase handle (2-32 chars, a-z 0-9 -, starting with a letter and ending with a letter or digit).',
        }),
      });
    case 'weak_password':
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'password' },
          message: err.message,
          hint: 'Choose a stronger password meeting the gateway password policy.',
        }),
      });
    case 'handle_taken':
      return reply.code(409).send({
        ok: false,
        error: createErrorEnvelope('KB_MARKETPLACE_IDENTITY_RESERVED', {
          message: err.message,
          hint: 'Choose a different author handle, or sign in with `kb hub auth login` if you own this handle.',
        }),
      });
    case 'recovery_invalid':
      return reply.code(401).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_REQUIRED', {
          details: { gatewayUrl: gatewayRequestUrl(request), reason: 'invalid' },
          message: 'Invalid or already consumed recovery code.',
          hint: 'Check the handle and unused recovery code from your saved set. Recovery codes are single-use and revoked after recovery.',
        }),
      });
    case 'invalid_credentials':
      return reply.code(401).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_REQUIRED', {
          details: { gatewayUrl: gatewayRequestUrl(request), reason: 'invalid' },
          message: 'Invalid author handle or password.',
          hint: 'Check your handle and password, or reset access with `kb hub auth recover` using a saved recovery code.',
        }),
      });
  }
}

export function registerRegistryAuthorRoutes(
  app: FastifyInstance,
  deps: RegistryAuthorRouteDeps,
): void {
  const {
    registryAuthorService,
    rateLimiter,
    tenantResolver,
    bootstrapTenantId,
    publicSignupEnabled = false,
    isPublicSignupSuspended = () => process.env.GATEWAY_SUSPEND_PUBLIC_SIGNUP === 'true',
  } = deps;

  const limits: Required<RegistryAuthorRateLimitConfig> = {
    ...DEFAULT_LIMITS,
    ...deps.rateLimit,
  };

  const SIGNUP_KEYS = new Set(['handle', 'password', 'tokenName', 'tenantId']);
  const RECOVER_KEYS = new Set(['handle', 'code', 'newPassword', 'tokenName', 'tenantId']);
  const LOGIN_KEYS = new Set(['handle', 'password', 'tokenName', 'tenantId']);

  // ── POST /auth/signup ───────────────────────────────────────────────────────
  app.post('/auth/signup', {
    schema: { tags: ['Auth'], summary: 'Register a public Hub publisher account (registry-author)' },
  }, async (request, reply) => {
    if (!publicSignupEnabled || !registryAuthorService) {
      return sendDisabled(reply);
    }
    if (isPublicSignupSuspended()) {
      return reply.code(503).send({
        ok: false,
        error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
          details: { service: 'hub-signup' },
          message: 'Public Hub publisher signup is temporarily suspended.',
          hint: 'Existing authors can continue signing in and recovering access. Please retry later.',
        }),
      });
    }
    if (!validateJsonObjectKeys(request.body, SIGNUP_KEYS, reply)) {
      return;
    }

    const body = request.body;
    const rawHandle = typeof body.handle === 'string' ? body.handle : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const tokenName = typeof body.tokenName === 'string' ? body.tokenName.slice(0, 100) : undefined;
    const bodyTenantId = typeof body.tenantId === 'string' ? body.tenantId.trim() : undefined;
    const canonicalHandle = canonicalizeAuthorHandle(rawHandle) || '__empty__';

    if (!(await checkMultiRateLimit(rateLimiter, reply, [
      { key: `rl:signup:ip:${request.ip}`, max: limits.signupPerIpPerMinute, windowMs: 60_000 },
      { key: `rl:signup:handle:${canonicalHandle}`, max: limits.signupPerHandlePerMinute, windowMs: 60_000 },
      { key: `rl:signup:ip:hour:${request.ip}`, max: limits.signupPerIpPerHour, windowMs: 3_600_000 },
      { key: `rl:signup:ip:day:${request.ip}`, max: limits.signupPerIpPerDay, windowMs: 86_400_000 },
      { key: 'rl:signup:global:hour', max: limits.signupGlobalPerHour, windowMs: 3_600_000 },
    ]))) {
      return;
    }

    const tenantId = resolveTenant(request, tenantResolver, bootstrapTenantId, bodyTenantId);
    try {
      const result = await registryAuthorService.signup({
        handle: rawHandle,
        password,
        tenantId,
        ...(tokenName ? { tokenName } : {}),
      });
      return reply.code(201).send({
        ok: true,
        userId: result.userId,
        tenantId: result.tenantId,
        handle: result.handle,
        token: result.token,
        tokenId: result.tokenId,
        ...(result.expiresAt !== undefined ? { expiresAt: result.expiresAt } : {}),
        scopes: result.scopes,
        recoveryCodes: result.recoveryCodes,
      });
    } catch (err) {
      if (err instanceof RegistryAuthorError) {
        return handleAuthorError(request, reply, err);
      }
      throw err;
    }
  });

  // ── POST /auth/recover/code ─────────────────────────────────────────────────
  app.post('/auth/recover/code', {
    schema: { tags: ['Auth'], summary: 'Recover a Hub publisher account using a single-use recovery code' },
  }, async (request, reply) => {
    if (!publicSignupEnabled || !registryAuthorService) {
      return sendDisabled(reply);
    }
    if (!validateJsonObjectKeys(request.body, RECOVER_KEYS, reply)) {
      return;
    }

    const body = request.body;
    const rawHandle = typeof body.handle === 'string' ? body.handle : '';
    const code = typeof body.code === 'string' ? body.code : '';
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    const tokenName = typeof body.tokenName === 'string' ? body.tokenName.slice(0, 100) : undefined;
    const bodyTenantId = typeof body.tenantId === 'string' ? body.tenantId.trim() : undefined;
    const canonicalHandle = canonicalizeAuthorHandle(rawHandle) || '__empty__';

    if (!(await checkDualRateLimit(
      rateLimiter,
      reply,
      `rl:recover_code:ip:${request.ip}`,
      limits.recoverPerIpPerMinute,
      `rl:recover_code:handle:${canonicalHandle}`,
      limits.recoverPerHandlePerMinute,
    ))) {
      return;
    }

    const tenantId = resolveTenant(request, tenantResolver, bootstrapTenantId, bodyTenantId);
    try {
      const result = await registryAuthorService.recover({
        handle: rawHandle,
        recoveryCode: code,
        newPassword,
        tenantId,
        ...(tokenName ? { tokenName } : {}),
      });
      return reply.code(200).send({
        ok: true,
        userId: result.userId,
        tenantId: result.tenantId,
        handle: result.handle,
        token: result.token,
        tokenId: result.tokenId,
        ...(result.expiresAt !== undefined ? { expiresAt: result.expiresAt } : {}),
        scopes: result.scopes,
        recoveryCodes: result.recoveryCodes,
      });
    } catch (err) {
      if (err instanceof RegistryAuthorError) {
        return handleAuthorError(request, reply, err);
      }
      throw err;
    }
  });

  // ── POST /auth/hub/login ────────────────────────────────────────────────────
  app.post('/auth/hub/login', {
    schema: { tags: ['Auth'], summary: 'Sign in as a Hub publisher and mint a scoped registry:publish PAT' },
  }, async (request, reply) => {
    if (!publicSignupEnabled || !registryAuthorService) {
      return sendDisabled(reply);
    }
    if (!validateJsonObjectKeys(request.body, LOGIN_KEYS, reply)) {
      return;
    }

    const body = request.body;
    const rawHandle = typeof body.handle === 'string' ? body.handle : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const tokenName = typeof body.tokenName === 'string' ? body.tokenName.slice(0, 100) : undefined;
    const bodyTenantId = typeof body.tenantId === 'string' ? body.tenantId.trim() : undefined;
    const canonicalHandle = canonicalizeAuthorHandle(rawHandle) || '__empty__';

    if (!(await checkDualRateLimit(
      rateLimiter,
      reply,
      `rl:hub_login:ip:${request.ip}`,
      limits.loginPerIpPerMinute,
      `rl:hub_login:handle:${canonicalHandle}`,
      limits.loginPerHandlePerMinute,
    ))) {
      return;
    }

    const tenantId = resolveTenant(request, tenantResolver, bootstrapTenantId, bodyTenantId);
    try {
      const result = await registryAuthorService.login({
        handle: rawHandle,
        password,
        tenantId,
        ...(tokenName ? { tokenName } : {}),
      });
      return reply.code(200).send({
        ok: true,
        userId: result.userId,
        tenantId: result.tenantId,
        handle: result.handle,
        token: result.token,
        tokenId: result.tokenId,
        ...(result.expiresAt !== undefined ? { expiresAt: result.expiresAt } : {}),
        scopes: result.scopes,
      });
    } catch (err) {
      if (err instanceof RegistryAuthorError) {
        return handleAuthorError(request, reply, err);
      }
      throw err;
    }
  });
}
