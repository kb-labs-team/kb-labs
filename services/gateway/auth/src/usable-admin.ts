import type { Credential } from './credentials-store.js';
import type { Membership } from './memberships-store.js';
import type { ProviderInfo } from './provider-registry.js';
import type { UserIdentityRecord } from './user-identities-store.js';
import type { User, UserStatus } from './users-store.js';

export interface UsableAdminOptions {
  tenantId: string;
  providers: ProviderInfo[];
  allowedStatuses?: UserStatus[];
  requireBootstrapOwnership?: boolean;
}

export interface UsableAdminResult {
  usable: boolean;
  unavailableProviders: ProviderInfo[];
}

/**
 * Bootstrap-only pre-first-login readiness predicate (`S-222.9`, `auth-readiness`).
 * An operational redirect/credentials/request provider suffices before the admin's
 * first SSO sign-in. Password providers still require a matching credential.
 */
export const isBootstrapAdminUsable = (
  user: User | null,
  credentials: Credential[],
  memberships: Membership[],
  options: UsableAdminOptions,
): UsableAdminResult => {
  const accountIsAdmin = user !== null
    && user.tenantId === options.tenantId
    && (options.allowedStatuses ?? ['active']).includes(user.status)
    && (!options.requireBootstrapOwnership || user.bootstrapManaged === true)
    && (user.isOwner === true || memberships.some((membership) =>
      membership.userId === user.userId
      && membership.tenantId === options.tenantId
      && membership.groupId === 'tenant-admin'));
  if (!accountIsAdmin || user === null) {
    return { usable: false, unavailableProviders: [] };
  }
  const operationalProviders = options.providers.filter((provider) => provider.operational.state === 'operational');
  const usable = operationalProviders.some((provider) =>
    provider.kind === 'redirect'
    || provider.kind === 'credentials'
    || provider.kind === 'request'
    || (provider.kind === 'password'
      && credentials.some((credential) =>
        credential.userId === user.userId && credential.providerId === provider.id)));
  return {
    usable,
    unavailableProviders: usable ? [] : options.providers.filter((provider) => provider.operational.state === 'unavailable'),
  };
};

/** Alias retained for existing bootstrap/readiness callers (`isBootstrapAdminUsable` is preferred). */
export const isUsableAdmin = isBootstrapAdminUsable;

export interface EffectiveSignInProviderState {
  readonly providerId: string;
  readonly kind: string;
  readonly enabled: boolean;
  readonly providerNamespaceId?: string;
  readonly operationalState: 'operational' | 'unavailable' | 'indeterminate';
}

export interface EvaluateUserSignInMethodsInput {
  readonly user: User;
  readonly credentials: readonly Credential[];
  readonly userIdentities: readonly UserIdentityRecord[];
  readonly effectiveProviders: readonly EffectiveSignInProviderState[];
}

export interface UsableSignInMethod {
  readonly kind: 'password' | 'external';
  readonly providerId: string;
  readonly providerNamespaceId?: string;
}

export interface EvaluateUserSignInMethodsResult {
  readonly hasUsableMethod: boolean;
  readonly usableMethods: UsableSignInMethod[];
  readonly indeterminateMethods: string[];
  readonly unavailableMethods: string[];
}

/**
 * Strict post-link sign-in method predicate used for anti-lockout (`S-507.8`,
 * `S-507.14`). Unlike `isBootstrapAdminUsable`, external providers count ONLY
 * when the user holds a `providerNamespaceId`-matched `user_identities` row
 * bound to a live-`operational` enabled provider.
 */
export function evaluateUserSignInMethods(
  input: EvaluateUserSignInMethodsInput,
): EvaluateUserSignInMethodsResult {
  const usableMethods: UsableSignInMethod[] = [];
  const indeterminateMethods: string[] = [];
  const unavailableMethods: string[] = [];

  for (const provider of input.effectiveProviders) {
    if (!provider.enabled) {
      continue;
    }

    if (provider.kind === 'password' || provider.providerId === 'email-password') {
      const hasPassword = input.credentials.some(
        (cred) => cred.userId === input.user.userId && cred.providerId === provider.providerId,
      );
      if (!hasPassword) {
        continue;
      }
      if (provider.operationalState === 'operational') {
        usableMethods.push({
          kind: 'password',
          providerId: provider.providerId,
          ...(provider.providerNamespaceId !== undefined
            ? { providerNamespaceId: provider.providerNamespaceId }
            : {}),
        });
      } else if (provider.operationalState === 'indeterminate') {
        indeterminateMethods.push(provider.providerId);
      } else {
        unavailableMethods.push(provider.providerId);
      }
      continue;
    }

    if (!provider.providerNamespaceId) {
      continue;
    }
    const hasLinkedIdentity = input.userIdentities.some(
      (identity) =>
        identity.userId === input.user.userId &&
        identity.tenantId === input.user.tenantId &&
        identity.providerNamespaceId === provider.providerNamespaceId,
    );
    if (!hasLinkedIdentity) {
      continue;
    }
    if (provider.operationalState === 'operational') {
      usableMethods.push({
        kind: 'external',
        providerId: provider.providerId,
        providerNamespaceId: provider.providerNamespaceId,
      });
    } else if (provider.operationalState === 'indeterminate') {
      indeterminateMethods.push(provider.providerId);
    } else {
      unavailableMethods.push(provider.providerId);
    }
  }

  return {
    hasUsableMethod: usableMethods.length > 0,
    usableMethods,
    indeterminateMethods,
    unavailableMethods,
  };
}
