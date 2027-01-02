/**
 * @module @kb-labs/gateway-app/auth/auth-providers-admin-routes
 *
 * Clean Release 1 admin auth configuration routes (`S-506`):
 * - `GET    /api/v1/admin/auth/providers`       (`auth:providers:read`)
 * - `POST   /api/v1/admin/auth/providers`       (Owner + CSRF + step-up + expectedRevision)
 * - `PUT    /api/v1/admin/auth/providers/:id`   (Owner + CSRF + step-up + expectedRevision)
 * - `DELETE /api/v1/admin/auth/providers/:id`   (Owner + CSRF + step-up + expectedRevision)
 * - `POST   /api/v1/admin/auth/providers/test`  (Owner + CSRF + step-up + 10/min rate limit)
 * - `GET    /api/v1/admin/auth/provisioning`    (`auth:providers:read`)
 * - `PUT    /api/v1/admin/auth/provisioning`    (Owner + CSRF + step-up + expectedRevision)
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PERMISSIONS, type AuthenticatedPrincipal } from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import { createUxSuccessResult } from '@kb-labs/core-platform/ux-result';
import {
  GatewayAuthError,
  assertMinimumAssurance,
  assertOwnerMutationAllowed,
  extractCallerActorId,
  verifyCsrfToken,
  type AuthConfigurationService,
  type OidcProviderPreset,
  type OidcSecretMutationInput,
  type ProviderAssurancePolicy,
  type ProvisioningMode,
  type RateLimiter,
  type SecurityAuditStore,
  type UnifiedPolicyDecisionPoint,
  type UsersStore,
} from '@kb-labs/gateway-auth';
import { sendAuthError } from './error-response.js';
import { authContextToPrincipal, sendGatewayAuthError } from './session-assurance.js';
import { COOKIE_ACCESS, COOKIE_CSRF } from './user-cookies.js';

export interface AuthProvidersAdminRouteDeps {
  readonly authConfigurationService: AuthConfigurationService;
  readonly pdp: UnifiedPolicyDecisionPoint;
  readonly users: UsersStore;
  readonly securityAudit?: SecurityAuditStore;
  readonly rateLimiter?: RateLimiter;
}

const TEST_PROVIDER_RATE_LIMIT_PER_MIN = 10;

function getCookies(request: FastifyRequest): Record<string, string | undefined> {
  return (request as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies ?? {};
}

function checkCsrf(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!getCookies(request)[COOKIE_ACCESS]) {
    return true;
  }
  const cookieVal = getCookies(request)[COOKIE_CSRF];
  const headerVal = request.headers['x-csrf-token'];
  const headerStr = typeof headerVal === 'string' ? headerVal : undefined;
  if (!verifyCsrfToken(cookieVal, headerStr)) {
    void sendAuthError(reply, 403, undefined, 'CSRF token mismatch');
    return false;
  }
  return true;
}

async function resolveHumanCallerPrincipal(
  request: FastifyRequest,
  reply: FastifyReply,
  users: UsersStore,
): Promise<AuthenticatedPrincipal | null> {
  if (request.principal) {
    if (request.principal.kind !== 'human') {
      await sendAuthError(reply, 403, PERMISSIONS.AUTH_PROVIDERS_READ, 'Human session required.');
      return null;
    }
    return request.principal;
  }
  if (!request.authContext) {
    await sendAuthError(reply, 401, undefined, 'Authentication required.');
    return null;
  }
  const liveUser =
    request.authContext.type === 'user' ? await users.getById(request.authContext.userId) : null;
  const principal = authContextToPrincipal(request.authContext, {
    isOwner: liveUser?.isOwner,
    sessionFamilyId: request.userAuthContext?.familyId,
  });
  if (principal.kind !== 'human') {
    await sendAuthError(reply, 403, PERMISSIONS.AUTH_PROVIDERS_READ, 'Human session required.');
    return null;
  }
  return principal;
}

function parseSecretMutation(raw: unknown): OidcSecretMutationInput | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'Invalid secret payload.',
      { details: { field: 'secret' } },
    );
  }
  const obj = raw as Record<string, unknown>;
  switch (obj.action) {
    case 'keep':
      return { action: 'keep' };
    case 'none':
      return { action: 'none' };
    case 'clear':
      return { action: 'clear' };
    case 'set_encrypted':
      if (typeof obj.value !== 'string') {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'secret.value must be a string.',
          { details: { field: 'secret' } },
        );
      }
      return { action: 'set_encrypted', value: obj.value };
    case 'set_env':
      if (typeof obj.envVar !== 'string') {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'secret.envVar must be a string.',
          { details: { field: 'clientSecretEnv' } },
        );
      }
      return { action: 'set_env', envVar: obj.envVar };
    default:
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Unsupported secret action "${String(obj.action)}".`,
        { details: { field: 'secret' } },
      );
  }
}

function parseAssurancePolicy(raw: unknown): ProviderAssurancePolicy | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'assurance must be an object.',
      { details: { field: 'assurance' } },
    );
  }
  const obj = raw as Record<string, unknown>;
  const out: {
    trustDirectoryEmail?: boolean;
    trustDirectoryIdentity?: boolean;
    immutableUsername?: boolean;
    allowVerifiedEmailLinking?: boolean;
  } = {};
  if (obj.trustDirectoryEmail !== undefined) {
    out.trustDirectoryEmail = Boolean(obj.trustDirectoryEmail);
  }
  if (obj.trustDirectoryIdentity !== undefined) {
    out.trustDirectoryIdentity = Boolean(obj.trustDirectoryIdentity);
  }
  if (obj.immutableUsername !== undefined) {
    out.immutableUsername = Boolean(obj.immutableUsername);
  }
  if (obj.allowVerifiedEmailLinking !== undefined) {
    out.allowVerifiedEmailLinking = Boolean(obj.allowVerifiedEmailLinking);
  }
  return out;
}

export function registerAuthProvidersAdminRoutes(
  app: FastifyInstance,
  deps: AuthProvidersAdminRouteDeps,
): void {
  const { authConfigurationService, pdp, users, securityAudit, rateLimiter } = deps;

  const requireReadAccess = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<AuthenticatedPrincipal | null> => {
    const principal = await resolveHumanCallerPrincipal(request, reply, users);
    if (!principal) {
      return null;
    }
    const decision = await pdp.authorize({
      principal,
      action: PERMISSIONS.AUTH_PROVIDERS_READ,
      resource: { type: 'platform', scope: 'organization' },
    });
    if (!decision.allow) {
      await sendAuthError(reply, 403, PERMISSIONS.AUTH_PROVIDERS_READ);
      return null;
    }
    return principal;
  };

  const requireOwnerMutationAccess = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<AuthenticatedPrincipal | null> => {
    const principal = await resolveHumanCallerPrincipal(request, reply, users);
    if (!principal) {
      return null;
    }
    if (!checkCsrf(request, reply)) {
      return null;
    }
    try {
      await assertOwnerMutationAllowed(principal, null, 'auth-provider-trust', {
        audit: securityAudit,
        users,
      });
      assertMinimumAssurance(principal, 'owner-reauthenticated');
      return principal;
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        await sendGatewayAuthError(request, reply, err);
        return null;
      }
      throw err;
    }
  };

  // ── GET /api/v1/admin/auth/providers ───────────────────────────────────────
  app.get('/api/v1/admin/auth/providers', {
    schema: { tags: ['Auth Admin'], summary: 'List auth providers with masked config and live operational state' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    const principal = await requireReadAccess(request, reply);
    if (!principal) {
      return;
    }
    try {
      const result = await authConfigurationService.listAdminProviders(principal.tenantId);
      return reply.send(result);
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }
  });

  // ── POST /api/v1/admin/auth/providers ──────────────────────────────────────
  app.post<{
    Body: {
      providerId?: string;
      displayName?: string;
      preset?: OidcProviderPreset;
      enabled?: boolean;
      order?: number;
      expectedRevision?: number;
      config?: Record<string, unknown>;
      secret?: unknown;
      assurance?: unknown;
    };
  }>('/api/v1/admin/auth/providers', {
    schema: { tags: ['Auth Admin'], summary: 'Create and activate a UI-managed OIDC provider' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    const principal = await requireOwnerMutationAccess(request, reply);
    if (!principal) {
      return;
    }
    try {
      const body = request.body ?? {};
      if (typeof body.providerId !== 'string' || !body.providerId.trim()) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'providerId is required.', {
          details: { field: 'providerId' },
        });
      }
      if (typeof body.displayName !== 'string' || !body.displayName.trim()) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'displayName is required.', {
          details: { field: 'displayName' },
        });
      }
      if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision)) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'expectedRevision must be an integer.', {
          details: { field: 'expectedRevision' },
        });
      }
      if (body.preset !== undefined && body.preset !== 'generic' && body.preset !== 'keycloak' && body.preset !== 'google') {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'preset must be generic, keycloak, or google.', {
          details: { field: 'preset' },
        });
      }
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'enabled must be a boolean.', {
          details: { field: 'enabled' },
        });
      }
      if (body.order !== undefined && (typeof body.order !== 'number' || !Number.isInteger(body.order))) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'order must be an integer.', {
          details: { field: 'order' },
        });
      }
      if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'config object is required.', {
          details: { field: 'config' },
        });
      }

      const secret = parseSecretMutation(body.secret) ?? { action: 'none' };
      const assurance = parseAssurancePolicy(body.assurance);
      const actorId = extractCallerActorId(principal);

      const snapshot = await authConfigurationService.createOidcProvider({
        tenantId: principal.tenantId,
        providerId: body.providerId,
        displayName: body.displayName,
        ...(body.preset !== undefined ? { preset: body.preset } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.order !== undefined ? { order: body.order } : {}),
        expectedRevision: body.expectedRevision,
        config: body.config,
        secret,
        ...(assurance !== undefined ? { assurance } : {}),
        actorId,
      });

      const list = await authConfigurationService.listAdminProviders(principal.tenantId);
      const createdProvider = list.providers.find((p) => p.id === body.providerId!.trim().toLowerCase());
      return reply.code(201).send({
        configRevision: snapshot.revision,
        provider: createdProvider,
      });
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }
  });

  // ── PUT /api/v1/admin/auth/providers/:id ───────────────────────────────────
  app.put<{
    Params: { id: string };
    Body: {
      expectedRevision?: number;
      enabled?: boolean;
      displayName?: string;
      order?: number;
      config?: Record<string, unknown>;
      secret?: unknown;
      assurance?: unknown;
    };
  }>('/api/v1/admin/auth/providers/:id', {
    schema: { tags: ['Auth Admin'], summary: 'Update a built-in or UI-managed auth provider' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    const principal = await requireOwnerMutationAccess(request, reply);
    if (!principal) {
      return;
    }
    try {
      const body = request.body ?? {};
      if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision)) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'expectedRevision must be an integer.', {
          details: { field: 'expectedRevision' },
        });
      }
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'enabled must be a boolean.', {
          details: { field: 'enabled' },
        });
      }
      if (body.displayName !== undefined && (typeof body.displayName !== 'string' || !body.displayName.trim())) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'displayName must be a non-empty string.', {
          details: { field: 'displayName' },
        });
      }
      if (body.order !== undefined && (typeof body.order !== 'number' || !Number.isInteger(body.order))) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'order must be an integer.', {
          details: { field: 'order' },
        });
      }
      if (body.config !== undefined && (!body.config || typeof body.config !== 'object' || Array.isArray(body.config))) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'config must be an object.', {
          details: { field: 'config' },
        });
      }
      const secret = parseSecretMutation(body.secret);
      const assurance = parseAssurancePolicy(body.assurance);
      const actorId = extractCallerActorId(principal);

      const snapshot = await authConfigurationService.updateProvider({
        tenantId: principal.tenantId,
        providerId: request.params.id,
        expectedRevision: body.expectedRevision,
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        ...(body.order !== undefined ? { order: body.order } : {}),
        ...(body.config !== undefined ? { config: body.config } : {}),
        ...(secret !== undefined ? { secret } : {}),
        ...(assurance !== undefined ? { assurance } : {}),
        actorId,
      });

      const list = await authConfigurationService.listAdminProviders(principal.tenantId);
      const updatedProvider = list.providers.find((p) => p.id === request.params.id.trim().toLowerCase());
      return reply.send({
        configRevision: snapshot.revision,
        provider: updatedProvider,
      });
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }
  });

  // ── DELETE /api/v1/admin/auth/providers/:id ────────────────────────────────
  app.delete<{
    Params: { id: string };
    Querystring: { expectedRevision?: string };
    Body?: { expectedRevision?: number };
  }>('/api/v1/admin/auth/providers/:id', {
    schema: { tags: ['Auth Admin'], summary: 'Delete a UI-managed auth provider' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    const principal = await requireOwnerMutationAccess(request, reply);
    if (!principal) {
      return;
    }
    try {
      const rawRev =
        request.body && typeof request.body === 'object' && typeof request.body.expectedRevision === 'number'
          ? request.body.expectedRevision
          : request.query?.expectedRevision !== undefined
            ? Number(request.query.expectedRevision)
            : NaN;
      if (!Number.isInteger(rawRev) || rawRev < 1) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'expectedRevision must be a positive integer.', {
          details: { field: 'expectedRevision' },
        });
      }
      const snapshot = await authConfigurationService.deleteProvider({
        tenantId: principal.tenantId,
        providerId: request.params.id,
        expectedRevision: rawRev,
        actorId: extractCallerActorId(principal),
      });
      return reply.send({ ok: true, configRevision: snapshot.revision });
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }
  });

  // ── POST /api/v1/admin/auth/providers/test ─────────────────────────────────
  app.post<{
    Body: {
      providerId?: string;
      existingProviderId?: string;
      config?: Record<string, unknown>;
      secret?: unknown;
    };
  }>('/api/v1/admin/auth/providers/test', {
    schema: { tags: ['Auth Admin'], summary: 'Probe a draft or existing OIDC provider configuration' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    const principal = await requireOwnerMutationAccess(request, reply);
    if (!principal) {
      return;
    }
    if (rateLimiter) {
      const actorId = extractCallerActorId(principal);
      const rl = await rateLimiter.check(`rl:auth:provider-test:${principal.tenantId}:${actorId}`, {
        max: TEST_PROVIDER_RATE_LIMIT_PER_MIN,
        windowMs: 60_000,
      });
      if (!rl.allowed) {
        reply.header('Retry-After', String(rl.retryAfterSec));
        return reply.code(429).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RATE_LIMITED', {
            message: 'Too many connection test requests. Wait a moment and retry.',
            correlationId: String(request.id),
          }),
        });
      }
    }
    try {
      const body = request.body ?? {};
      if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'config object is required.', {
          details: { field: 'config' },
        });
      }
      if (body.providerId !== undefined && typeof body.providerId !== 'string') {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'providerId must be a string.', {
          details: { field: 'providerId' },
        });
      }
      if (body.existingProviderId !== undefined && typeof body.existingProviderId !== 'string') {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'existingProviderId must be a string.', {
          details: { field: 'existingProviderId' },
        });
      }
      const secret = parseSecretMutation(body.secret);
      const result = await authConfigurationService.testDraftOidcProvider({
        tenantId: principal.tenantId,
        ...(body.providerId ? { providerId: body.providerId } : {}),
        ...(body.existingProviderId ? { existingProviderId: body.existingProviderId } : {}),
        config: body.config,
        ...(secret !== undefined ? { secret } : {}),
      });
      return reply.send(createUxSuccessResult(result));
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }
  });

  // ── GET /api/v1/admin/auth/provisioning ────────────────────────────────────
  app.get('/api/v1/admin/auth/provisioning', {
    schema: { tags: ['Auth Admin'], summary: 'Read tenant auth provisioning settings' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    const principal = await requireReadAccess(request, reply);
    if (!principal) {
      return;
    }
    try {
      const result = await authConfigurationService.getProvisioning(principal.tenantId);
      return reply.send(result);
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }
  });

  // ── PUT /api/v1/admin/auth/provisioning ────────────────────────────────────
  app.put<{
    Body: {
      expectedRevision?: number;
      provisioning?: {
        mode?: ProvisioningMode;
        allowedDomains?: string[];
        requiredGroups?: string[];
        defaultOrgRoleId?: string;
      };
      autoRedirectSso?: boolean;
    };
  }>('/api/v1/admin/auth/provisioning', {
    schema: { tags: ['Auth Admin'], summary: 'Update tenant auth provisioning settings' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    const principal = await requireOwnerMutationAccess(request, reply);
    if (!principal) {
      return;
    }
    try {
      const body = request.body ?? {};
      if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision)) {
        throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'expectedRevision must be an integer.', {
          details: { field: 'expectedRevision' },
        });
      }
      if (
        !body.provisioning ||
        typeof body.provisioning !== 'object' ||
        Array.isArray(body.provisioning) ||
        (body.provisioning.mode !== 'invite-only' && body.provisioning.mode !== 'jit')
      ) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'provisioning.mode must be "invite-only" or "jit".',
          { details: { field: 'provisioning.mode' } },
        );
      }
      if (
        body.provisioning.allowedDomains !== undefined &&
        (!Array.isArray(body.provisioning.allowedDomains) ||
          body.provisioning.allowedDomains.some((d) => typeof d !== 'string'))
      ) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'provisioning.allowedDomains must be an array of strings.',
          { details: { field: 'provisioning.allowedDomains' } },
        );
      }
      if (
        body.provisioning.requiredGroups !== undefined &&
        (!Array.isArray(body.provisioning.requiredGroups) ||
          body.provisioning.requiredGroups.some((g) => typeof g !== 'string'))
      ) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'provisioning.requiredGroups must be an array of strings.',
          { details: { field: 'provisioning.requiredGroups' } },
        );
      }
      if (
        body.provisioning.defaultOrgRoleId !== undefined &&
        typeof body.provisioning.defaultOrgRoleId !== 'string'
      ) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'provisioning.defaultOrgRoleId must be a string.',
          { details: { field: 'provisioning.defaultOrgRoleId' } },
        );
      }
      if (body.autoRedirectSso !== undefined && typeof body.autoRedirectSso !== 'boolean') {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'autoRedirectSso must be a boolean.',
          { details: { field: 'autoRedirectSso' } },
        );
      }
      const result = await authConfigurationService.updateProvisioning({
        tenantId: principal.tenantId,
        expectedRevision: body.expectedRevision,
        provisioning: {
          mode: body.provisioning.mode,
          ...(body.provisioning.allowedDomains !== undefined
            ? { allowedDomains: body.provisioning.allowedDomains }
            : {}),
          ...(body.provisioning.requiredGroups !== undefined
            ? { requiredGroups: body.provisioning.requiredGroups }
            : {}),
          ...(body.provisioning.defaultOrgRoleId !== undefined
            ? { defaultOrgRoleId: body.provisioning.defaultOrgRoleId }
            : {}),
        },
        ...(body.autoRedirectSso !== undefined ? { autoRedirectSso: body.autoRedirectSso } : {}),
        actorId: extractCallerActorId(principal),
      });
      return reply.send(result);
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }
  });
}
