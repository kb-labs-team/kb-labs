/**
 * @module @kb-labs/gateway-auth/auth-readiness
 *
 * "Can anyone actually log in, and is the setup safe?" — evaluated from the
 * live stores rather than guessed from configuration.
 *
 * A gateway with `auth.enabled` (the default) and no active tenant-admin is
 * locked out: nobody can log in, and nothing in the login response says why
 * (CD-8 makes every failure look identical). This is exactly the state a
 * fresh secured install lands in when no bootstrap admin was seeded. The
 * gateway logs the result at startup and exposes it to the local operator
 * (see `/health/auth`), so `kb-dev doctor` can name the problem and the fix.
 *
 * The result carries codes, counts and hints only — never secret values.
 */

import type { UsersStore } from './users-store.js';
import type { MembershipsStore } from './memberships-store.js';
import type { CredentialsStore } from './credentials-store.js';
import type { BootstrapOutcome } from './bootstrap-admin.js';
import type { ProviderInfo } from './provider-registry.js';
import { isBootstrapAdminUsable } from './usable-admin.js';

export type AuthIssueCode =
  | 'no_active_admin'
  | 'login_provider_unavailable'
  | 'jwt_secret_default'
  | 'bootstrap_failed'
  | 'bootstrap_user_inactive';

export interface AuthIssue {
  code: AuthIssueCode;
  severity: 'error' | 'warning';
  message: string;
  /** What the operator should run/change. */
  hint: string;
  providerId?: string;
  failure?: 'unreachable' | 'invalid-discovery';
}

export type BootstrapStatus = BootstrapOutcome | 'failed';

export interface AuthReadinessInput {
  authEnabled: boolean;
  /** True when the gateway is bound to a loopback address only. */
  loopbackOnly: boolean;
  tenantId: string;
  /** True when the JWT secret is the built-in public development default. */
  jwtSecretIsDefault: boolean;
  bootstrap: {
    status: BootstrapStatus;
    /** Configured bootstrap email; used only to make hints copy-pasteable. */
    email?: string;
  };
  users: Pick<UsersStore, 'getById'>;
  memberships: Pick<MembershipsStore, 'listByTenant'>;
  credentials: Pick<CredentialsStore, 'getCredential'>;
  providers: ProviderInfo[];
}

export interface AuthReadiness {
  /** False when any issue has severity `error`. */
  ok: boolean;
  authEnabled: boolean;
  tenantId: string;
  activeAdmins: number;
  bootstrap: BootstrapStatus;
  issues: AuthIssue[];
}

const countActiveAdmins = async (
  users: AuthReadinessInput['users'],
  memberships: AuthReadinessInput['memberships'],
  credentials: AuthReadinessInput['credentials'],
  providers: ProviderInfo[],
  tenantId: string,
): ReturnType<typeof Promise.all<ReturnType<typeof isBootstrapAdminUsable>[]>> => {
  const admins = (await memberships.listByTenant(tenantId)).filter((m) => m.groupId === 'tenant-admin');
  return Promise.all(admins.map(async (membership) => {
    const user = await users.getById(membership.userId);
    const userCredentials = user
      ? await Promise.all(providers
        .filter((provider) => provider.kind === 'password')
        .map((provider) => credentials.getCredential(user.userId, provider.id)))
      : [];
    const userMemberships = admins.filter((candidate) => candidate.userId === membership.userId);
    return isBootstrapAdminUsable(user, userCredentials.filter((credential) => credential !== null), userMemberships, {
      tenantId,
      providers,
    });
  }));
};

export const evaluateAuthReadiness = async (input: AuthReadinessInput): Promise<AuthReadiness> => {
  const { authEnabled, tenantId, bootstrap } = input;
  const issues: AuthIssue[] = [];
  const emailArg = bootstrap.email ?? '<admin-email>';
  let activeAdmins = 0;

  if (authEnabled) {
    const adminResults = await countActiveAdmins(input.users, input.memberships, input.credentials, input.providers, tenantId);
    activeAdmins = adminResults.filter((result) => result.usable).length;
    if (activeAdmins === 0) {
      issues.push({
        code: 'no_active_admin',
        severity: 'error',
        message: `Authentication is enabled but tenant "${tenantId}" has no active admin — nobody can log in.`,
        hint: `Stop the host (kb-create stop), then run: kb-create doctor --recover --email ${emailArg} --tenant ${tenantId} --generate --yes`,
      });
      const unavailableProviders = new Map(adminResults.flatMap((result) => result.unavailableProviders)
        .map((provider) => [provider.id, provider]));
      for (const provider of unavailableProviders.values()) {
        if (provider.operational.state !== 'unavailable') { continue; }
        issues.push({
          code: 'login_provider_unavailable',
          severity: 'error',
          providerId: provider.id,
          failure: provider.operational.failure,
          message: `Configured login provider "${provider.id}" is unavailable (${provider.operational.failure}).`,
          hint: `Check provider "${provider.id}" configuration and Gateway network access, then run kb-create restart --platform-root <platform-root> after correcting it.`,
        });
      }
    }

    if (bootstrap.status === 'failed') {
      issues.push({
        code: 'bootstrap_failed',
        severity: 'error',
        message: 'Seeding the bootstrap admin failed at startup.',
        hint: 'Check the gateway startup logs for "Bootstrap admin seed failed", fix the cause, or run: kb-create doctor --recover',
      });
    } else if (bootstrap.status === 'exists-non-active') {
      issues.push({
        code: 'bootstrap_user_inactive',
        severity: 'warning',
        message: 'The bootstrap admin exists but is not active; bootstrap never re-activates existing users.',
        hint: `Reactivate it with: kb-create doctor --recover --email ${emailArg} --tenant ${tenantId} --generate --yes`,
      });
    }
  }

  if (input.jwtSecretIsDefault) {
    issues.push({
      code: 'jwt_secret_default',
      severity: 'error',
      message: 'GATEWAY_JWT_SECRET is not set: tokens are signed with a public development secret and can be forged.',
      hint: 'Set GATEWAY_JWT_SECRET (e.g. `openssl rand -hex 64`) and restart the gateway; existing sessions are invalidated.',
    });
  }

  return {
    ok: !issues.some((i) => i.severity === 'error'),
    authEnabled,
    tenantId,
    activeAdmins,
    bootstrap: bootstrap.status,
    issues,
  };
};
