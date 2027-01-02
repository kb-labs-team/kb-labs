/**
 * @module @kb-labs/gateway-app/auth/user-routes
 *
 * HTTP route registrar for user authentication, SSO/SAML, CLI loopback/device,
 * break-glass recovery, scoped PATs, and ADR-0063 RBAC administration.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  permissionSetAllows,
  type AuthenticatedPrincipal,
  type IdentityProviderDeps,
} from '@kb-labs/core-contracts';
import {
  QUOTA_COLLECTIONS,
  buildScopeKey,
  createErrorEnvelope,
  normalizeScopeCoordinate,
  type PlatformAuditStore,
  type QuotaGovernanceEngine,
  type QuotaPolicyRecord,
  type QuotaPolicyRevisionRecord,
} from '@kb-labs/core-platform';
import type { BaseDocument, IDocumentDatabase, IDocumentTransaction, IKVStore } from '@kb-labs/core-platform/adapters';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import {
  validateDatabaseGrants,
  type ManifestForGrantValidation,
  type PermissionSpec,
} from '@kb-labs/plugin-runtime';
import {
  AuthError,
  BUILTIN_ACCESS_PROFILES,
  GatewayAuthError,
  LEGACY_PASSWORD_FIELDS,
  assertIamImpactAllowed,
  assertInviteEligibleForMode,
  assertMinimumAssurance,
  assertOwnerMutationAllowed,
  buildInvitePermissionSnapshot,
  canonicalizeEmail,
  disableUserAtomically,
  isValidInviteAuthMode,
  isValidProjectId,
  isValidTokenPurpose,
  issueCsrfToken,
  normalizeInviteRoles,
  resolveProxyLogoutOutcome,
  resolveTokenPermissionsInput,
  signUserAccessToken,
  signUserRefreshToken,
  validateCredentialsAgainstSchema,
  verifyCsrfToken,
  type TokenPurpose,
  type AccountProvisioningConfig,
  type AccountResolver,
  type AdapterPackagePolicyOptions,
  type ApiTokensStore,
  type AuthConfigurationService,
  type AuthProviderInstancesStore,
  type AuthTransactionStore,
  type CredentialsStore,
  type RuntimeAuthConfigManager,
  type IPolicyDecisionPoint,
  type IdpGroupMappingsStore,
  type InviteAuthMode,
  type InvitesStore,
  type JwtConfig,
  type MembershipsStore,
  type OAuthStateStore,
  type PlatformAppPermissions,
  type PlatformAppsStore,
  type PolicyRevisionsStore,
  type ProjectMembershipsStore,
  type ProviderRegistry,
  type RateLimiter,
  type RbacPluginCatalogStore,
  type RecoveryTokensStore,
  type AuthorRecoveryCodesStore,
  type RegistryAuthorService,
  type RoleBindingsStore,
  type RolesStore,
  type SecurityAuditStore,
  type SessionResult,
  type SessionsStore,
  type TenantResolver,
  type UnifiedPolicyDecisionPoint,
  type UserIdentitiesStore,
  type UsersStore,
} from '@kb-labs/gateway-auth';
import { registerCliAndRecoveryRoutes } from './cli-and-recovery-routes.js';
import {
  registerRegistryAuthorRoutes,
  type RegistryAuthorRateLimitConfig,
} from './registry-author-routes.js';
import { sendAuthError } from './error-response.js';
import { isVerifiedLocalOperatorRequest } from './health-route.js';
import { registerAuthProvidersAdminRoutes } from './auth-providers-admin-routes.js';
import {
  INVITE_TX_COOKIE_NAME,
  INVITE_TX_KV_PREFIX,
  INVITE_TX_TTL_MS,
  registerOAuthRoutes,
  type InviteTxRecord,
} from './oauth-routes.js';
import { registerRbacAdminRoutes } from './rbac-admin-routes.js';
import { AUTH_TX_COOKIE_PATH } from '@kb-labs/gateway-auth';
import { authContextToPrincipal, sendGatewayAuthError } from './session-assurance.js';
import {
  computeAppQuotaSummaries,
  computeUserQuotaSummaries,
  parseQuotaEntryInput,
  writeQuotaAuditEvent,
  type ParsedQuotaEntry,
} from '../quotas/routes.js';
import { authRejectionEnvelope, gatewayRequestUrl, resolveAuthBaseOrigin } from './tokens.js';
import type { UserAuthContext } from './user-auth-middleware.js';
import {
  COOKIE_ACCESS,
  COOKIE_CSRF,
  COOKIE_REFRESH,
  clearSessionCookies,
  setSessionCookies,
  type CookieOptions,
} from './user-cookies.js';

export type { UserAuthContext };

const tenantMutationTails = new Map<string, Promise<void>>();

async function withTenantMutationLock<T>(tenantId: string, mutation: () => Promise<T>): Promise<T> {
  const previous = tenantMutationTails.get(tenantId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  tenantMutationTails.set(tenantId, queued);
  await previous;
  try {
    return await mutation();
  } finally {
    release();
    if (tenantMutationTails.get(tenantId) === queued) {
      tenantMutationTails.delete(tenantId);
    }
  }
}

function isUnifiedPdp(pdp: IPolicyDecisionPoint): pdp is UnifiedPolicyDecisionPoint {
  return 'enumerateScopedPermissions' in pdp && typeof pdp.enumerateScopedPermissions === 'function';
}

export interface UserAuthServiceForRoutes {
  login(
    input: { providerId: string; input: unknown },
    tenantId: string,
    deviceCtx: { ip?: string; userAgent?: string },
  ): Promise<SessionResult>;
  refresh(refreshToken: string): Promise<SessionResult>;
  logout(refreshToken: string): Promise<void>;
  changePassword(input: {
    userId: string;
    currentFamilyId: string;
    currentPassword: string;
    newPassword: string;
  }): Promise<void>;
  activate(input: {
    activationToken: string;
    password: string;
    deviceCtx: { ip?: string; userAgent?: string };
  }): Promise<SessionResult>;
  issuePasswordReset(input: {
    userId: string;
    tenantId: string;
    createdBy: string;
    ttlMs: number;
  }): Promise<{ resetId: string; token: string; expiresAt: number }>;
  completePasswordReset(input: { token: string; newPassword: string }): Promise<void>;
}

export interface UserAuthRouteDeps {
  /** Optional Host-owned destination. The plaintext never goes to the browser. */
  bindBuiltinMcp?: (input: {
    projectId: string;
    tokenId: string;
    token: string;
    expiresAt: number;
  }) => Promise<void>;
  localMode?: boolean;
  userAuthService: UserAuthServiceForRoutes;
  users: UsersStore;
  memberships: MembershipsStore;
  sessions: SessionsStore;
  apiTokens: ApiTokensStore;
  platformApps?: PlatformAppsStore;
  invites: InvitesStore;
  authAudit: PlatformAuditStore;
  providers: ProviderRegistry;
  getProviders?: () => ProviderRegistry;
  setProviders?: (next: ProviderRegistry) => void;
  providerDeps?: IdentityProviderDeps;
  credentials?: CredentialsStore;
  runtimeAuthConfig?: RuntimeAuthConfigManager;
  authConfigurationService?: AuthConfigurationService;
  getProvisioning?: (tenantId?: string) => AccountProvisioningConfig;
  pdp: IPolicyDecisionPoint;
  tenantResolver: TenantResolver;
  bootstrapTenantId: string;
  cookieOpts: CookieOptions;
  /** Operator-configured public base URL used for generated auth links instead of request Host. */
  publicUrl?: string;
  accessTtlSec: number;
  refreshTtlSec: number;
  inviteTtlMs: number;
  jwtConfig: JwtConfig;
  rateLimiter?: RateLimiter;
  authRateLimit?: {
    loginPerIpPerMinute: number;
    loginPerEmailPerMinute: number;
  };
  oauthState?: OAuthStateStore;
  oauthCallbackPerIpPerMinute?: number;
  // ADR-0063 stores & resolvers (all optional for isolated unit-test backward compatibility)
  docs?: IDocumentDatabase;
  kv?: IKVStore;
  platformRoot?: string;
  authTransactions?: AuthTransactionStore;
  accountResolver?: AccountResolver;
  provisioning?: AccountProvisioningConfig;
  adapterPackagePolicy?: AdapterPackagePolicyOptions;
  roles?: RolesStore;
  roleBindings?: RoleBindingsStore;
  projectMemberships?: ProjectMembershipsStore;
  policyRevisions?: PolicyRevisionsStore;
  idpGroupMappings?: IdpGroupMappingsStore;
  rbacPluginCatalog?: RbacPluginCatalogStore;
  authProviderInstances?: AuthProviderInstancesStore;
  userIdentities?: UserIdentitiesStore;
  recoveryTokens?: RecoveryTokensStore;
  authorRecoveryCodes?: AuthorRecoveryCodesStore;
  registryAuthorService?: RegistryAuthorService;
  publicSignupEnabled?: boolean;
  isPublicSignupSuspended?: () => boolean;
  registryAuthorRateLimit?: RegistryAuthorRateLimitConfig;
  securityAudit?: SecurityAuditStore;
  catalog?: IEntityRegistry;
  quotaEngine?: QuotaGovernanceEngine;
  installationId?: string;
  projectExists?: (
    tenantId: string,
    projectId: string,
    tx?: IDocumentTransaction,
  ) => Promise<boolean>;
}

function getCookies(request: FastifyRequest): Record<string, string | undefined> {
  return (request as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies ?? {};
}

function requireUser(request: FastifyRequest, reply: FastifyReply): UserAuthContext | null {
  const ctx = request.userAuthContext;
  if (!ctx) {
    void sendAuthError(reply, 401, undefined, 'No active user session');
    return null;
  }
  return ctx;
}

function requireHumanSession(request: FastifyRequest, reply: FastifyReply): UserAuthContext | null {
  if (
    request.authContext?.source === 'platform-app' ||
    request.authContext?.source === 'host-runner' ||
    request.authContext?.source === 'proxy-session'
  ) {
    void reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: 'human user session' },
        cause: 'Ambient or machine credentials cannot manage account tokens, apps, sessions, or passwords.',
        hint: 'Sign in with a human user session (Studio browser login or `kb auth login`) to perform this action.',
      }),
    });
    return null;
  }
  const ctx = requireUser(request, reply);
  if (!ctx) {
    return null;
  }
  if (ctx.source === 'api-token' || ctx.source === 'proxy') {
    void reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: 'human user session' },
        cause: 'API tokens and ambient proxy sessions cannot manage account tokens, sessions, or passwords.',
        hint: 'Sign in with a human user session (Studio browser login or `kb auth login`) to manage API tokens, sessions, or passwords.',
      }),
    });
    return null;
  }
  return ctx;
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

function accessTtl(result: SessionResult): number {
  return result.access.expiresInSec;
}

function refreshTtl(result: SessionResult): number {
  return result.refresh.expiresInSec;
}

export function createUserRefreshFn(
  deps: Pick<UserAuthRouteDeps, 'userAuthService' | 'cookieOpts'> & {
    readonly sessions?: SessionsStore;
    readonly jwtConfig?: JwtConfig;
    readonly accessTtlSec?: number;
  },
): (request: FastifyRequest, reply: FastifyReply) => Promise<boolean> {
  const { userAuthService, cookieOpts, sessions, jwtConfig, accessTtlSec } = deps;

  return async function userRefreshFn(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<boolean> {
    const refreshCookie = getCookies(request)[COOKIE_REFRESH];
    if (!refreshCookie) {
      return false;
    }

    try {
      const result = await userAuthService.refresh(refreshCookie);
      let accessToken = result.access.token;
      let accessExpiresInSec = accessTtl(result);
      let refreshExpiresInSec = refreshTtl(result);
      if (sessions && jwtConfig) {
        const family = await sessions.getFamily(result.familyId);
        const now = Date.now();
        if (
          typeof family?.absoluteExpiresAt === 'number' &&
          family.absoluteExpiresAt <= now
        ) {
          clearSessionCookies(reply, cookieOpts);
          void reply.code(401).send({
            ok: false,
            error: authRejectionEnvelope('expired', gatewayRequestUrl(request), String(request.id)),
          });
          return true;
        }
        // Never allow CLI or unclassified legacy refresh tokens to silently mint browser cookies (`H1`, `R2-M3`).
        if (!family?.surface || family.surface === 'cli') {
          clearSessionCookies(reply, cookieOpts);
          void reply.code(401).send({
            ok: false,
            error: authRejectionEnvelope('invalid', gatewayRequestUrl(request), String(request.id)),
          });
          return true;
        }
        const remainingSec =
          typeof family.absoluteExpiresAt === 'number'
            ? Math.floor((family.absoluteExpiresAt - now) / 1000)
            : undefined;
        if (remainingSec !== undefined && remainingSec <= 0) {
          clearSessionCookies(reply, cookieOpts);
          void reply.code(401).send({
            ok: false,
            error: authRejectionEnvelope('expired', gatewayRequestUrl(request), String(request.id)),
          });
          return true;
        }
        const baseAccessTtl = accessTtlSec ?? accessExpiresInSec;
        const ttlSec =
          remainingSec !== undefined
            ? Math.max(1, Math.min(baseAccessTtl, remainingSec))
            : baseAccessTtl;
        refreshExpiresInSec =
          remainingSec !== undefined
            ? Math.max(1, Math.min(refreshExpiresInSec, remainingSec))
            : refreshExpiresInSec;
        const reSigned = await signUserAccessToken(
          {
            userId: result.user.userId,
            tenantId: result.user.tenantId,
            familyId: result.familyId,
            ttlSec,
            surface: family.surface,
          },
          jwtConfig,
        );
        accessToken = reSigned.token;
        accessExpiresInSec = ttlSec;
      }
      setSessionCookies(
        reply,
        {
          accessToken,
          accessTtlSec: accessExpiresInSec,
          refreshToken: result.refresh.token,
          refreshTtlSec: refreshExpiresInSec,
          csrfToken: result.csrf,
        },
        cookieOpts,
      );
      void reply.send({ ok: true });
      return true;
    } catch (err) {
      if (err instanceof AuthError) {
        clearSessionCookies(reply, cookieOpts);
        const reason =
          err.reason === 'expired' ||
          err.reason === 'revoked' ||
          err.reason === 'inactive' ||
          err.reason === 'unknown-issuer'
            ? err.reason
            : 'invalid';
        request.log.warn(
          { event: 'gateway.auth.rejected', requestId: String(request.id), reason },
          'Gateway authentication rejected',
        );
        void reply.code(401).send({
          ok: false,
          error: authRejectionEnvelope(reason, gatewayRequestUrl(request), String(request.id)),
        });
        return true;
      }
      throw err;
    }
  };
}

interface LoginRateLimitCfg {
  loginPerIpPerMinute: number;
  loginPerEmailPerMinute: number;
}

async function peekLoginRateLimit(
  reply: FastifyReply,
  ip: string,
  subjectNorm: string,
  rateLimiter: RateLimiter,
  cfg: LoginRateLimitCfg,
): Promise<boolean> {
  const [ipPeek, emailPeek] = await Promise.all([
    rateLimiter.peek(`rl:login:ip:${ip}`, { max: cfg.loginPerIpPerMinute, windowMs: 60_000 }),
    rateLimiter.peek(`rl:login:email:${subjectNorm}`, {
      max: cfg.loginPerEmailPerMinute,
      windowMs: 60_000,
    }),
  ]);
  if (!ipPeek.allowed || !emailPeek.allowed) {
    const retryAfter = !ipPeek.allowed
      ? ipPeek.retryAfterSec
      : !emailPeek.allowed
        ? emailPeek.retryAfterSec
        : 60;
    reply.header('Retry-After', String(retryAfter));
    void reply
      .code(429)
      .send({ error: 'Too Many Requests', message: 'Rate limit exceeded', retryAfterSec: retryAfter });
    return false;
  }
  return true;
}

async function recordLoginFailure(
  reply: FastifyReply,
  ip: string,
  subjectNorm: string,
  rateLimiter: RateLimiter,
  cfg: LoginRateLimitCfg,
): Promise<boolean> {
  const [ipResult, emailResult] = await Promise.all([
    rateLimiter.check(`rl:login:ip:${ip}`, { max: cfg.loginPerIpPerMinute, windowMs: 60_000 }),
    rateLimiter.check(`rl:login:email:${subjectNorm}`, {
      max: cfg.loginPerEmailPerMinute,
      windowMs: 60_000,
    }),
  ]);
  if (!ipResult.allowed || !emailResult.allowed) {
    const retryAfter = !ipResult.allowed
      ? ipResult.retryAfterSec
      : !emailResult.allowed
        ? emailResult.retryAfterSec
        : 60;
    reply.header('Retry-After', String(retryAfter));
    void reply
      .code(429)
      .send({ error: 'Too Many Requests', message: 'Rate limit exceeded', retryAfterSec: retryAfter });
    return false;
  }
  return true;
}

const ALLOWED_LOGIN_BODY_KEYS = new Set([
  'email',
  'password',
  'providerId',
  'credentials',
  'tenantId',
]);

export function registerUserAuthRoutes(app: FastifyInstance, deps: UserAuthRouteDeps): void {
  const {
    localMode = false,
    userAuthService,
    users,
    memberships,
    sessions,
    invites,
    apiTokens,
    platformApps,
    authAudit,
    pdp,
    tenantResolver,
    bootstrapTenantId,
    cookieOpts,
    publicUrl,
    accessTtlSec,
    refreshTtlSec,
    inviteTtlMs,
    jwtConfig,
    rateLimiter,
    authRateLimit,
    oauthState,
    oauthCallbackPerIpPerMinute,
    docs,
    kv,
    platformRoot,
    authTransactions,
    accountResolver,
    provisioning,
    adapterPackagePolicy,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    idpGroupMappings,
    rbacPluginCatalog,
    authProviderInstances,
    userIdentities,
    recoveryTokens,
    authorRecoveryCodes: _authorRecoveryCodes,
    registryAuthorService,
    publicSignupEnabled,
    isPublicSignupSuspended,
    registryAuthorRateLimit,
    securityAudit,
    catalog,
    quotaEngine,
    installationId,
    projectExists,
  } = deps;

  const getProviders = deps.getProviders ?? (() => deps.providers);
  const authRateLimitCfg = { loginPerIpPerMinute: 10, loginPerEmailPerMinute: 5, ...authRateLimit };

  const resolveRequestPrincipal = async (request: FastifyRequest): Promise<AuthenticatedPrincipal | null> => {
    if (request.principal) {
      return request.principal;
    }
    if (!request.authContext) {
      return null;
    }
    const liveUser =
      request.authContext.type === 'user' ? await users.getById(request.authContext.userId) : null;
    return authContextToPrincipal(request.authContext, {
      isOwner: liveUser?.isOwner,
      sessionFamilyId: request.userAuthContext?.familyId,
    });
  };

  if (!localMode && (oauthState || authTransactions)) {
    registerOAuthRoutes(app, {
      userAuthService,
      getProviders,
      tenantResolver,
      bootstrapTenantId,
      oauthState,
      authTransactions,
      accountResolver,
      authProviderInstances,
      provisioning,
      getProvisioning: deps.getProvisioning,
      sessions,
      users,
      userIdentities,
      jwtConfig,
      accessTtlSec,
      refreshTtlSec,
      kv,
      securityAudit,
      cookieOpts,
      publicUrl,
      rateLimiter,
      oauthCallbackPerIpPerMinute,
    });
  }

  // ── Admin permission helper ─────────────────────────────────────────────────
  async function requirePermission(
    request: FastifyRequest,
    reply: FastifyReply,
    permission: string,
    options: { requireBrowserOperator?: boolean } = {},
  ): Promise<boolean> {
    const ctx = requireHumanSession(request, reply);
    if (!ctx) {
      return false;
    }

    const decision = await pdp.check(
      { userId: ctx.userId, tenantId: ctx.tenantId, type: 'user' },
      permission,
    );

    if (!decision.allow) {
      await sendAuthError(reply, 403, permission);
      return false;
    }

    if (options.requireBrowserOperator && isUnifiedPdp(pdp)) {
      const principal = await resolveRequestPrincipal(request);
      if (principal) {
        try {
          assertMinimumAssurance(principal, 'browser-operator');
        } catch (err) {
          if (err instanceof GatewayAuthError) {
            await sendGatewayAuthError(request, reply, err);
            return false;
          }
          throw err;
        }
      }
    }

    return true;
  }

  if (!localMode) {
    registerCliAndRecoveryRoutes(app, {
      kv,
      users,
      userIdentities,
      sessions,
      getProviders,
      authTransactions,
      authProviderInstances,
      recoveryTokens,
      securityAudit,
      tenantResolver,
      bootstrapTenantId,
      platformRoot,
      cookieOpts,
      publicUrl,
      accessTtlSec,
      refreshTtlSec,
      jwtConfig,
      rateLimiter,
    });
    registerRegistryAuthorRoutes(app, {
      registryAuthorService,
      rateLimiter,
      tenantResolver,
      bootstrapTenantId,
      publicSignupEnabled,
      isPublicSignupSuspended,
      rateLimit: registryAuthorRateLimit,
    });
  }

  if (isUnifiedPdp(pdp)) {
    registerRbacAdminRoutes(app, {
      localMode,
      docs,
      kv,
      users,
      memberships,
      sessions,
      apiTokens,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      idpGroupMappings,
      rbacPluginCatalog,
      authProviderInstances,
      userIdentities,
      securityAudit,
      pdp,
      getProviders,
      authConfigurationService: deps.authConfigurationService,
      setProviders: deps.setProviders,
      providerDeps: deps.providerDeps,
      platformRoot,
      adapterPackagePolicy,
      catalog,
    });
    if (!localMode && deps.authConfigurationService) {
      registerAuthProvidersAdminRoutes(app, {
        authConfigurationService: deps.authConfigurationService,
        pdp,
        users,
        securityAudit,
        rateLimiter,
      });
    }
  }

  const requireTokenManager = async (
    request: FastifyRequest,
    reply: FastifyReply,
    options: { readonly mutating?: boolean } = {},
  ): Promise<UserAuthContext | null> => {
    if (!localMode) {
      return requireHumanSession(request, reply);
    }
    reply.header('Cache-Control', 'no-store');
    const auth = request.authContext;
    if (
      auth?.source === 'api-token' ||
      auth?.source === 'platform-app' ||
      auth?.source === 'host-runner' ||
      auth?.source === 'proxy-session' ||
      request.principal?.kind === 'pat'
    ) {
      void reply.code(403).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: 'local operator' },
          cause: 'API tokens and machine credentials cannot manage local API tokens.',
          hint: 'Use the verified local Studio session or loopback CLI without KB_API_TOKEN.',
        }),
      });
      return null;
    }
    if (request.principal?.kind !== 'local') {
      void sendAuthError(reply, 403, 'local-operator', 'Local operator session required.');
      return null;
    }
    if (!isVerifiedLocalOperatorRequest(request, options)) {
      void reply.code(403).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: 'local operator provenance' },
          cause: 'Local token management requires a verified same-origin loopback browser session or non-browser loopback CLI.',
          correlationId: String(request.id),
        }),
      });
      return null;
    }
    if (isUnifiedPdp(pdp)) {
      const requiredPerm = options.mutating ? PERMISSIONS.ACCOUNT_WRITE : PERMISSIONS.ACCOUNT_READ;
      const simulated = await pdp.enumerateScopedPermissions(request.principal);
      if (!permissionSetAllows(simulated.permissions, requiredPerm)) {
        void sendAuthError(reply, 403, requiredPerm);
        return null;
      }
    }
    return {
      type: 'user',
      source: 'bearer',
      userId: 'local-admin',
      tenantId: 'local',
      familyId: 'local-operator',
    };
  };

  // ── GET /auth/me ────────────────────────────────────────────────────────────
  app.get('/auth/me', {
    schema: { tags: ['Auth'], summary: 'Get profile for the authenticated caller' },
    config: { authScope: 'self' },
  }, async (request, reply) => {
    const accessMode = localMode ? 'local' : 'secured';
    const principalKind = request.principal?.kind === 'local'
      ? 'local'
      : request.principal?.kind === 'pat' || request.authContext?.source === 'api-token'
        ? 'pat'
        : request.userAuthContext
          ? 'human'
          : 'machine';

    const buildCapabilities = async () => {
      if (principalKind === 'pat') {
        return { manageRoles: false, manageApiTokens: false, manageUsers: false, manageSessions: false };
      }
      if (localMode && request.principal?.kind === 'local') {
        const perms = isUnifiedPdp(pdp)
          ? (await pdp.enumerateScopedPermissions(request.principal)).permissions
          : request.authContext?.permissions ?? [];
        const canManageRoles = permissionSetAllows(perms, PERMISSIONS.IAM_ROLES_MANAGE);
        const canManageApiTokens = permissionSetAllows(perms, PERMISSIONS.ACCOUNT_WRITE);
        return { manageRoles: canManageRoles, manageApiTokens: canManageApiTokens, manageUsers: false, manageSessions: false };
      }
      if (principalKind === 'human') {
        const perms = request.authContext?.permissions ?? [];
        const liveUser = request.userAuthContext
          ? await users.getById(request.userAuthContext.userId)
          : null;
        const isOwner = Boolean(liveUser?.isOwner);
        return {
          manageRoles: permissionSetAllows(perms, PERMISSIONS.IAM_ROLES_MANAGE),
          manageApiTokens: true,
          manageUsers: permissionSetAllows(perms, PERMISSIONS.USERS_READ),
          manageSessions: true,
          viewAuthProviders: isOwner || permissionSetAllows(perms, PERMISSIONS.AUTH_PROVIDERS_READ),
          manageAuthProviders: isOwner && permissionSetAllows(perms, PERMISSIONS.AUTH_PROVIDERS_MANAGE),
          manageIdpMappings: permissionSetAllows(perms, PERMISSIONS.IAM_IDP_MAPPINGS_MANAGE),
        };
      }
      return {
        manageRoles: false,
        manageApiTokens: false,
        manageUsers: false,
        manageSessions: false,
        viewAuthProviders: false,
        manageAuthProviders: false,
        manageIdpMappings: false,
      };
    };

    if (request.userAuthContext) {
      const { userId, tenantId, familyId } = request.userAuthContext;
      const user = await users.getById(userId);
      if (!user) {
        return reply.code(404).send({ error: 'Not found', message: 'User record not found' });
      }
      const family = familyId && sessions ? await sessions.getFamily(familyId) : null;
      const nowMs = Date.now();
      const ownerStepUpUntil =
        typeof family?.ownerStepUpUntil === 'number' && family.ownerStepUpUntil > nowMs
          ? family.ownerStepUpUntil
          : null;
      const hasPassword = deps.credentials
        ? Boolean(await deps.credentials.getCredential(user.userId, 'email-password'))
        : undefined;
      const identities = userIdentities
        ? await userIdentities.listByUser(tenantId, user.userId)
        : [];
      const accountWarnings = identities
        .filter((ident) => ident.conflictStatus === 'email_collision')
        .map((ident) => ({
          code: 'email_collision' as const,
          providerId: ident.providerId,
          identityId: ident.identityId,
          ...(ident.externalEmail ? { externalEmail: ident.externalEmail } : {}),
        }));
      return reply.send({
        userId: user.userId,
        email: user.email || user.username || user.userId,
        ...(user.username ? { username: user.username } : {}),
        ...(user.displayName ? { displayName: user.displayName } : {}),
        tenantId,
        accessMode,
        principalKind,
        isOwner: Boolean(user.isOwner),
        ownerStepUpUntil,
        ...(hasPassword !== undefined ? { hasPassword } : {}),
        ...(accountWarnings.length > 0 ? { accountWarnings } : {}),
        capabilities: await buildCapabilities(),
      });
    }

    const auth = request.authContext;
    if (!auth) {
      return sendAuthError(reply, 401, undefined, 'Not authenticated');
    }
    return reply.send({
      userId: auth.userId,
      namespaceId: auth.namespaceId,
      email: auth.userId,
      tenantId: auth.namespaceId,
      accessMode,
      principalKind,
      capabilities: await buildCapabilities(),
    });
  });

  if (!localMode) {
  // ── GET /auth/providers (`S-398.1`, `S-507.1`, `S-507.15`) ──────────────────
  app.get('/auth/providers', {
    schema: { tags: ['Auth'], summary: 'List public zero-secret descriptors of registered identity providers' },
    config: { authScope: 'public' },
  }, async (request, reply) => {
    const host = typeof request.headers.host === 'string' ? request.headers.host : '';
    const tenantId = tenantResolver.resolve(host) ?? bootstrapTenantId;
    const registry = getProviders();
    const descriptors = registry.listPublicDescriptors({ tenantId });
    const opList = await registry.operationalList();
    const opById = new Map(opList.map((item) => [item.id, item.operational.state]));
    const enriched = descriptors.map((desc) => ({
      ...desc,
      operationalState: opById.get(desc.id) ?? 'indeterminate',
    }));

    const autoRedirectSetting = deps.runtimeAuthConfig?.getSettings(tenantId).autoRedirectSso === true;
    const hasPasswordProvider = enriched.some(
      (d) => d.kind === 'password' || d.id === 'email-password',
    );
    const operationalRedirects = enriched.filter(
      (d) =>
        (d.kind === 'redirect' || (d.flows ?? []).includes('redirect')) &&
        d.operationalState === 'operational',
    );
    const autoRedirectProviderId =
      autoRedirectSetting && !hasPasswordProvider && operationalRedirects.length === 1
        ? operationalRedirects[0]!.id
        : undefined;

    return reply.send({
      providers: enriched,
      ...(autoRedirectProviderId ? { autoRedirectProviderId } : {}),
    });
  });

  // ── POST /auth/invites/inspect & POST /auth/invites/start-sso (`S-507.13`) ──
  app.post<{ Body: { token?: string } }>('/auth/invites/inspect', {
    schema: { tags: ['Auth'], summary: 'Inspect an invite token without exposing it in query parameters' },
    config: { authScope: 'public' },
  }, async (request, reply) => {
    if (rateLimiter) {
      const rl = await rateLimiter.check(`rl:invite:inspect:ip:${request.ip}`, {
        max: 30,
        windowMs: 60_000,
      });
      if (!rl.allowed) {
        reply.header('Retry-After', String(rl.retryAfterSec));
        return reply.code(429).send({ error: 'Too Many Requests', retryAfterSec: rl.retryAfterSec });
      }
    }
    const token = typeof request.body?.token === 'string' ? request.body.token.trim() : '';
    if (!token) {
      return reply.code(422).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_INVALID_INVITE', {
          message: 'Invitation token is required.',
          correlationId: String(request.id),
        }),
      });
    }
    const found = await invites.findByToken(token);
    if (found.kind !== 'ok') {
      return reply.code(422).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_INVALID_INVITE', {
          message: 'Invitation is invalid, expired, or has already been used.',
          correlationId: String(request.id),
        }),
      });
    }
    const invite = found.invite;
    const registry = getProviders();
    const opList = await registry.operationalList();
    const opById = new Map(opList.map((o) => [o.id, o.operational.state]));
    const passwordEnabled = registry.has('email-password');
    const instances = authProviderInstances
      ? await authProviderInstances.listByTenant(invite.tenantId)
      : [];
    const instanceById = new Map(instances.map((i) => [i.providerId, i]));

    const allowedNamespaces =
      invite.allowedProviderNamespaces && invite.allowedProviderNamespaces.length > 0
        ? new Set(invite.allowedProviderNamespaces)
        : null;

    const allowedProviders = registry
      .listPublicDescriptors({ tenantId: invite.tenantId })
      .filter((desc) => {
        if (desc.kind !== 'redirect' && !(desc.flows ?? []).includes('redirect')) {
          return false;
        }
        const inst = instanceById.get(desc.id);
        if (inst && inst.status !== 'active') {
          return false;
        }
        if (allowedNamespaces && (!inst || !allowedNamespaces.has(inst.providerNamespaceId))) {
          return false;
        }
        return true;
      })
      .map((desc) => ({
        id: desc.id,
        label: desc.label ?? desc.id,
        ...(desc.preset ? { preset: desc.preset } : {}),
        kind: desc.kind,
        operationalState: opById.get(desc.id) ?? 'indeterminate',
      }));

    const allowPassword =
      (invite.authMode === 'password' || invite.authMode === 'any') && passwordEnabled;

    return reply.send({
      valid: true,
      authMode: invite.authMode,
      emailHint: invite.email || invite.username || '',
      allowedProviders: invite.authMode === 'password' ? [] : allowedProviders,
      allowPassword,
      expiresAt: invite.expiresAt,
    });
  });

  app.post<{ Body: { token?: string; providerId?: string } }>('/auth/invites/start-sso', {
    schema: { tags: ['Auth'], summary: 'Bind an invite token to a one-time HttpOnly cookie and return SSO start URL' },
    config: { authScope: 'public' },
  }, async (request, reply) => {
    if (rateLimiter) {
      const rl = await rateLimiter.check(`rl:invite:start-sso:ip:${request.ip}`, {
        max: 20,
        windowMs: 60_000,
      });
      if (!rl.allowed) {
        reply.header('Retry-After', String(rl.retryAfterSec));
        return reply.code(429).send({ error: 'Too Many Requests', retryAfterSec: rl.retryAfterSec });
      }
    }
    const token = typeof request.body?.token === 'string' ? request.body.token.trim() : '';
    const providerId =
      typeof request.body?.providerId === 'string' ? request.body.providerId.trim() : '';
    if (!token || !providerId) {
      return reply.code(422).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_INVALID_INVITE', {
          message: 'Invitation token and providerId are required.',
          correlationId: String(request.id),
        }),
      });
    }
    const found = await invites.findByToken(token);
    if (found.kind !== 'ok') {
      return reply.code(422).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_INVALID_INVITE', {
          message: 'Invitation is invalid, expired, or has already been used.',
          correlationId: String(request.id),
        }),
      });
    }
    const invite = found.invite;
    const registry = getProviders();
    const adapter = registry.getAdapter(providerId);
    const inst = authProviderInstances
      ? await authProviderInstances.getByProviderId(invite.tenantId, providerId)
      : null;
    const activeExternalNamespaces = new Set<string>(
      authProviderInstances
        ? (await authProviderInstances.listByTenant(invite.tenantId))
            .filter((i) => i.status === 'active')
            .map((i) => i.providerNamespaceId)
        : inst
          ? [inst.providerNamespaceId]
          : [],
    );

    if (!adapter || !adapter.supportsRedirect || !inst || inst.status !== 'active') {
      if (securityAudit) {
        await securityAudit.append({
          tenantId: invite.tenantId,
          action: 'auth.invite.provider_not_allowed',
          targetId: invite.inviteId,
          outcome: 'deny',
          code: 'KB_AUTH_INVALID_INVITE',
          details: { providerId, reason: 'provider_unavailable' },
        });
      }
      return reply.code(422).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_INVALID_INVITE', {
          message: 'Selected SSO provider is unavailable for this invitation.',
          correlationId: String(request.id),
        }),
      });
    }

    try {
      assertInviteEligibleForMode(invite, 'sso', {
        passwordEnabled: registry.has('email-password'),
        providerNamespaceId: inst.providerNamespaceId,
        activeExternalProviderNamespaces: activeExternalNamespaces,
      });
    } catch (err) {
      if (securityAudit) {
        await securityAudit.append({
          tenantId: invite.tenantId,
          action: 'auth.invite.provider_not_allowed',
          targetId: invite.inviteId,
          outcome: 'deny',
          code: 'KB_AUTH_INVALID_INVITE',
          details: { providerId, providerNamespaceId: inst.providerNamespaceId },
        });
      }
      if (err instanceof GatewayAuthError) {
        return reply.code(422).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_INVALID_INVITE', {
            message: err.message,
            correlationId: String(request.id),
          }),
        });
      }
      throw err;
    }

    if (!kv) {
      return reply.code(503).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_CONFIG_SYNC_FAILED', {
          message: 'Invite SSO transaction store is unavailable.',
          correlationId: String(request.id),
        }),
      });
    }

    const cookieId = randomBytes(24).toString('base64url');
    const record: InviteTxRecord = {
      tenantId: invite.tenantId,
      inviteToken: token,
      providerId,
      expiresAt: Date.now() + INVITE_TX_TTL_MS,
    };
    await kv.set(`${INVITE_TX_KV_PREFIX}${cookieId}`, record, { ttlMs: INVITE_TX_TTL_MS });
    reply.setCookie(INVITE_TX_COOKIE_NAME, cookieId, {
      path: AUTH_TX_COOKIE_PATH,
      httpOnly: true,
      sameSite: 'lax',
      secure: cookieOpts.cookieSecure,
      maxAge: Math.floor(INVITE_TX_TTL_MS / 1000),
    });
    return reply.send({
      redirectUrl: `/api/auth/oauth/${encodeURIComponent(providerId)}/start`,
    });
  });

  // ── Login bcrypt burst guard & schema-driven credential authentication (`S-398.2`, `S-398.16`, `S-398.17`) ──
  const inFlightByIp = new Map<string, number>();
  const inFlightBySubject = new Map<string, number>();
  const MAX_CONCURRENT_LOGIN_PER_IP = Math.max(2, Math.min(authRateLimitCfg.loginPerIpPerMinute, 10));
  const MAX_CONCURRENT_LOGIN_PER_EMAIL = Math.max(
    1,
    Math.min(authRateLimitCfg.loginPerEmailPerMinute, 5),
  );

  async function withLoginConcurrencyGuard<T>(
    reply: FastifyReply,
    ip: string,
    subjectNorm: string,
    fn: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    const ipCount = (inFlightByIp.get(ip) ?? 0) + 1;
    const emailCount = (inFlightBySubject.get(subjectNorm) ?? 0) + 1;
    if (ipCount > MAX_CONCURRENT_LOGIN_PER_IP || emailCount > MAX_CONCURRENT_LOGIN_PER_EMAIL) {
      reply.header('Retry-After', '1');
      void reply.code(429).send({
        error: 'Too Many Requests',
        message: 'Too many concurrent login attempts',
        retryAfterSec: 1,
      });
      return { ok: false };
    }
    inFlightByIp.set(ip, ipCount);
    inFlightBySubject.set(subjectNorm, emailCount);
    try {
      return { ok: true, value: await fn() };
    } finally {
      const nextIp = (inFlightByIp.get(ip) ?? 1) - 1;
      if (nextIp <= 0) {
        inFlightByIp.delete(ip);
      } else {
        inFlightByIp.set(ip, nextIp);
      }
      const nextEmail = (inFlightBySubject.get(subjectNorm) ?? 1) - 1;
      if (nextEmail <= 0) {
        inFlightBySubject.delete(subjectNorm);
      } else {
        inFlightBySubject.set(subjectNorm, nextEmail);
      }
    }
  }

  const executeDirectLogin = async (
    request: FastifyRequest,
    reply: FastifyReply,
    surface: 'browser' | 'cli',
  ) => {
    const rawBody = request.body;
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return reply.code(400).send({ error: 'Bad Request', message: 'Request body must be a JSON object' });
    }
    const body = rawBody as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (!ALLOWED_LOGIN_BODY_KEYS.has(key)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: key },
            message: `Unknown login request field "${key}".`,
            correlationId: String(request.id),
          }),
        });
      }
    }

    const effectiveProviderId =
      typeof body.providerId === 'string' && body.providerId.trim() !== ''
        ? body.providerId.trim()
        : 'email-password';
    const bodyTenantId = typeof body.tenantId === 'string' ? body.tenantId : undefined;
    const hasCredentialsObj = body.credentials !== undefined;

    const adapter = getProviders().getAdapter(effectiveProviderId);

    // Legacy missing-field validation when `credentials` object is omitted
    if (!hasCredentialsObj) {
      if (typeof body.email !== 'string' || !body.email) {
        return reply.code(400).send({ error: 'Bad Request', message: 'email is required' });
      }
      if (typeof body.password !== 'string' || !body.password) {
        return reply.code(400).send({ error: 'Bad Request', message: 'password is required' });
      }
    }

    const rawCreds = hasCredentialsObj
      ? body.credentials
      : { email: body.email, password: body.password };

    let validatedCreds: Record<string, string>;
    try {
      const schemaFields = adapter?.fields ?? LEGACY_PASSWORD_FIELDS;
      validatedCreds = validateCredentialsAgainstSchema(schemaFields, rawCreds);
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }

    const host = typeof request.headers.host === 'string' ? request.headers.host : '';
    const hostTenant = tenantResolver.resolve(host);
    const tenantId = hostTenant ?? bodyTenantId ?? bootstrapTenantId;

    const subjectKey = (
      validatedCreds.email ??
      validatedCreds.username ??
      validatedCreds.uid ??
      effectiveProviderId
    )
      .toLowerCase()
      .trim();

    if (rateLimiter) {
      if (!(await peekLoginRateLimit(reply, request.ip, subjectKey, rateLimiter, authRateLimitCfg))) {
        return;
      }
    }

    const onFailedAttempt = async () => {
      if (securityAudit) {
        try {
          await securityAudit.append({
            tenantId,
            action: 'auth.login',
            actorType: 'anonymous',
            outcome: 'deny',
            code: 'KB_AUTH_INVALID_CREDENTIALS',
            requestId: String(request.id),
          });
        } catch (auditErr) {
          request.log.warn(
            { err: auditErr instanceof Error ? auditErr.message : String(auditErr) },
            'Failed to persist denied auth.login audit event',
          );
        }
      }
      if (rateLimiter) {
        if (
          !(await recordLoginFailure(reply, request.ip, subjectKey, rateLimiter, authRateLimitCfg))
        ) {
          return;
        }
      }
      return sendAuthError(reply, 401, undefined, undefined, 'KB_AUTH_INVALID_CREDENTIALS');
    };

    if (!adapter || !adapter.supportsCredentials) {
      return onFailedAttempt();
    }

    const useExternalAccountResolver =
      Boolean(accountResolver) && effectiveProviderId !== 'email-password';

    if (useExternalAccountResolver && accountResolver) {
      try {
        const guarded = await withLoginConcurrencyGuard(reply, request.ip, subjectKey, () =>
          adapter.authenticateCredentials(validatedCreds, {
            tenantId,
            request: {
              tenantId,
              remoteAddress: request.raw.socket?.remoteAddress,
              method: request.method,
              url: request.url,
              headers: request.headers,
            },
          }),
        );
        if (!guarded.ok) {
          return;
        }
        const verified = guarded.value;
        if (!verified.ok) {
          return onFailedAttempt();
        }

        const inst = authProviderInstances
          ? await authProviderInstances.getByProviderId(tenantId, effectiveProviderId)
          : null;
        const providerNamespaceId =
          inst?.providerNamespaceId ?? `${tenantId}:${effectiveProviderId}`;

        const resolved = await accountResolver.resolve({
          tenantId,
          providerId: effectiveProviderId,
          providerNamespaceId,
          identity: verified.identity,
          provisioning: deps.getProvisioning?.(tenantId) ?? provisioning,
        });

        const sess = await sessions.createSession({
          userId: resolved.user.userId,
          tenantId,
          surface,
          deviceCtx: {
            ip: request.ip,
            userAgent: request.headers['user-agent'] as string | undefined,
          },
        });
        const signedAccess = await signUserAccessToken(
          {
            userId: resolved.user.userId,
            tenantId,
            familyId: sess.familyId,
            ttlSec: accessTtlSec,
            surface,
          },
          jwtConfig,
        );
        const signedRefresh = await signUserRefreshToken(
          {
            userId: resolved.user.userId,
            tenantId,
            familyId: sess.familyId,
            ttlSec: refreshTtlSec,
            jti: sess.refreshJti,
          },
          jwtConfig,
        );

        if (securityAudit) {
          await securityAudit.append({
            tenantId,
            action: 'auth.login',
            actorId: resolved.user.userId,
            actorType: 'user',
            actorLabel: resolved.user.displayName || resolved.user.email || resolved.user.userId,
            outcome: 'allow',
            requestId: String(request.id),
            details: { providerId: effectiveProviderId, surface },
          });
        }

        if (surface === 'cli') {
          return reply.send({
            accessToken: signedAccess.token,
            refreshToken: signedRefresh,
            expiresIn: accessTtlSec,
            tenantId,
          });
        }

        setSessionCookies(
          reply,
          {
            accessToken: signedAccess.token,
            accessTtlSec,
            refreshToken: signedRefresh,
            refreshTtlSec,
            csrfToken: issueCsrfToken(),
          },
          cookieOpts,
        );
        return reply.send({ ok: true });
      } catch (err) {
        if (err instanceof AuthError || err instanceof GatewayAuthError) {
          if (err instanceof GatewayAuthError && err.code === 'KB_AUTH_IDENTITY_CONFLICT') {
            return sendGatewayAuthError(request, reply, err);
          }
          return onFailedAttempt();
        }
        throw err;
      }
    }

    try {
      const guarded = await withLoginConcurrencyGuard(reply, request.ip, subjectKey, () =>
        adapter.authenticateCredentials(validatedCreds, {
          tenantId,
          request: {
            tenantId,
            remoteAddress: request.raw.socket?.remoteAddress,
            method: request.method,
            url: request.url,
            headers: request.headers,
          },
        }),
      );
      if (!guarded.ok) {
        return;
      }
      const verified = guarded.value;
      if (!verified.ok) {
        return onFailedAttempt();
      }
      const user = verified.identity.email
        ? await users.findByEmailTenant(canonicalizeEmail(verified.identity.email), tenantId)
        : verified.identity.externalId
          ? await users.getById(verified.identity.externalId)
          : null;
      if (!user || user.tenantId !== tenantId || user.status !== 'active') {
        return onFailedAttempt();
      }

      const sess = await sessions.createSession({
        userId: user.userId,
        tenantId,
        surface,
        deviceCtx: {
          ip: request.ip,
          userAgent: request.headers['user-agent'] as string | undefined,
        },
      });
      const signedAccess = await signUserAccessToken(
        {
          userId: user.userId,
          tenantId,
          familyId: sess.familyId,
          ttlSec: accessTtlSec,
          surface,
        },
        jwtConfig,
      );
      const signedRefresh = await signUserRefreshToken(
        {
          userId: user.userId,
          tenantId,
          familyId: sess.familyId,
          ttlSec: refreshTtlSec,
          jti: sess.refreshJti,
        },
        jwtConfig,
      );

      if (securityAudit) {
        try {
          await securityAudit.append({
            tenantId,
            action: 'auth.login',
            actorId: user.userId,
            actorType: 'user',
            actorLabel: user.displayName || user.email || user.userId,
            outcome: 'allow',
            requestId: String(request.id),
            details: { providerId: effectiveProviderId, surface },
          });
        } catch (auditErr) {
          request.log.warn(
            { event: 'gateway.audit.write_failed', action: 'auth.login', err: auditErr instanceof Error ? auditErr.message : String(auditErr) },
            'Failed to persist auth.login audit record',
          );
        }
      }

      if (surface === 'cli') {
        return reply.send({
          accessToken: signedAccess.token,
          refreshToken: signedRefresh,
          expiresIn: accessTtlSec,
          tenantId,
        });
      }

      setSessionCookies(
        reply,
        {
          accessToken: signedAccess.token,
          accessTtlSec,
          refreshToken: signedRefresh,
          refreshTtlSec,
          csrfToken: issueCsrfToken(),
        },
        cookieOpts,
      );
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof AuthError || err instanceof GatewayAuthError) {
        return onFailedAttempt();
      }
      throw err;
    }
  };

  // ── POST /auth/login ────────────────────────────────────────────────────────
  app.post('/auth/login', {
    schema: { tags: ['Auth'], summary: 'Login with provider credentials (sets SameSite=Strict session cookies)' },
    config: { authScope: 'public' },
  }, async (request, reply) => executeDirectLogin(request, reply, 'browser'));

  // ── POST /auth/login/cli ────────────────────────────────────────────────────
  app.post('/auth/login/cli', {
    schema: { tags: ['Auth'], summary: 'Login with provider credentials (CLI: returns tokens in body)' },
    config: { authScope: 'public' },
  }, async (request, reply) => executeDirectLogin(request, reply, 'cli'));

  // ── POST /auth/refresh/cli ──────────────────────────────────────────────────
  app.post<{ Body: { refreshToken?: string } }>('/auth/refresh/cli', {
    schema: { tags: ['Auth'], summary: 'Refresh a CLI session token pair' },
    config: { authScope: 'public' },
  }, async (request, reply) => {
    const { refreshToken } = request.body ?? {};
    if (typeof refreshToken !== 'string' || !refreshToken) {
      return reply.code(400).send({ error: 'Bad Request', message: 'refreshToken is required' });
    }

    try {
      const result = await userAuthService.refresh(refreshToken);
      const family = await sessions.getFamily(result.familyId);
      const surface = family?.surface ?? 'cli';
      const reSigned = await signUserAccessToken(
        {
          userId: result.user.userId,
          tenantId: result.user.tenantId,
          familyId: result.familyId,
          ttlSec: accessTtlSec,
          surface,
        },
        jwtConfig,
      );
      return reply.send({
        accessToken: reSigned.token,
        refreshToken: result.refresh.token,
        expiresIn: accessTtlSec,
      });
    } catch (err) {
      if (err instanceof AuthError) {
        const reason =
          err.reason === 'expired' ||
          err.reason === 'revoked' ||
          err.reason === 'inactive' ||
          err.reason === 'unknown-issuer'
            ? err.reason
            : 'invalid';
        request.log.warn(
          { event: 'gateway.auth.rejected', requestId: String(request.id), reason },
          'Gateway authentication rejected',
        );
        return reply.code(401).send({
          ok: false,
          error: authRejectionEnvelope(reason, gatewayRequestUrl(request), String(request.id)),
        });
      }
      throw err;
    }
  });

  // ── POST /auth/logout (`S-398.15`) ──────────────────────────────────────────
  app.post('/auth/logout', {
    schema: { tags: ['Auth'], summary: 'Logout and clear session cookies' },
    config: { authScope: 'self' },
  }, async (request, reply) => {
    if (request.authContext?.source === 'proxy-session' || request.userAuthContext?.source === 'proxy') {
      clearSessionCookies(reply, cookieOpts);
      const ns = request.authContext?.tokenId ?? '';
      const requestAdapters = getProviders().listRequestAdapters();
      const matched =
        requestAdapters.find((a) => ns.endsWith(`:${a.id}`)) ?? requestAdapters[0];
      if (matched) {
        const outcome = resolveProxyLogoutOutcome(matched);
        if (outcome.mode === 'redirect-upstream') {
          return reply.send({
            ok: true,
            proxyManaged: true,
            upstreamLogoutUrl: outcome.redirectUrl,
          });
        }
        return reply.send({ ok: true, proxyManaged: true, message: outcome.message });
      }
      return reply.send({ ok: true, proxyManaged: true });
    }

    const ctx = requireUser(request, reply);
    if (!ctx) {
      return;
    }
    if (!checkCsrf(request, reply)) {
      return;
    }

    const refreshCookie = getCookies(request)[COOKIE_REFRESH];
    let logoutRevoked = true;
    if (refreshCookie) {
      await userAuthService.logout(refreshCookie).catch(() => {
        logoutRevoked = false;
      });
    }

    if (securityAudit) {
      try {
        const liveUser = await users.getById(ctx.userId).catch(() => null);
        await securityAudit.append({
          tenantId: ctx.tenantId,
          action: 'auth.logout',
          actorId: ctx.userId,
          actorType: 'user',
          actorLabel: liveUser?.displayName || liveUser?.email || ctx.userId,
          outcome: logoutRevoked ? 'allow' : 'info',
          terminalOutcome: logoutRevoked ? 'success' : 'failure',
          requestId: String(request.id),
          ...(logoutRevoked ? {} : { details: { revocationSucceeded: false } }),
        });
      } catch (auditErr) {
        request.log.warn(
          { event: 'gateway.audit.write_failed', action: 'auth.logout', err: auditErr instanceof Error ? auditErr.message : String(auditErr) },
          'Failed to persist auth.logout audit record',
        );
      }
    }

    clearSessionCookies(reply, cookieOpts);
    return reply.send({ ok: true });
  });
  }

  // ── GET /auth/permissions (`S-401.2`, `S-401.3`, `S-401.8`) ─────────────────
  app.get<{ Querystring: { projectId?: string } }>('/auth/permissions', {
    schema: { tags: ['Auth'], summary: 'List scoped effective permissions for the authenticated caller' },
    config: { authScope: 'self' },
  }, async (request, reply) => {
    const projectId =
      typeof request.query?.projectId === 'string' && request.query.projectId.trim() !== ''
        ? request.query.projectId.trim()
        : undefined;

    if (isUnifiedPdp(pdp)) {
      const principal = await resolveRequestPrincipal(request);
      if (!principal) {
        return sendAuthError(reply, 401, undefined, 'No active session');
      }
      const scoped = await pdp.enumerateScopedPermissions(
        principal,
        projectId ? { projectId } : undefined,
      );
      return reply.send({
        permissions: scoped.permissions,
        policyRevision: scoped.policyRevision,
        ...(scoped.authorityValidUntil !== undefined
          ? { authorityValidUntil: scoped.authorityValidUntil }
          : {}),
      });
    }

    if (request.userAuthContext) {
      const ctx = request.userAuthContext;
      const permissions = await pdp.enumeratePermissions({
        userId: ctx.userId,
        tenantId: ctx.tenantId,
        type: 'user',
      });
      return reply.send({ permissions });
    }

    const auth = request.authContext;
    if (!auth) {
      return sendAuthError(reply, 401, undefined, 'No active session');
    }
    return reply.send({ permissions: auth.permissions });
  });

  if (!localMode) {
  // ── POST /auth/activate ─────────────────────────────────────────────────────
  app.post<{ Body: { token?: string; password?: string } }>('/auth/activate', {
    schema: { tags: ['Auth'], summary: 'Activate invite and create account (auto-login)' },
    config: { authScope: 'public' },
  }, async (request, reply) => {
    const { token, password } = request.body ?? {};
    if (typeof token !== 'string' || !token) {
      return reply.code(400).send({ error: 'Bad Request', message: 'token is required' });
    }
    if (typeof password !== 'string' || !password) {
      return reply.code(400).send({ error: 'Bad Request', message: 'password is required' });
    }

    try {
      const result = await userAuthService.activate({
        activationToken: token,
        password,
        deviceCtx: {
          ip: request.ip,
          userAgent: request.headers['user-agent'] as string | undefined,
        },
      });
      const reSigned = await signUserAccessToken(
        {
          userId: result.user.userId,
          tenantId: result.user.tenantId,
          familyId: result.familyId,
          ttlSec: accessTtlSec,
          surface: 'browser',
        },
        jwtConfig,
      );

      setSessionCookies(
        reply,
        {
          accessToken: reSigned.token,
          accessTtlSec,
          refreshToken: result.refresh.token,
          refreshTtlSec: refreshTtl(result),
          csrfToken: result.csrf,
        },
        cookieOpts,
      );

      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof AuthError) {
        const code = err.code;
        if (code === 'unknown_invite' || code === 'KB_AUTH_INVALID_INVITE') {
          return sendAuthError(reply, 422, undefined, undefined, 'KB_AUTH_INVALID_INVITE');
        }
        if (code === 'weak_password') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              message: err.reason ?? err.message,
              hint: 'Choose a password that meets the configured password policy, then submit again.',
            }),
          });
        }
        return reply.code(400).send({ error: 'Bad Request', message: err.message });
      }
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }
  });

  // ── POST /auth/password/change ──────────────────────────────────────────────
  app.post<{ Body: { currentPassword?: string; newPassword?: string } }>(
    '/auth/password/change',
    {
      schema: { tags: ['Auth'], summary: 'Change password (revokes all other sessions)' },
      config: { authScope: 'self' },
    },
    async (request, reply) => {
      const ctx = requireHumanSession(request, reply);
      if (!ctx) {
        return;
      }
      if (!checkCsrf(request, reply)) {
        return;
      }

      const { currentPassword, newPassword } = request.body ?? {};
      if (!currentPassword || !newPassword) {
        return reply.code(400).send({
          error: 'Bad Request',
          message: 'currentPassword and newPassword are required',
        });
      }

      try {
        await userAuthService.changePassword({
          userId: ctx.userId,
          currentFamilyId: ctx.familyId,
          currentPassword,
          newPassword,
        });
        return reply.send({ ok: true });
      } catch (err) {
        if (err instanceof AuthError) {
          const code = err.code;
          if (code === 'invalid_current_password') {
            return sendAuthError(reply, 400, undefined, undefined, 'KB_AUTH_INVALID_CURRENT_PASSWORD');
          }
          if (code === 'weak_password') {
            return reply.code(400).send({ error: 'Bad Request', message: err.message });
          }
        }
        throw err;
      }
    },
  );

  // ── GET /auth/sessions ──────────────────────────────────────────────────────
  app.get('/auth/sessions', {
    schema: { tags: ['Auth'], summary: 'List active sessions for the authenticated user' },
    config: { authScope: 'self' },
  }, async (request, reply) => {
    const ctx = requireHumanSession(request, reply);
    if (!ctx) {
      return;
    }

    const families = await sessions.listFamiliesByUser(ctx.userId);
    return reply.send({
      sessions: families.map((f) => ({
        familyId: f.familyId,
        createdAt: f.createdAt,
        lastUsedAt: f.lastUsedAt,
        userAgent: f.userAgent,
        ipFirst: f.ipFirst,
        isCurrent: f.familyId === ctx.familyId,
      })),
    });
  });

  // ── POST /auth/sessions/revoke-all ──────────────────────────────────────────
  app.post('/auth/sessions/revoke-all', {
    schema: { tags: ['Auth'], summary: 'Revoke all sessions except the current one' },
    config: { authScope: 'self' },
  }, async (request, reply) => {
    const ctx = requireHumanSession(request, reply);
    if (!ctx) {
      return;
    }
    if (!checkCsrf(request, reply)) {
      return;
    }

    await sessions.revokeAllUserSessionsExcept(ctx.userId, ctx.familyId);
    return reply.send({ ok: true });
  });

  // ── POST /auth/sessions/:fam/revoke ─────────────────────────────────────────
  app.post<{ Params: { fam: string } }>('/auth/sessions/:fam/revoke', {
    schema: { tags: ['Auth'], summary: 'Revoke a specific session family' },
    config: { authScope: 'self' },
  }, async (request, reply) => {
    const ctx = requireHumanSession(request, reply);
    if (!ctx) {
      return;
    }
    if (!checkCsrf(request, reply)) {
      return;
    }

    const { fam } = request.params;
    const ownFamilies = await sessions.listFamiliesByUser(ctx.userId);
    if (!ownFamilies.some((f) => f.familyId === fam)) {
      return reply.code(404).send({ error: 'Not found', message: 'Session not found' });
    }

    await sessions.revokeFamily(fam);
    return reply.send({ ok: true });
  });

  app.post<{ Params: { id: string } }>('/auth/users/:id/password-reset-link', {
    schema: { tags: ['Auth'], summary: 'Create a one-time password reset link for a tenant user (admin only)' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    if (
      !(await requirePermission(request, reply, PERMISSIONS.USERS_WRITE, {
        requireBrowserOperator: true,
      }))
    ) {
      return reply;
    }
    if (!checkCsrf(request, reply)) {
      return;
    }
    const ctx = request.userAuthContext!;
    const target = await users.getById(request.params.id);
    if (!target || target.tenantId !== ctx.tenantId) {
      return reply.code(404).send({ error: 'Not found', message: 'User not found' });
    }

    const principal = await resolveRequestPrincipal(request);
    if (principal) {
      try {
        await assertOwnerMutationAllowed(principal, target, 'password-reset-link', {
          audit: securityAudit,
          users,
        });
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return sendGatewayAuthError(request, reply, err);
        }
        throw err;
      }
    }

    const reset = await userAuthService.issuePasswordReset({
      userId: target.userId,
      tenantId: target.tenantId,
      createdBy: ctx.userId,
      ttlMs: 24 * 60 * 60 * 1000,
    });
    await authAudit.record({
      action: 'user.password_reset_link_created',
      actorUserId: ctx.userId,
      targetUserId: target.userId,
      tenantId: ctx.tenantId,
    });
    const baseOrigin = resolveAuthBaseOrigin(request, cookieOpts.cookieSecure, publicUrl);
    return reply.code(201).send({
      resetUrl: `${baseOrigin}/reset-password/${encodeURIComponent(reset.token)}`,
      expiresAt: reset.expiresAt,
    });
  });

  app.post<{ Body: { token?: string; newPassword?: string } }>('/auth/password/reset', {
    schema: { tags: ['Auth'], summary: 'Set a new password using an admin reset link' },
    config: { authScope: 'public' },
  }, async (request, reply) => {
    const { token, newPassword } = request.body ?? {};
    if (typeof token !== 'string' || !token || typeof newPassword !== 'string' || !newPassword) {
      return reply.code(400).send({ error: 'Bad Request', message: 'token and newPassword are required' });
    }
    try {
      await userAuthService.completePasswordReset({ token, newPassword });
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof AuthError && err.code === 'KB_AUTH_INVALID_PASSWORD_RESET') {
        return sendAuthError(reply, 400, undefined, undefined, 'KB_AUTH_INVALID_PASSWORD_RESET');
      }
      if (err instanceof AuthError && err.code === 'weak_password') {
        return reply.code(400).send({ error: 'weak_password', message: err.message });
      }
      throw err;
    }
  });
  }

  // ── Scoped Personal API Tokens (`GET|POST /auth/tokens`, `S-103.9–S-103.11`, `S-401.6`, `S-401.8`) ──
  const tokenRealm = localMode ? 'local' : 'secured';

  app.get('/auth/tokens', { config: { authScope: 'self' } }, async (request, reply) => {
    const ctx = await requireTokenManager(request, reply);
    if (!ctx) {
      return;
    }
    const tokens = await apiTokens.listByUser(ctx.userId, { tenantId: ctx.tenantId, realm: tokenRealm });
    return reply.send({ tokens });
  });

  app.get<{ Querystring: { projectId?: string } }>('/auth/token-profiles', { config: { authScope: 'self' } }, async (request, reply) => {
    const ctx = await requireTokenManager(request, reply);
    if (!ctx) {
      return;
    }
    const rawProjectId = typeof request.query?.projectId === 'string' ? request.query.projectId.trim() : '';
    if (rawProjectId && !isValidProjectId(rawProjectId)) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'projectId' },
          message: 'projectId must be a valid project identifier.',
          correlationId: String(request.id),
        }),
      });
    }
    const principal = await resolveRequestPrincipal(request);
    const callerPermissions = isUnifiedPdp(pdp) && principal
      ? (await pdp.enumerateScopedPermissions(
          principal,
          rawProjectId ? { projectId: rawProjectId } : undefined,
        )).permissions
      : undefined;
    const snap = rbacPluginCatalog ? await rbacPluginCatalog.getCatalog(ctx.tenantId) : undefined;
    const activeCatalogIds = snap ? new Set(snap.allPermissionIds) : undefined;
    const roleProfiles: Array<{
      id: string;
      roleId: string;
      slug: string;
      title: string;
      scope: string;
      permissions: string[];
    }> = [];
    if (roles) {
      const tenantRoles = await roles.listRoles(ctx.tenantId);
      for (const role of tenantRoles) {
        if (!role.permissions.includes(WILDCARD_PERMISSION)) {
          const permissions = activeCatalogIds
            ? role.permissions.filter((perm) => activeCatalogIds.has(perm))
            : [...role.permissions];
          if (
            callerPermissions
            && (rawProjectId || role.scope === 'organization')
            && !permissions.every((perm) => permissionSetAllows(callerPermissions, perm))
          ) {
            continue;
          }
          roleProfiles.push({
            id: `role:${role.roleId}`,
            roleId: role.roleId,
            slug: role.slug,
            title: role.title,
            scope: role.scope,
            permissions,
          });
        }
      }
    }
    const catalog = snap
      ? {
          platformPermissions: snap.platformPermissions.filter(
            (entry) => !callerPermissions || permissionSetAllows(callerPermissions, entry.id),
          ),
          plugins: snap.plugins.flatMap((plugin) => {
            const accessAllowed = !callerPermissions || permissionSetAllows(callerPermissions, plugin.accessPermission.id);
            const capabilities = plugin.capabilities
              .filter((cap) => !callerPermissions || permissionSetAllows(callerPermissions, cap.id))
              .map((cap) => ({
                ...cap,
                permissionId: cap.id,
              }));
            if (!accessAllowed && capabilities.length === 0) {
              return [];
            }
            return [{
              pluginId: plugin.pluginId,
              ...(plugin.version ? { version: plugin.version } : {}),
              ...(accessAllowed
                ? {
                    accessPermissionId: plugin.accessPermission.id,
                    accessPermission: plugin.accessPermission,
                  }
                : {}),
              capabilities,
            }];
          }),
        }
      : undefined;
    return reply.send({
      profiles: BUILTIN_ACCESS_PROFILES.map((profile) => ({
        id: profile.id,
        label: profile.label,
        description: profile.description,
        permissions: profile.permissions === null ? null : [...profile.permissions],
      })),
      roles: roleProfiles,
      ...(catalog ? { catalog } : {}),
    });
  });

  app.post<{
    Body: {
      name?: string;
      expiresInDays?: number;
      allowedProjectIds?: string[] | null;
      allowedPermissions?: string[] | null;
      profile?: string | null;
      purpose?: TokenPurpose;
      delivery?: 'builtin-mcp';
    };
  }>('/auth/tokens', { config: { authScope: 'self' } }, async (request, reply) => {
    const ctx = await requireTokenManager(request, reply, { mutating: true });
    if (!ctx) {
      return;
    }
    if (!localMode && !checkCsrf(request, reply)) {
      return;
    }
    const rawBody = request.body;
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          message: 'Request body must be a JSON object.',
          correlationId: String(request.id),
        }),
      });
    }
    const allowedKeys = new Set([
      'name',
      'expiresInDays',
      'allowedProjectIds',
      'allowedPermissions',
      'profile',
      'purpose',
      'delivery',
    ]);
    for (const key of Object.keys(rawBody)) {
      if (!allowedKeys.has(key)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: key },
            message: `Unknown field "${key}" in token creation request.`,
            correlationId: String(request.id),
          }),
        });
      }
    }

    const name = typeof rawBody.name === 'string' ? rawBody.name.trim() : '';
    if (!name || name.length > 80) {
      return reply.code(400).send({
        error: 'Bad Request',
        message: 'name is required and must be at most 80 characters',
      });
    }
    const expiresInDays = rawBody.expiresInDays;
    if (
      expiresInDays !== undefined &&
      (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365)
    ) {
      return reply.code(400).send({
        error: 'Bad Request',
        message: 'expiresInDays must be an integer from 1 to 365',
      });
    }

    let purpose: TokenPurpose | undefined;
    if (rawBody.purpose !== undefined) {
      if (!isValidTokenPurpose(rawBody.purpose)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'purpose' },
            message: 'purpose must be one of: ci, mcp, agent, cli.',
            correlationId: String(request.id),
          }),
        });
      }
      purpose = rawBody.purpose;
    }

    const rawProjects = rawBody.allowedProjectIds;
    let allowedProjectIds: string[] | null | undefined;
    if (rawProjects !== undefined && rawProjects !== null) {
      if (
        !Array.isArray(rawProjects) ||
        rawProjects.some(
          (pid) => typeof pid !== 'string' || !pid.trim() || !isValidProjectId(pid.trim()),
        )
      ) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'allowedProjectIds' },
            message: 'allowedProjectIds must be an array of valid project IDs.',
            correlationId: String(request.id),
          }),
        });
      }
      allowedProjectIds = [...new Set(rawProjects.map((pid) => pid.trim()))];
    } else if (rawProjects === null) {
      allowedProjectIds = null;
    }

    const activeCatalogIds = rbacPluginCatalog
      ? new Set((await rbacPluginCatalog.getCatalog(ctx.tenantId)).allPermissionIds)
      : undefined;
    const resolvedPerms = await resolveTokenPermissionsInput({
      profile: rawBody.profile,
      allowedPermissions: rawBody.allowedPermissions,
      resolveRolePermissions: roles
        ? async (roleId) => {
            const role = await roles.getRole(ctx.tenantId, roleId);
            if (!role) {
              return null;
            }
            if (role.permissions.includes(WILDCARD_PERMISSION)) {
              return role.permissions;
            }
            return activeCatalogIds
              ? role.permissions.filter((perm) => activeCatalogIds.has(perm))
              : role.permissions;
          }
        : undefined,
    });
    if (!resolvedPerms.ok) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: resolvedPerms.field },
          message: resolvedPerms.message,
          correlationId: String(request.id),
        }),
      });
    }
    const { allowedPermissions, profileId } = resolvedPerms;
    const bind = rawBody.delivery === 'builtin-mcp' ? deps.bindBuiltinMcp : undefined;
    if (rawBody.delivery !== undefined && (
      !localMode || !bind || purpose !== 'mcp' || allowedProjectIds?.length !== 1 ||
      !allowedPermissions?.length || allowedPermissions.includes(WILDCARD_PERMISSION) ||
      expiresInDays === undefined || expiresInDays > 30
    )) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'delivery' },
          message: 'Built-in MCP requires a local project, explicit permissions and expiry within 30 days.',
        }),
      });
    }

    // Authoritative ceiling & project verification for EVERY issuance (`profile: 'all'`, `role:<id>`, explicit perms).
    if (!isUnifiedPdp(pdp)) {
      return reply.code(403).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          message: 'Cannot verify PAT permission ceiling because unified PDP is unavailable.',
          correlationId: String(request.id),
        }),
      });
    }
    const principal = await resolveRequestPrincipal(request);
    if (!principal) {
      return reply.code(403).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          message: 'Cannot verify PAT permission ceiling without a resolved principal.',
          correlationId: String(request.id),
        }),
      });
    }
    if (allowedProjectIds && allowedProjectIds.length > 0 && deps.projectExists) {
      for (const projectId of allowedProjectIds) {
        const exists = await deps.projectExists(ctx.tenantId, projectId);
        if (!exists) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'allowedProjectIds' },
              message: `Unknown project ID "${projectId}".`,
              correlationId: String(request.id),
            }),
          });
        }
      }
    }
    if (allowedPermissions !== undefined && allowedPermissions !== null) {
      if (rbacPluginCatalog && allowedPermissions.length > 0) {
        const snap = await rbacPluginCatalog.getCatalog(ctx.tenantId);
        const known = new Set(snap.allPermissionIds);
        for (const perm of allowedPermissions) {
          if (!known.has(perm)) {
            return reply.code(400).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
                details: { field: 'allowedPermissions' },
                message: `Unknown or uninstalled permission "${perm}".`,
                correlationId: String(request.id),
              }),
            });
          }
        }
      }
      const checkScopes =
        allowedProjectIds && allowedProjectIds.length > 0
          ? allowedProjectIds.map((projectId) => ({ projectId }))
          : [undefined];
      for (const scope of checkScopes) {
        const callerScoped = await pdp.enumerateScopedPermissions(principal, scope);
        for (const perm of allowedPermissions) {
          if (!permissionSetAllows(callerScoped.permissions, perm)) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_PRIVILEGE_ESCALATION', {
                message: `Requested PAT permission "${perm}" exceeds caller permissions in scope "${scope?.projectId ?? 'organization'}".`,
                correlationId: String(request.id),
              }),
            });
          }
        }
      }
    } else if (principal.kind === 'local') {
      const checkScopes =
        allowedProjectIds && allowedProjectIds.length > 0
          ? allowedProjectIds.map((projectId) => ({ projectId }))
          : [undefined];
      for (const scope of checkScopes) {
        const callerScoped = await pdp.enumerateScopedPermissions(principal, scope);
        if (!callerScoped.permissions.includes(WILDCARD_PERMISSION)) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_PRIVILEGE_ESCALATION', {
              message: `Simulated local operator cannot issue an unrestricted ("all") API token in scope "${scope?.projectId ?? 'organization'}".`,
              correlationId: String(request.id),
            }),
          });
        }
      }
    }

    const created = await apiTokens.create({
      userId: ctx.userId,
      tenantId: ctx.tenantId,
      realm: tokenRealm,
      name,
      ...(expiresInDays === undefined ? {} : { ttlMs: expiresInDays * 24 * 60 * 60 * 1000 }),
      ...(allowedProjectIds !== undefined ? { allowedProjectIds } : {}),
      ...(allowedPermissions !== undefined ? { allowedPermissions } : {}),
      ...(profileId !== undefined ? { profileId } : {}),
      ...(purpose !== undefined ? { purpose } : {}),
    });
    if (bind) {
      try {
        await bind({
          projectId: allowedProjectIds![0]!,
          tokenId: created.record.tokenId,
          token: created.token,
          expiresAt: created.record.expiresAt!,
        });
      } catch {
        await apiTokens.revokeByUser(created.record.tokenId, ctx.userId, {
          tenantId: ctx.tenantId, realm: tokenRealm,
        });
        return reply.code(503).send({
          ok: false,
          error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
            message: 'Could not bind project access. Enable the built-in server and check Host credential storage.',
          }),
        });
      }
      return reply.code(201).send({ bound: true, tokenRecord: created.record });
    }
    return reply.code(201).send({ token: created.token, tokenRecord: created.record });
  });

  app.post<{ Params: { id: string } }>('/auth/tokens/:id/revoke', { config: { authScope: 'self' } }, async (request, reply) => {
    const ctx = await requireTokenManager(request, reply, { mutating: true });
    if (!ctx) {
      return;
    }
    if (!localMode && !checkCsrf(request, reply)) {
      return;
    }
    const revoked = await apiTokens.revokeByUser(request.params.id, ctx.userId, {
      tenantId: ctx.tenantId,
      realm: tokenRealm,
    });
    if (!revoked) {
      return reply.code(404).send({ error: 'Not found', message: 'API token not found' });
    }
    if (policyRevisions) {
      await policyRevisions.bumpRevision(ctx.tenantId);
    }
    return reply.send({ ok: true });
  });

  if (platformApps) {
    const parseCreatePlatformAppBody = (
      body: unknown,
    ):
      | {
          ok: true;
          data: {
            name: string;
            projectId?: string;
            permissions: Record<string, unknown>;
            ttlMs?: number;
            initialQuotas?: ParsedQuotaEntry[];
          };
        }
      | { ok: false; message: string } => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, message: 'Request body must be an object.' };
      }
      const record = body as Record<string, unknown>;
      const name = typeof record.name === 'string' ? record.name.trim() : '';
      if (name.length === 0 || name.length > 120) {
        return { ok: false, message: 'name must be a non-empty string up to 120 characters.' };
      }
      let projectId: string | undefined;
      if (record.projectId !== undefined) {
        const trimmed = typeof record.projectId === 'string' ? record.projectId.trim() : '';
        if (trimmed.length === 0 || trimmed.length > 120 || !isValidProjectId(trimmed)) {
          return {
            ok: false,
            message: 'projectId must match /^[A-Za-z0-9._-]+$/ and not be "." or ".."',
          };
        }
        projectId = trimmed;
      }
      if (
        !record.permissions ||
        typeof record.permissions !== 'object' ||
        Array.isArray(record.permissions)
      ) {
        return { ok: false, message: 'permissions must be an object.' };
      }
      let ttlMs: number | undefined;
      if (record.ttlMs !== undefined) {
        if (
          typeof record.ttlMs !== 'number' ||
          !Number.isInteger(record.ttlMs) ||
          record.ttlMs <= 0 ||
          record.ttlMs > 365 * 24 * 60 * 60 * 1000
        ) {
          return { ok: false, message: 'ttlMs must be a positive integer up to 365 days.' };
        }
        ttlMs = record.ttlMs;
      }
      let initialQuotas: ParsedQuotaEntry[] | undefined;
      if (record.initialQuotas !== undefined) {
        if (!Array.isArray(record.initialQuotas)) {
          return { ok: false, message: 'initialQuotas must be an array.' };
        }
        initialQuotas = [];
        for (let i = 0; i < record.initialQuotas.length; i += 1) {
          const parsedQuota = parseQuotaEntryInput(record.initialQuotas[i]);
          if (!parsedQuota.ok) {
            return { ok: false, message: `initialQuotas[${i}]: ${parsedQuota.message}` };
          }
          initialQuotas.push(parsedQuota.value);
        }
      }
      return {
        ok: true,
        data: {
          name,
          ...(projectId === undefined ? {} : { projectId }),
          permissions: record.permissions as Record<string, unknown>,
          ...(ttlMs === undefined ? {} : { ttlMs }),
          ...(initialQuotas === undefined ? {} : { initialQuotas }),
        },
      };
    };

    const requireHumanPermission = async (
      request: FastifyRequest,
      reply: FastifyReply,
      permission: string,
    ): Promise<UserAuthContext | null> => {
      const ctx = requireHumanSession(request, reply);
      if (!ctx) {
        return null;
      }
      const decision = await pdp.check(
        { userId: ctx.userId, tenantId: ctx.tenantId, type: 'user' },
        permission,
      );
      if (!decision.allow) {
        sendAuthError(reply, 403, permission);
        return null;
      }
      return ctx;
    };

    const effectiveInstallationId =
      installationId ?? process.env.KB_INSTALLATION_ID ?? 'default';

    app.get('/auth/apps', {
      schema: { tags: ['Auth'], summary: 'List registered Platform Apps for the tenant' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const ctx = await requireHumanPermission(request, reply, PERMISSIONS.PLATFORM_SETTINGS_READ);
      if (!ctx) {
        return;
      }
      const apps = await platformApps.listByTenant(ctx.tenantId);
      if (!docs || apps.length === 0) {
        return reply.send({ ok: true, data: { apps } });
      }
      await quotaEngine?.ensureCollections();
      const summaries = await computeAppQuotaSummaries(
        docs,
        effectiveInstallationId,
        ctx.tenantId,
        apps,
      );
      const enriched = apps.map((appRecord) => {
        const quotaSummary = summaries.get(appRecord.appId);
        return quotaSummary ? { ...appRecord, quotaSummary } : appRecord;
      });
      return reply.send({ ok: true, data: { apps: enriched } });
    });

    app.post('/auth/apps', {
      schema: { tags: ['Auth'], summary: 'Register a Platform App and mint a one-time kbl_app_* token' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const ctx = await requireHumanPermission(
        request,
        reply,
        PERMISSIONS.PLATFORM_SETTINGS_WRITE,
      );
      if (!ctx) {
        return;
      }
      if (!checkCsrf(request, reply)) {
        return;
      }

      // Check quotas:write whenever initialQuotas is supplied in the body
      // (before returning any validation hints, and recording durable denied audit).
      const rawBody =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : undefined;
      if (rawBody?.initialQuotas !== undefined) {
        const quotaDecision = await pdp.check(
          { userId: ctx.userId, tenantId: ctx.tenantId, type: 'user' },
          PERMISSIONS.QUOTAS_WRITE,
        );
        if (!quotaDecision.allow) {
          await writeQuotaAuditEvent(docs, {
            event: 'platform_app.create_with_quotas',
            outcome: 'denied',
            tenantId: ctx.tenantId,
            actorId: ctx.userId,
            details: { reason: 'missing_quotas_write', permission: PERMISSIONS.QUOTAS_WRITE },
          });
          return sendAuthError(reply, 403, PERMISSIONS.QUOTAS_WRITE);
        }
      }

      const parsed = parseCreatePlatformAppBody(request.body);
      if (!parsed.ok) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: parsed.message,
          }),
        });
      }

      const candidate: ManifestForGrantValidation = {
        id: 'platform-app-candidate',
        permissions: parsed.data.permissions as PermissionSpec,
      };
      const grantCheck = validateDatabaseGrants(candidate, []);
      if (!grantCheck.valid) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: `Invalid database grants: ${grantCheck.errors.join('; ')}`,
          }),
        });
      }

      if (parsed.data.initialQuotas !== undefined) {
        if (!docs) {
          return reply.code(503).send({
            ok: false,
            error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
              message: 'Document database is required to persist Platform App with initialQuotas atomically.',
            }),
          });
        }
        // Ensure schemas exist before entering transaction (some adapters disallow DDL inside tx).
        await docs.ensureCollection('platform_apps', {
          indexes: [
            { path: 'appId', unique: true },
            { path: 'tokenHash', unique: true },
            { path: 'tenantId' },
            { path: 'expiresAt', ttl: 0 },
          ],
        });
        if (quotaEngine) {
          await quotaEngine.ensureCollections();
        } else {
          await docs.ensureCollection(QUOTA_COLLECTIONS.policies, {
            indexes: [
              { path: 'policyId', unique: true },
              { path: ['scopeKey', 'metric'] },
              { path: ['tenantId', 'metric'] },
            ],
          });
          await docs.ensureCollection(QUOTA_COLLECTIONS.policyRevisions, {
            indexes: [{ path: 'revisionKey', unique: true }],
          });
        }

        const nowMs = Date.now();
        const rawProjectId = parsed.data.projectId ?? '_platform';
        const quotaProjectId =
          rawProjectId === '_platform' || rawProjectId === '_org' ? '_org' : rawProjectId;
        const token = `kbl_app_${randomBytes(32).toString('base64url')}`;
        const tokenHash = createHash('sha256').update(token).digest('hex');
        const appRecord = {
          appId: `app_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          name: parsed.data.name,
          tenantId: ctx.tenantId,
          projectId: rawProjectId,
          manifestPermissions: parsed.data.permissions as PlatformAppPermissions,
          createdBy: ctx.userId,
          issuedAt: nowMs,
          ...(parsed.data.ttlMs === undefined ? {} : { expiresAt: nowMs + parsed.data.ttlMs }),
        };

        const txResult = await docs.transaction(async (tx) => {
          await tx.insertOne<BaseDocument & typeof appRecord & { tokenHash: string }>(
            'platform_apps',
            { ...appRecord, tokenHash },
          );

          let policyRevision = 0;
          const policies: QuotaPolicyRecord[] = [];
          if (parsed.data.initialQuotas!.length > 0) {
            const revKey = `ten:${ctx.tenantId}`;
            const revRow = (
              await tx.find<QuotaPolicyRevisionRecord>(QUOTA_COLLECTIONS.policyRevisions, {
                revisionKey: revKey,
              })
            )[0];
            if (!revRow) {
              policyRevision = 1;
              await tx.insertOne<QuotaPolicyRevisionRecord>(QUOTA_COLLECTIONS.policyRevisions, {
                revisionKey: revKey,
                policyRevision,
                updatedAtMs: nowMs,
              });
            } else {
              policyRevision = revRow.policyRevision + 1;
              await tx.updateById<QuotaPolicyRevisionRecord>(
                QUOTA_COLLECTIONS.policyRevisions,
                revRow.id,
                { $set: { policyRevision, updatedAtMs: nowMs } },
              );
            }

            for (const q of parsed.data.initialQuotas!) {
              const norm = normalizeScopeCoordinate({
                installationId: effectiveInstallationId,
                tenantId: ctx.tenantId,
                projectId: quotaProjectId,
                scopeType: 'app',
                scopeId: appRecord.appId,
              });
              const scopeKey = buildScopeKey(norm);
              const inserted = await tx.insertOne<QuotaPolicyRecord>(
                QUOTA_COLLECTIONS.policies,
                {
                  policyId: randomUUID(),
                  installationId: norm.installationId,
                  tenantId: norm.tenantId,
                  projectId: norm.projectId,
                  scopeType: norm.scopeType,
                  scopeId: norm.scopeId,
                  scopeKey,
                  resource: q.resource,
                  metric: q.metric,
                  window: q.window,
                  mode: q.mode,
                  limitCanonical: q.limitCanonical,
                  thresholdsPct: [...q.thresholdsPct],
                  unpricedModelPolicy: q.unpricedModelPolicy,
                  ...(q.maxFallbackRatePer1MUsd !== undefined
                    ? { maxFallbackRatePer1MUsd: q.maxFallbackRatePer1MUsd }
                    : {}),
                  revision: policyRevision,
                },
              );
              policies.push(inserted);
            }
          }

          await writeQuotaAuditEvent(
            docs,
            {
              event: 'platform_app.created',
              outcome: 'success',
              tenantId: ctx.tenantId,
              actorId: ctx.userId,
              projectId: appRecord.projectId,
              targetId: appRecord.appId,
              details: { initialQuotaCount: String(policies.length) },
              nowMs,
            },
            tx,
          );

          return { policies, policyRevision };
        });

        quotaEngine?.invalidatePolicyCache();
        return reply.code(201).send({
          ok: true,
          data: {
            app: appRecord,
            token,
            initialQuotas: txResult.policies,
          },
        });
      }

      const created = await platformApps.create({
        name: parsed.data.name,
        tenantId: ctx.tenantId,
        ...(parsed.data.projectId === undefined ? {} : { projectId: parsed.data.projectId }),
        manifestPermissions: parsed.data.permissions as PlatformAppPermissions,
        createdBy: ctx.userId,
        ...(parsed.data.ttlMs === undefined ? {} : { ttlMs: parsed.data.ttlMs }),
      });

      await authAudit.record({
        action: 'platform_app.created',
        actorUserId: ctx.userId,
        targetUserId: created.record.appId,
        tenantId: ctx.tenantId,
        metadata: { projectId: created.record.projectId },
      });

      return reply.code(201).send({
        ok: true,
        data: { app: created.record, token: created.token },
      });
    });

    app.post<{ Params: { appId: string } }>('/auth/apps/:appId/revoke', {
      schema: { tags: ['Auth'], summary: 'Revoke a Platform App credential' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const ctx = await requireHumanPermission(
        request,
        reply,
        PERMISSIONS.PLATFORM_SETTINGS_WRITE,
      );
      if (!ctx) {
        return;
      }
      if (!checkCsrf(request, reply)) {
        return;
      }

      const revoked = await platformApps.revoke(request.params.appId, ctx.tenantId);
      if (!revoked) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: 'Platform app not found.',
          }),
        });
      }

      await authAudit.record({
        action: 'platform_app.revoked',
        actorUserId: ctx.userId,
        targetUserId: request.params.appId,
        tenantId: ctx.tenantId,
      });

      return reply.send({ ok: true });
    });
  }

  if (!localMode) {
  // ── POST /auth/invites (`S-399.1`, `S-399.7`, `S-399.10`, `S-400.4`) ────────
  app.post<{
    Body: {
      email?: string;
      username?: string;
      role?: string;
      authMode?: InviteAuthMode;
      orgRoleIds?: string[];
      projectPolicies?: Array<{ projectId: string; roleIds: string[] }>;
      allowedProviderNamespaces?: string[];
      durableInviteDelegation?: boolean;
      ttlMs?: number;
    };
  }>('/auth/invites', {
    schema: { tags: ['Auth'], summary: 'Create an invite for a new user (admin only)' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    if (
      !(await requirePermission(request, reply, PERMISSIONS.INVITES_WRITE, {
        requireBrowserOperator: true,
      }))
    ) {
      return reply;
    }
    if (!checkCsrf(request, reply)) {
      return;
    }

    const ctx = request.userAuthContext!;
    const body = request.body ?? {};
    const { email, username, role, authMode, orgRoleIds, projectPolicies, allowedProviderNamespaces, durableInviteDelegation, ttlMs: bodyTtlMs } = body;

    const isAdvancedInvite =
      Array.isArray(orgRoleIds) || Array.isArray(projectPolicies) || authMode !== undefined || username !== undefined;

    if (!isValidInviteAuthMode(authMode)) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'authMode' },
          message: `Explicit valid authMode is required (received "${String(authMode)}"). Allowed values: any, sso-only, password.`,
          correlationId: String(request.id),
        }),
      });
    }

    if (!isAdvancedInvite) {
      if (typeof email !== 'string' || !email || (role !== 'admin' && role !== 'member')) {
        return reply
          .code(400)
          .send({ error: 'Bad Request', message: 'email and role (admin or member) are required' });
      }
    } else if (!email && !username) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          message: 'Either email or username is required for an invite.',
          correlationId: String(request.id),
        }),
      });
    } else if (role !== undefined && role !== 'admin' && role !== 'member') {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: 'role' },
          message: 'role must be "admin" or "member" when provided.',
          correlationId: String(request.id),
        }),
      });
    }

    const targetRole = role === 'admin' ? 'tenant-admin' : 'tenant-member';
    if (
      targetRole === 'tenant-admin' &&
      !(
        await pdp.check(
          { userId: ctx.userId, tenantId: ctx.tenantId, type: 'user' },
          PERMISSIONS.USERS_WRITE,
        )
      ).allow
    ) {
      return sendAuthError(reply, 403, PERMISSIONS.USERS_WRITE);
    }

    const normalizedRoles = normalizeInviteRoles({
      groupId: targetRole,
      orgRoleIds,
      projectPolicies,
    });

    const effectiveTtlMs =
      typeof bodyTtlMs === 'number' && bodyTtlMs > 0 ? bodyTtlMs : inviteTtlMs;

    const assertTargetProjectsExist = async (tx?: IDocumentTransaction): Promise<void> => {
      for (const pol of normalizedRoles.projectPolicies) {
        const projAccess = projectMemberships
          ? await projectMemberships.getProjectAccess(ctx.tenantId, pol.projectId, tx)
          : null;
        if (projAccess?.deleted === true) {
          throw new GatewayAuthError(
            'KB_RUNTIME_RESOURCE_NOT_FOUND',
            `Invited target project "${pol.projectId}" has been deleted.`,
            { details: { projectId: pol.projectId } },
          );
        }
        if (projectExists && !(await projectExists(ctx.tenantId, pol.projectId, tx))) {
          throw new GatewayAuthError(
            'KB_RUNTIME_RESOURCE_NOT_FOUND',
            `Invited target project "${pol.projectId}" does not exist.`,
            { details: { projectId: pol.projectId } },
          );
        }
      }
    };

    const resolveInviteRolesAndSnapshot = async (
      tx?: IDocumentTransaction,
    ): Promise<{
      snapshotOrgRoles: Array<{ roleId: string; permissions: readonly string[] }>;
      snapshotProjectRoles: Array<{
        projectId: string;
        roleId: string;
        permissions: readonly string[];
      }>;
      proposedSets: Array<{ projectId?: string; permissions: string[] }>;
      approvedPermissionsSnapshot: Record<string, string[]>;
    }> => {
      const snapshotOrgRoles: Array<{ roleId: string; permissions: readonly string[] }> = [];
      const snapshotProjectRoles: Array<{
        projectId: string;
        roleId: string;
        permissions: readonly string[];
      }> = [];
      const proposedSets: Array<{ projectId?: string; permissions: string[] }> = [];

      if (normalizedRoles.orgRoleIds.length > 0) {
        const orgPerms = new Set<string>();
        for (const rid of normalizedRoles.orgRoleIds) {
          const r = await roles!.getRole(ctx.tenantId, rid, tx);
          if (!r || r.scope !== 'organization') {
            throw new GatewayAuthError(
              'KB_RUNTIME_INPUT_INVALID',
              `Organization role "${rid}" not found.`,
            );
          }
          snapshotOrgRoles.push({ roleId: r.roleId, permissions: r.permissions });
          for (const p of r.permissions) {
            orgPerms.add(p);
          }
        }
        proposedSets.push({ permissions: [...orgPerms] });
      }

      for (const pol of normalizedRoles.projectPolicies) {
        const projPerms = new Set<string>();
        for (const rid of pol.roleIds) {
          const r = await roles!.getRole(ctx.tenantId, rid, tx);
          if (!r || r.scope !== 'project') {
            throw new GatewayAuthError(
              'KB_RUNTIME_INPUT_INVALID',
              `Project role "${rid}" not found.`,
            );
          }
          snapshotProjectRoles.push({
            projectId: pol.projectId,
            roleId: r.roleId,
            permissions: r.permissions,
          });
          for (const p of r.permissions) {
            projPerms.add(p);
          }
        }
        proposedSets.push({ projectId: pol.projectId, permissions: [...projPerms] });
      }

      return {
        snapshotOrgRoles,
        snapshotProjectRoles,
        proposedSets,
        approvedPermissionsSnapshot: buildInvitePermissionSnapshot({
          orgRoles: snapshotOrgRoles,
          projectRoles: snapshotProjectRoles,
        }),
      };
    };

    try {
      let result: Awaited<ReturnType<typeof invites.createInvite>>;
      const principal = isUnifiedPdp(pdp) && roles ? await resolveRequestPrincipal(request) : null;
      if (isUnifiedPdp(pdp) && roles && principal) {
        await invites.ensureSchema();
        // Pre-read proposed sets for audit/guard check; authoritative project checks,
        // role resolution, ceiling re-verification, snapshot construction, and persistence
        // all execute atomically inside mutate(tx).
        const preResolved = await resolveInviteRolesAndSnapshot();
        result = await assertIamImpactAllowed({
          callerPrincipal: principal,
          requiredAdminPermission: PERMISSIONS.IAM_USERS_MANAGE,
          pdp,
          docs,
          users,
          roles,
          roleBindings,
          projectMemberships,
          policyRevisions,
          pluginCatalog: rbacPluginCatalog,
          audit: securityAudit,
          proposedScopedPermissionSets: preResolved.proposedSets,
          mutate: async (tx) => {
            await assertTargetProjectsExist(tx);
            const txResolved = await resolveInviteRolesAndSnapshot(tx);
            for (const proposed of txResolved.proposedSets) {
              const callerScope = await pdp.enumerateScopedPermissionsInTx(
                principal,
                proposed.projectId !== undefined ? { projectId: proposed.projectId } : undefined,
                tx,
              );
              const offending = proposed.permissions.find(
                (perm) => perm === WILDCARD_PERMISSION || !permissionSetAllows(callerScope.permissions, perm),
              );
              if (offending) {
                throw new GatewayAuthError(
                  'KB_AUTH_PRIVILEGE_ESCALATION',
                  `Privilege ceiling violation in scope "${proposed.projectId ? `project:${proposed.projectId}` : 'organization'}": missing "${offending}".`,
                  {
                    details: {
                      offendingPermission: offending,
                      scope: proposed.projectId ? `project:${proposed.projectId}` : 'organization',
                    },
                  },
                );
              }
            }
            return invites.createInvite(
              {
                ...(email ? { email } : {}),
                ...(username ? { username } : {}),
                tenantId: ctx.tenantId,
                groupId: targetRole,
                authMode,
                orgRoleIds: normalizedRoles.orgRoleIds,
                ...(normalizedRoles.projectPolicies.length > 0
                  ? { projectPolicies: normalizedRoles.projectPolicies }
                  : {}),
                ...(allowedProviderNamespaces ? { allowedProviderNamespaces } : {}),
                approvedPermissionsSnapshot: txResolved.approvedPermissionsSnapshot,
                ...(durableInviteDelegation !== undefined ? { durableInviteDelegation } : {}),
                createdBy: ctx.userId,
                ttlMs: effectiveTtlMs,
              },
              { tx },
            );
          },
        });
      } else {
        await assertTargetProjectsExist();
        let approvedPermissionsSnapshot: Record<string, string[]> | undefined;
        if (roles) {
          approvedPermissionsSnapshot = (await resolveInviteRolesAndSnapshot())
            .approvedPermissionsSnapshot;
        }
        result = await invites.createInvite({
          ...(email ? { email } : {}),
          ...(username ? { username } : {}),
          tenantId: ctx.tenantId,
          groupId: targetRole,
          authMode,
          orgRoleIds: normalizedRoles.orgRoleIds,
          ...(normalizedRoles.projectPolicies.length > 0
            ? { projectPolicies: normalizedRoles.projectPolicies }
            : {}),
          ...(allowedProviderNamespaces ? { allowedProviderNamespaces } : {}),
          ...(approvedPermissionsSnapshot ? { approvedPermissionsSnapshot } : {}),
          ...(durableInviteDelegation !== undefined ? { durableInviteDelegation } : {}),
          createdBy: ctx.userId,
          ttlMs: effectiveTtlMs,
        });
      }

      const baseOrigin = resolveAuthBaseOrigin(request, cookieOpts.cookieSecure, publicUrl);
      const activationUrl = `${baseOrigin}/activate/${encodeURIComponent(result.activationToken)}`;

      return reply.code(201).send({ inviteId: result.inviteId, activationUrl });
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }
  });

  // ── POST /auth/invites/:id/revoke ───────────────────────────────────────────
  app.post<{ Params: { id: string } }>('/auth/invites/:id/revoke', {
    schema: { tags: ['Auth'], summary: 'Revoke a pending invite (admin only)' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    if (
      !(await requirePermission(request, reply, PERMISSIONS.INVITES_WRITE, {
        requireBrowserOperator: true,
      }))
    ) {
      return reply;
    }
    if (!checkCsrf(request, reply)) {
      return;
    }

    const ctx = request.userAuthContext!;
    const invite = await invites.findById(request.params.id);
    if (!invite || invite.tenantId !== ctx.tenantId) {
      return reply.code(404).send({ error: 'Not found', message: 'Invite not found' });
    }

    await invites.revoke(request.params.id);
    return reply.send({ ok: true });
  });

  // ── GET /auth/invites ───────────────────────────────────────────────────────
  app.get('/auth/invites', {
    schema: { tags: ['Auth'], summary: 'List invites for the tenant (admin only)' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    if (!(await requirePermission(request, reply, PERMISSIONS.INVITES_READ))) {
      return reply;
    }

    const ctx = request.userAuthContext!;
    const all = await invites.listByTenant(ctx.tenantId);
    return reply.send({ invites: all });
  });

  // ── GET /auth/users ─────────────────────────────────────────────────────────
  app.get('/auth/users', {
    schema: { tags: ['Auth'], summary: 'List users for the tenant (admin only)' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    if (!(await requirePermission(request, reply, PERMISSIONS.USERS_READ))) {
      return reply;
    }

    const ctx = request.userAuthContext!;
    const all = await users.listByTenant(ctx.tenantId);
    const tenantMemberships = await memberships.listByTenant(ctx.tenantId);
    const groupByUser = new Map(
      tenantMemberships.map((membership) => [membership.userId, membership.groupId]),
    );
    const effectiveUserInstallationId =
      installationId ?? process.env.KB_INSTALLATION_ID ?? 'default';
    const userQuotaSummaries =
      docs && all.length > 0
        ? await computeUserQuotaSummaries(
            docs,
            effectiveUserInstallationId,
            ctx.tenantId,
            all.map((u) => u.userId),
          ).catch(() => new Map())
        : new Map();

    const enriched = await Promise.all(
      all.map(async (u) => {
        const bindings = roleBindings
          ? await roleBindings.listBindingsForUser(ctx.tenantId, u.userId)
          : undefined;
        const identities = userIdentities
          ? await userIdentities.listByUser(ctx.tenantId, u.userId)
          : undefined;
        const isAdminByBinding = bindings?.some(
          (b) => b.roleId === 'system:owner' || b.roleId === 'org-admin',
        );
        const conflictStatus = identities?.find(
          (item) => item.conflictStatus && item.conflictStatus !== 'none',
        )?.conflictStatus;
        const orgBindings = bindings?.filter((b) => b.scopeType === 'organization');
        const quotaSummary = userQuotaSummaries.get(u.userId);
        return {
          userId: u.userId,
          email: u.email,
          ...(u.username ? { username: u.username } : {}),
          ...(u.displayName ? { displayName: u.displayName } : {}),
          tenantId: u.tenantId,
          status: u.status,
          role:
            u.isOwner || isAdminByBinding || groupByUser.get(u.userId) === 'tenant-admin'
              ? 'admin'
              : 'member',
          ...(u.isOwner !== undefined ? { isOwner: u.isOwner } : {}),
          ...(conflictStatus ? { conflictStatus } : {}),
          ...(quotaSummary ? { quotaSummary } : {}),
          ...(orgBindings
            ? {
                roles: orgBindings.map((b) => b.roleId),
                roleBindings: orgBindings.map((b) => ({
                  roleId: b.roleId,
                  originType: b.originType,
                  ...(b.originRef ? { originRef: b.originRef } : {}),
                })),
                manualRoleIds: orgBindings
                  .filter((b) => b.originType === 'manual')
                  .map((b) => b.roleId),
              }
            : {}),
          ...(identities ? { identities } : {}),
        };
      }),
    );

    return reply.send({ users: enriched });
  });

  async function isLastActiveAdmin(tenantId: string, userId: string): Promise<boolean> {
    const tenantMemberships = await memberships.listByTenant(tenantId);
    const activeAdmins = await Promise.all(
      tenantMemberships
        .filter((membership) => membership.groupId === 'tenant-admin')
        .map(async (membership) => ({
          membership,
          user: await users.getById(membership.userId),
        })),
    );
    return (
      activeAdmins.filter(({ user }) => user?.status === 'active').length === 1 &&
      activeAdmins.some(
        ({ membership, user }) => membership.userId === userId && user?.status === 'active',
      )
    );
  }

  // Legacy POST /auth/users/:id/role removed per ADR-0063 remediation (C2).
  // All org role mutations go exclusively through PUT /auth/users/:id/roles.

  // ── POST /auth/users/:id/disable (`S-399.6`, `S-400.1`) ────────────────────
  app.post<{ Params: { id: string } }>('/auth/users/:id/disable', {
    schema: { tags: ['Auth'], summary: 'Disable a user account (immediate via CD-1)' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    if (
      !(await requirePermission(request, reply, PERMISSIONS.USERS_WRITE, {
        requireBrowserOperator: true,
      }))
    ) {
      return reply;
    }
    if (!checkCsrf(request, reply)) {
      return;
    }

    const ctx = request.userAuthContext!;
    return withTenantMutationLock(ctx.tenantId, async () => {
      const { id } = request.params;
      const target = await users.getById(id);
      if (!target || target.tenantId !== ctx.tenantId) {
        return reply.code(404).send({ error: 'Not found', message: 'User not found' });
      }

      const principal = await resolveRequestPrincipal(request);
      if (principal && target.isOwner) {
        try {
          await assertOwnerMutationAllowed(principal, target, 'disable', {
            audit: securityAudit,
            users,
          });
        } catch (err) {
          if (err instanceof GatewayAuthError) {
            return sendGatewayAuthError(request, reply, err);
          }
          throw err;
        }
      }

      const membership = (await memberships.listByUser(target.userId)).find(
        (entry) => entry.tenantId === ctx.tenantId,
      );
      if (
        target.status === 'active' &&
        membership?.tenantId === ctx.tenantId &&
        membership.groupId === 'tenant-admin' &&
        (await isLastActiveAdmin(ctx.tenantId, target.userId))
      ) {
        return sendAuthError(reply, 409, undefined, undefined, 'KB_AUTH_LAST_ADMIN');
      }

      if (docs && policyRevisions) {
        await disableUserAtomically({
          docs,
          users,
          sessions,
          apiTokens,
          policyRevisions,
          tenantId: ctx.tenantId,
          userId: id,
          audit: securityAudit,
          actorId: ctx.userId,
        });
      } else {
        await users.setStatus(id, 'disabled');
        await sessions.revokeAllUserSessions(id);
        await apiTokens.revokeAllForUser(id);
        if (policyRevisions) {
          await policyRevisions.bumpRevision(ctx.tenantId);
        }
      }
      if (isUnifiedPdp(pdp)) {
        pdp.clearCaches();
      }

      return reply.send({ ok: true });
    });
  });

  // ── POST /auth/users/:id/enable ─────────────────────────────────────────────
  app.post<{ Params: { id: string } }>('/auth/users/:id/enable', {
    schema: { tags: ['Auth'], summary: 'Re-enable a disabled user account' },
    config: { authScope: 'organization' },
  }, async (request, reply) => {
    if (
      !(await requirePermission(request, reply, PERMISSIONS.USERS_WRITE, {
        requireBrowserOperator: true,
      }))
    ) {
      return reply;
    }
    if (!checkCsrf(request, reply)) {
      return;
    }

    const ctx = request.userAuthContext!;
    return withTenantMutationLock(ctx.tenantId, async () => {
      const { id } = request.params;
      const target = await users.getById(id);
      if (!target || target.tenantId !== ctx.tenantId) {
        return reply.code(404).send({ error: 'Not found', message: 'User not found' });
      }

      await users.setStatus(id, 'active');
      if (policyRevisions) {
        await policyRevisions.bumpRevision(ctx.tenantId);
      }
      if (isUnifiedPdp(pdp)) {
        pdp.clearCaches();
      }
      return reply.send({ ok: true });
    });
  });
  }
}
