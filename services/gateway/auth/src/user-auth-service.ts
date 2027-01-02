/**
 * @module @kb-labs/gateway-auth/user-auth-service
 *
 * Orchestration layer for the user authentication flow (ADR-0020,
 * Phase 1.15).
 *
 * Pulls together every store + provider + jwt + policy and exposes the
 * five operations the HTTP layer calls:
 *
 * - `login`
 * - `refresh`     (CD-1 enforced here — disabled user revokes family)
 * - `logout`
 * - `changePassword` (revokes other families, keeps current)
 * - `activate`    (consumes invite, auto-logs in)
 *
 * All not-ok paths throw `AuthError(code)`. The HTTP layer collapses
 * most codes to opaque `invalid_credentials` for the caller; `code` is
 * preserved for logs and tests.
 */

import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { IDocumentDatabase, IDocumentTransaction } from '@kb-labs/core-platform/adapters';
import { validateInviteAuthorizationInTx } from './account-resolver.js';
import type { UsersStore, User } from './users-store.js';
import { canonicalizeEmail } from './users-store.js';
import type { CredentialsStore } from './credentials-store.js';
import type { MembershipsStore } from './memberships-store.js';
import {
  assertInviteEligibleForMode,
  type InvitesStore,
} from './invites-store.js';
import { GatewayAuthError } from './rbac-errors.js';
import type { PasswordResetStore } from './password-reset-store.js';
import type { UnifiedPolicyDecisionPoint } from './policy-pdp.js';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import type { ProjectMembershipsStore } from './project-memberships-store.js';
import type { RoleBindingsStore } from './role-bindings-store.js';
import type { RolesStore } from './roles-store.js';
import type { SecurityAuditStore } from './security-audit-store.js';
import { runInDocumentTransaction } from './tx-runner.js';
import type {
  SessionSurface,
  SessionsStore,
} from './sessions-store.js';
import {
  RefreshExpiredError,
  RefreshNotFoundError,
  RefreshReuseDetectedError,
} from './sessions-store.js';
import type { ProviderRegistry } from './provider-registry.js';
import type { PasswordPolicy, ValidationResult } from './password-policy.js';
import {
  type JwtConfig,
  signUserAccessToken,
  signUserRefreshToken,
  verifyUserRefreshToken,
} from './jwt.js';
import { issueCsrfToken } from './csrf.js';

export type AuthErrorCode =
  | 'invalid_credentials'
  | 'unknown_provider'
  | 'invalid_refresh'
  | 'refresh_reuse'
  | 'user_disabled'
  | 'invalid_current_password'
  | 'weak_password'
  | 'KB_AUTH_INVALID_INVITE'
  | 'unknown_invite'
  | 'KB_AUTH_INVALID_PASSWORD_RESET';

export class AuthError extends Error {
  public override readonly name = 'AuthError';
  constructor(public readonly code: AuthErrorCode, public readonly reason?: string) {
    super(code);
  }
}

export interface UserAuthServiceOptions {
  users: UsersStore;
  credentials: CredentialsStore;
  memberships: MembershipsStore;
  invites: InvitesStore;
  passwordResets: PasswordResetStore;
  sessions: SessionsStore;
  providers: ProviderRegistry;
  /** Optional dynamic provider registry getter wired to `RuntimeAuthConfigManager`. */
  getProviders?: (tenantId?: string) => ProviderRegistry;
  passwordPolicy: PasswordPolicy;
  jwtConfig: JwtConfig;
  accessTtlSec: number;
  refreshTtlSec: number;
  bcryptCost: number;
  /** Optional RBAC/transaction dependencies for atomic ADR-0063 invite activation (`R2-C2`, `R2-M2`). */
  docs?: IDocumentDatabase;
  pdp?: UnifiedPolicyDecisionPoint;
  roles?: RolesStore;
  roleBindings?: RoleBindingsStore;
  projectMemberships?: ProjectMembershipsStore;
  policyRevisions?: PolicyRevisionsStore;
  securityAudit?: SecurityAuditStore;
  projectExists?: (
    tenantId: string,
    projectId: string,
    tx?: IDocumentTransaction,
  ) => Promise<boolean>;
  /** Override for tests. Defaults to Date.now. */
  now?: () => number;
}

export interface PublicUser {
  userId: string;
  email: string;
  tenantId: string;
}

export interface TokenInfo {
  token: string;
  expiresInSec: number;
}

export interface SessionResult {
  user: PublicUser;
  access: TokenInfo;
  refresh: TokenInfo;
  csrf: string;
  familyId: string;
}

export interface LoginInput {
  providerId: string;
  input: unknown;
  /** Explicit session surface persisted on the new family (`R2-M3`). Defaults to `'browser'`. */
  surface?: SessionSurface;
}

export interface DeviceCtx {
  userAgent?: string;
  ip?: string;
}

export interface ChangePasswordInput {
  userId: string;
  currentFamilyId: string;
  currentPassword: string;
  newPassword: string;
}

export interface ActivateInput {
  activationToken: string;
  password: string;
  deviceCtx: DeviceCtx;
  /** Explicit session surface persisted on the new family (`R2-M3`). Defaults to `'browser'`. */
  surface?: SessionSurface;
}

export interface CompletePasswordResetInput { token: string; newPassword: string; }

const toPublicUser = (u: User): PublicUser => ({
  userId: u.userId,
  email: u.email,
  tenantId: u.tenantId,
});

const mapPolicyResultToError = (r: ValidationResult): AuthError | null => {
  if (r.ok) {return null;}
  return new AuthError('weak_password', r.reason);
};

export const createUserAuthService = (opts: UserAuthServiceOptions) => {
  const now = opts.now ?? Date.now;

  /**
   * Build the (access, refresh, csrf) triple. The caller passes the
   * `refreshJti` that sessions-store already minted so JWT and store
   * agree on the same identifier. Access has its own independent jti.
   */
  const issueSessionTokens = async (
    userId: string,
    tenantId: string,
    familyId: string,
    refreshJti: string,
  ): Promise<{ access: TokenInfo; refresh: TokenInfo; csrf: string }> => {
    const access = await signUserAccessToken(
      { userId, tenantId, familyId, ttlSec: opts.accessTtlSec },
      opts.jwtConfig,
    );
    const refresh = await signUserRefreshToken(
      { userId, tenantId, familyId, ttlSec: opts.refreshTtlSec, jti: refreshJti },
      opts.jwtConfig,
    );
    return {
      access: { token: access.token, expiresInSec: opts.accessTtlSec },
      refresh: { token: refresh, expiresInSec: opts.refreshTtlSec },
      csrf: issueCsrfToken(),
    };
  };

  const resolveProviders = (tenantId?: string): ProviderRegistry =>
    opts.getProviders ? opts.getProviders(tenantId) : opts.providers;

  // ── login ─────────────────────────────────────────────────────────
  const login = async (
    input: LoginInput,
    tenantId: string,
    deviceCtx: DeviceCtx,
  ): Promise<SessionResult> => {
    const providerId = input.providerId || 'email-password';
    const provider = resolveProviders(tenantId).get(providerId);
    if (!provider) {
      throw new AuthError('unknown_provider');
    }

    const result = await provider.authenticate(input.input, { tenantId });
    if (!result.ok) {
      throw new AuthError('invalid_credentials');
    }

    // Provider says ok — pin to a User in OUR tenant. Provider has
    // already checked status=active for the local provider; remote
    // IdPs in the future will not, so we re-check here.
    const user = result.email
      ? await opts.users.findByEmailTenant(canonicalizeEmail(result.email), tenantId)
      : result.externalId
        ? await opts.users.getById(result.externalId)
        : null;
    if (!user || user.tenantId !== tenantId || user.status !== 'active') {
      throw new AuthError('invalid_credentials');
    }

    const sess = await opts.sessions.createSession({
      userId: user.userId,
      tenantId,
      deviceCtx,
      surface: input.surface ?? 'browser',
    });

    const tokens = await issueSessionTokens(user.userId, tenantId, sess.familyId, sess.refreshJti);
    return { user: toPublicUser(user), ...tokens, familyId: sess.familyId };
  };

  // ── refresh ───────────────────────────────────────────────────────
  const refresh = async (refreshToken: string): Promise<SessionResult> => {
    const payload = await verifyUserRefreshToken(refreshToken, opts.jwtConfig);
    if (!payload.ok) {
      throw new AuthError('invalid_refresh', payload.reason);
    }
    const verified = payload.payload;

    // CD-1: middleware checks user.status on every request, but the
    // refresh endpoint is public (no access cookie to inspect). Check
    // again here so a disabled user cannot extend their session via a
    // still-live refresh cookie.
    const user = await opts.users.getById(verified.userId);
    if (!user || user.status !== 'active') {
      // Revoke whatever family they presented so the dead refresh is
      // also gone from the store.
      await opts.sessions.revokeFamily(verified.familyId);
      throw new AuthError('user_disabled', 'inactive');
    }

    let rotated;
    try {
      rotated = await opts.sessions.rotateRefresh(verified.jti);
    } catch (err) {
      if (err instanceof RefreshReuseDetectedError) {throw new AuthError('refresh_reuse', 'revoked');}
      if (err instanceof RefreshExpiredError) {throw new AuthError('invalid_refresh', 'expired');}
      if (err instanceof RefreshNotFoundError) {throw new AuthError('invalid_refresh', 'revoked');}
      throw err;
    }

    const tokens = await issueSessionTokens(user.userId, user.tenantId, rotated.familyId, rotated.newJti);
    return { user: toPublicUser(user), ...tokens, familyId: rotated.familyId };
  };

  // ── logout ────────────────────────────────────────────────────────
  const logout = async (refreshToken: string): Promise<void> => {
    const payload = await verifyUserRefreshToken(refreshToken, opts.jwtConfig);
    if (!payload.ok) {return;} // idempotent for garbage tokens
    await opts.sessions.revokeFamily(payload.payload.familyId);
  };

  // ── changePassword ────────────────────────────────────────────────
  const changePassword = async (input: ChangePasswordInput): Promise<void> => {
    const user = await opts.users.getById(input.userId);
    if (!user || user.status !== 'active') {
      // Treat as a credentials problem from the caller's POV — they
      // shouldn't be reaching this endpoint as a disabled user anyway.
      throw new AuthError('invalid_current_password');
    }

    const cred = await opts.credentials.getCredential(user.userId, 'email-password');
    if (!cred) {
      throw new AuthError('invalid_current_password');
    }
    const ok = await bcrypt.compare(input.currentPassword, cred.hash);
    if (!ok) {throw new AuthError('invalid_current_password');}

    const policyResult = await opts.passwordPolicy.validate(input.newPassword);
    const polErr = mapPolicyResultToError(policyResult);
    if (polErr) {throw polErr;}

    const hash = await bcrypt.hash(input.newPassword, opts.bcryptCost);
    await opts.credentials.setCredential({
      userId: user.userId,
      providerId: 'email-password',
      hash,
    });

    // Kill every other device — the security expectation around a
    // password change is "all my other sessions are gone now".
    await opts.sessions.revokeAllUserSessionsExcept(user.userId, input.currentFamilyId);
  };

  // ── activate ──────────────────────────────────────────────────────
  const assertPasswordInviteEligible = (
    invite: { inviteId: string; authMode: 'any' | 'sso-only' | 'password'; allowedProviderNamespaces?: string[] },
    tenantId: string,
  ): void => {
    const passwordEnabled = resolveProviders(tenantId).has('email-password');
    try {
      assertInviteEligibleForMode(invite, 'password', { passwordEnabled });
    } catch {
      throw new AuthError('KB_AUTH_INVALID_INVITE');
    }
  };

  const activate = async (input: ActivateInput): Promise<SessionResult> => {
    const precheck = await opts.invites.findByToken(input.activationToken);
    if (precheck.kind === 'not_found') {throw new AuthError('unknown_invite');}
    if (precheck.kind === 'invalid') {throw new AuthError('KB_AUTH_INVALID_INVITE');}
    assertPasswordInviteEligible(precheck.invite, precheck.invite.tenantId);

    // Validate password policy BEFORE opening any transaction or consuming the invite
    // so weak passwords never burn a valid activation token.
    const policyResult = await opts.passwordPolicy.validate(input.password);
    const polErr = mapPolicyResultToError(policyResult);
    if (polErr) {throw polErr;}

    const hash = await bcrypt.hash(input.password, opts.bcryptCost);
    const hasCanonicalRbac = Boolean(
      opts.pdp && opts.roles && opts.roleBindings && opts.projectMemberships,
    );

    const recordDenials = async (
      tenantId: string,
      denials: ReadonlyArray<{
        action: string;
        code: string;
        targetId?: string;
        details?: Record<string, unknown>;
      }>,
    ): Promise<void> => {
      if (!opts.securityAudit || denials.length === 0) {
        return;
      }
      for (const denial of denials) {
        await opts.securityAudit.append({
          tenantId,
          action: denial.action,
          outcome: 'deny',
          code: denial.code,
          ...(denial.targetId !== undefined ? { targetId: denial.targetId } : {}),
          ...(denial.details !== undefined ? { details: denial.details } : {}),
        });
      }
    };

    const userId = randomUUID();
    let activatedEmail = precheck.invite.email;
    let activatedTenantId = precheck.invite.tenantId;
    let bumpedRevision: number | undefined;

    if (opts.docs) {
      const denials: Array<{
        action: string;
        code: string;
        targetId?: string;
        details?: Record<string, unknown>;
      }> = [];
      const ensureSchemas: Array<() => Promise<void>> = [
        () => opts.invites.ensureSchema(),
        () => opts.users.ensureSchema(),
        () => opts.credentials.ensureSchema(),
      ];
      if (hasCanonicalRbac) {
        ensureSchemas.push(
          () => opts.roles!.ensureSchema(),
          () => opts.roleBindings!.ensureSchema(),
          () => opts.projectMemberships!.ensureSchema(),
        );
        if (opts.policyRevisions) {
          ensureSchemas.push(() => opts.policyRevisions!.ensureSchema());
        }
      } else {
        ensureSchemas.push(() => opts.memberships.ensureSchema());
      }
      if (opts.securityAudit) {
        ensureSchemas.push(() => opts.securityAudit!.ensureSchema());
      }

      try {
        await runInDocumentTransaction(opts.docs, ensureSchemas, async (tx) => {
          const tokenResult = await opts.invites.findByToken(input.activationToken, tx);
          if (tokenResult.kind === 'not_found') {throw new AuthError('unknown_invite');}
          if (tokenResult.kind === 'invalid') {throw new AuthError('KB_AUTH_INVALID_INVITE');}
          const invite = tokenResult.invite;
          assertPasswordInviteEligible(invite, invite.tenantId);

          if (opts.policyRevisions) {
            const authRev = await opts.policyRevisions.getAuthoritativeRevision(
              invite.tenantId,
              tx,
            );
            if (authRev === null) {
              throw new GatewayAuthError(
                'KB_AUTH_CONFIG_SYNC_FAILED',
                `Missing authoritative policy revision for tenant "${invite.tenantId}".`,
              );
            }
          }

          let normalizedOrgRoleIds: string[] = [];
          let normalizedProjectPolicies: Array<{ projectId: string; roleIds: string[] }> = [];

          if (hasCanonicalRbac) {
            const validated = await validateInviteAuthorizationInTx(
              {
                invite,
                tenantId: invite.tenantId,
                users: opts.users,
                roles: opts.roles!,
                roleBindings: opts.roleBindings!,
                projectMemberships: opts.projectMemberships!,
                pdp: opts.pdp!,
                ...(opts.projectExists !== undefined
                  ? { projectExists: opts.projectExists }
                  : {}),
                onDenial: (d) => denials.push(d),
              },
              tx,
            );
            normalizedOrgRoleIds = validated.orgRoleIds;
            normalizedProjectPolicies = validated.projectPolicies;
          }

          // Consume the invite atomically ONLY AFTER all authorization, authMode,
          // and snapshot checks succeed (`R2-C2`, `R2-M2`).
          const consumed = await opts.invites.consume(invite.inviteId, { tx, now: now() });
          if (!consumed) {
            throw new AuthError('KB_AUTH_INVALID_INVITE');
          }

          await opts.users.create(
            {
              userId,
              tenantId: invite.tenantId,
              ...(invite.email !== '' ? { email: invite.email } : {}),
              ...(invite.username !== undefined ? { username: invite.username } : {}),
              status: 'active',
            },
            { tx },
          );
          await opts.credentials.setCredential(
            {
              userId,
              providerId: 'email-password',
              hash,
            },
            { tx },
          );

          if (hasCanonicalRbac) {
            for (const orgRoleId of normalizedOrgRoleIds) {
              await opts.roleBindings!.addBinding(
                {
                  tenantId: invite.tenantId,
                  scopeType: 'organization',
                  userId,
                  roleId: orgRoleId,
                  originType: 'manual',
                  originRef: `invite:${invite.inviteId}`,
                  grantedBy: invite.createdBy,
                },
                { tx, bumpRevision: false },
              );
            }
            for (const policy of normalizedProjectPolicies) {
              await opts.projectMemberships!.setMembership(
                {
                  tenantId: invite.tenantId,
                  projectId: policy.projectId,
                  userId,
                  mode: 'explicit',
                  blockIdpSync: policy.roleIds.length === 0,
                  updatedBy: invite.createdBy,
                },
                { tx, bumpRevision: false },
              );
              for (const projRoleId of policy.roleIds) {
                await opts.roleBindings!.addBinding(
                  {
                    tenantId: invite.tenantId,
                    scopeType: 'project',
                    projectId: policy.projectId,
                    userId,
                    roleId: projRoleId,
                    originType: 'manual',
                    originRef: `invite:${invite.inviteId}`,
                    grantedBy: invite.createdBy,
                  },
                  { tx, bumpRevision: false },
                );
              }
            }
            if (opts.policyRevisions) {
              bumpedRevision = await opts.policyRevisions.bumpRevision(invite.tenantId, {
                tx,
                deferPublish: true,
              });
            }
          } else {
            await opts.memberships.addMembership(
              {
                userId,
                tenantId: invite.tenantId,
                groupId: invite.groupId,
              },
              { tx },
            );
          }

          activatedEmail = invite.email;
          activatedTenantId = invite.tenantId;
        });
      } catch (err) {
        await recordDenials(precheck.invite.tenantId, denials);
        throw err;
      }

      if (bumpedRevision !== undefined && opts.policyRevisions) {
        await opts.policyRevisions.publishRevisionUpdate(activatedTenantId, bumpedRevision);
      }
    } else {
      // Legacy non-transactional compatibility path (when `docs` is not supplied).
      const consumed = await opts.invites.consume(precheck.invite.inviteId, { now: now() });
      if (!consumed) {
        throw new AuthError('KB_AUTH_INVALID_INVITE');
      }
      await opts.users.create({
        userId,
        tenantId: precheck.invite.tenantId,
        ...(precheck.invite.email !== '' ? { email: precheck.invite.email } : {}),
        ...(precheck.invite.username !== undefined ? { username: precheck.invite.username } : {}),
        status: 'active',
      });
      await opts.credentials.setCredential({
        userId,
        providerId: 'email-password',
        hash,
      });
      await opts.memberships.addMembership({
        userId,
        tenantId: precheck.invite.tenantId,
        groupId: precheck.invite.groupId,
      });
    }

    const sess = await opts.sessions.createSession({
      userId,
      tenantId: activatedTenantId,
      deviceCtx: input.deviceCtx,
      surface: input.surface ?? 'browser',
    });

    const tokens = await issueSessionTokens(userId, activatedTenantId, sess.familyId, sess.refreshJti);
    return {
      user: { userId, email: activatedEmail, tenantId: activatedTenantId },
      ...tokens,
      familyId: sess.familyId,
    };
  };

  const issuePasswordReset = async (input: { userId: string; tenantId: string; createdBy: string; ttlMs: number }) =>
    opts.passwordResets.create(input);

  const completePasswordReset = async (input: CompletePasswordResetInput): Promise<void> => {
    const policyResult = await opts.passwordPolicy.validate(input.newPassword);
    const polErr = mapPolicyResultToError(policyResult);
    if (polErr) {throw polErr;}
    const reset = await opts.passwordResets.consume(input.token);
    if (!reset) {throw new AuthError('KB_AUTH_INVALID_PASSWORD_RESET');}
    const hash = await bcrypt.hash(input.newPassword, opts.bcryptCost);
    await opts.credentials.setCredential({ userId: reset.userId, providerId: 'email-password', hash });
    await opts.sessions.revokeAllUserSessions(reset.userId);
  };

  void now; // Reserved for future audit-event timestamps; currently unused.

  return { login, refresh, logout, changePassword, activate, issuePasswordReset, completePasswordReset };
};
