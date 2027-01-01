/**
 * Contract tests for identity, authentication adapters, and RBAC (ADR-0020 & ADR-0063).
 *
 * Verifies that:
 * - All required types and helpers are exported from the package index.
 * - PERMISSIONS enum has all canonical permission strings (ADR-0020 + ADR-0063) and is frozen.
 * - Plugin permission helpers resolve slugs, platform permissions, and reject foreign namespaces.
 * - Discriminated unions (`IIdentityProvider`, `IAuthAdapter`, `AuthenticatedPrincipal`) narrow cleanly.
 */

import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  AUTHORIZATION_SCOPES,
  AUTHORIZATION_PLANES,
  HUMAN_ASSURANCE_LEVELS,
  pluginAccessPermissionId,
  pluginCapabilityPermissionId,
  isPlatformPermissionId,
  resolvePluginPermissionId,
  permissionSetAllows,
  type IIdentityProvider,
  type IPasswordIdentityProvider,
  type IRedirectIdentityProvider,
  type ICredentialsIdentityProvider,
  type IRequestIdentityProvider,
  type IComposableAuthAdapter,
  type IAuthAdapter,
  type AuthAdapterFactory,
  type AuthAdapterResult,
  type VerifiedIdentity,
  type AuthCredentialFieldSchema,
  type ProviderPublicDescriptor,
  type AuthCallbackPayload,
  type AuthRequestMeta,
  type AssertionReplayGuard,
  type IdentityResult,
  type RedirectStartContext,
  type RedirectStartResult,
  type IdentityUserPort,
  type IdentityCredentialPort,
  type IdentityUserRecord,
  type IdentityCredentialRecord,
  type IdentityProviderDeps,
  type IdentityProviderFactory,
  type IPolicyDecisionPoint,
  type PolicyDecision,
  type Identity,
  type Resource,
  type PolicyContext,
  type Permission,
  type HumanAssurance,
  type AuthorizationScope,
  type AuthorizationPlane,
  type PatScopeConstraints,
  type AuthenticatedPrincipal,
  type InitiatingPrincipalRef,
  type AuthorizationRequest,
  type AuthorizationDecision,
  type RouteAuthScopeDeclaration,
} from '../index.js';

describe('PERMISSIONS enum', () => {
  it('exposes the canonical set of permission strings including ADR-0063 IAM & registry permissions', () => {
    expect(PERMISSIONS.USERS_READ).toBe('users:read');
    expect(PERMISSIONS.USERS_WRITE).toBe('users:write');
    expect(PERMISSIONS.INVITES_READ).toBe('invites:read');
    expect(PERMISSIONS.INVITES_WRITE).toBe('invites:write');
    expect(PERMISSIONS.MACHINE_REGISTER).toBe('machine:register');
    expect(PERMISSIONS.IAM_ROLES_MANAGE).toBe('iam:roles:manage');
    expect(PERMISSIONS.IAM_USERS_MANAGE).toBe('iam:users:manage');
    expect(PERMISSIONS.IAM_IDP_MAPPINGS_MANAGE).toBe('iam:idp-mappings:manage');
    expect(PERMISSIONS.PROJECT_MEMBERS_MANAGE).toBe('project:members:manage');
    expect(PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE).toBe('project:automations:manage');
    expect(PERMISSIONS.AUTH_PROVIDERS_MANAGE).toBe('auth:providers:manage');
    expect(PERMISSIONS.REGISTRY_ADMIN).toBe('registry:admin');
    expect(PERMISSIONS.QUOTAS_READ).toBe('quotas:read');
    expect(PERMISSIONS.QUOTAS_WRITE).toBe('quotas:write');
    expect(WILDCARD_PERMISSION).toBe('*');
  });

  it('is frozen so callers cannot mutate it at runtime', () => {
    expect(Object.isFrozen(PERMISSIONS)).toBe(true);
  });

  it('Permission type accepts only canonical strings', () => {
    const ok: Permission = 'users:write';
    const iamOk: Permission = 'iam:roles:manage';
    expectTypeOf(ok).toMatchTypeOf<Permission>();
    expectTypeOf(iamOk).toMatchTypeOf<Permission>();
    // @ts-expect-error — arbitrary string is not assignable to Permission.
    const bad: Permission = 'nonexistent:permission';
    void bad;
  });
});

describe('Plugin permission namespace helpers (ADR-0063 §5)', () => {
  // case: S-402.1
  it('synthesizes canonical Tier-1 access and Tier-2 capability IDs', () => {
    expect(pluginAccessPermissionId('@kb-labs/demo-plain')).toBe(
      'plugin:@kb-labs/demo-plain:access',
    );
    expect(pluginCapabilityPermissionId('@acme/release-pro', 'force-push')).toBe(
      'plugin:@acme/release-pro:force-push',
    );
    expect(isPlatformPermissionId('iam:roles:manage')).toBe(true);
    expect(isPlatformPermissionId('plugin:@acme/release-pro:access')).toBe(false);
  });

  // case: S-403.3
  it('resolves short slugs, own-plugin IDs, and platform permissions while rejecting foreign namespaces', () => {
    expect(resolvePluginPermissionId('@acme/release-pro', 'force-push')).toBe(
      'plugin:@acme/release-pro:force-push',
    );
    expect(
      resolvePluginPermissionId('@acme/release-pro', 'plugin:@acme/release-pro:approve-prod'),
    ).toBe('plugin:@acme/release-pro:approve-prod');
    expect(resolvePluginPermissionId('@acme/release-pro', 'workflows:read')).toBe(
      'workflows:read',
    );

    // Cross-plugin check forbidden
    expect(() =>
      resolvePluginPermissionId('@acme/release-pro', 'plugin:@acme/audit-helper:approve-prod'),
    ).toThrow(expect.objectContaining({ code: 'KB_RUNTIME_INPUT_INVALID' }));

    // Empty, wildcard, malformed, or unknown unprefixed namespace forbidden
    for (const invalid of [
      '',
      ' ',
      '*',
      'plugin:@acme/release-pro:',
      'plugin:@acme/release-pro:*',
      'plugin:@acme/release-pro:bad:extra',
      'unknown:namespace',
      'bad slug!',
    ]) {
      expect(() => resolvePluginPermissionId('@acme/release-pro', invalid), invalid).toThrow(
        expect.objectContaining({ code: 'KB_RUNTIME_INPUT_INVALID' }),
      );
    }
  });

  // case: S-403.3
  // case: S-403.5
  it('validates resolvePluginPermissionId BEFORE wildcard "*" so foreign checks still throw in local mode', () => {
    const localWildcard = new Set<string>(['*']);
    expect(permissionSetAllows(localWildcard, 'force-push', '@acme/release-pro')).toBe(true);
    expect(() =>
      permissionSetAllows(
        localWildcard,
        'plugin:@acme/audit-helper:approve-prod',
        '@acme/release-pro',
      ),
    ).toThrow(expect.objectContaining({ code: 'KB_RUNTIME_INPUT_INVALID' }));

    const restricted = ['plugin:@acme/release-pro:access', 'plugin:@acme/release-pro:approve-prod'];
    expect(permissionSetAllows(restricted, 'approve-prod', '@acme/release-pro')).toBe(true);
    expect(permissionSetAllows(restricted, 'force-push', '@acme/release-pro')).toBe(false);
  });
});

describe('IIdentityProvider contract', () => {
  it('requires id, kind, operational state, and authenticate', () => {
    expectTypeOf<IIdentityProvider>().toHaveProperty('id').toEqualTypeOf<string>();
    expectTypeOf<IIdentityProvider>()
      .toHaveProperty('kind')
      .toEqualTypeOf<'password' | 'redirect'>();
    expectTypeOf<IIdentityProvider>().toHaveProperty('authenticate');
    expectTypeOf<IIdentityProvider>().toHaveProperty('getOperationalState');
  });

  it('IdentityResult is a discriminated union on `ok` and supports ADR-0063 optional claims', () => {
    const success: IdentityResult = {
      ok: true,
      email: 'a@b.c',
      externalId: 'sub-123',
      emailVerified: true,
      groups: ['eng'],
      groupsComplete: true,
    };
    const failure: IdentityResult = { ok: false, reason: 'invalid' };
    expect(success.ok).toBe(true);
    expect(failure.ok).toBe(false);
    // Type narrowing
    if (success.ok) {
      expectTypeOf(success.email).toEqualTypeOf<string>();
    }
    if (!failure.ok) {
      expectTypeOf(failure.reason).toEqualTypeOf<'invalid' | 'disabled' | 'unknown'>();
    }
  });
});

describe('IIdentityProvider union (DD-1)', () => {
  it('narrows by `kind` — only the redirect member has startAuthorization', () => {
    const provider = {} as IIdentityProvider;
    if (provider.kind === 'redirect') {
      expectTypeOf(provider).toEqualTypeOf<IRedirectIdentityProvider>();
      expectTypeOf(provider).toHaveProperty('startAuthorization');
    } else {
      expectTypeOf(provider).toEqualTypeOf<IPasswordIdentityProvider>();
      // @ts-expect-error — password member must NOT expose startAuthorization.
      void provider.startAuthorization;
    }
  });

  it('exposes authenticate(input: unknown) on the union WITHOUT narrowing (DD-1)', () => {
    const provider = {} as IIdentityProvider;
    // Callable directly on the union — this is the invariant DD-1 protects.
    expectTypeOf(provider.authenticate).parameter(0).toEqualTypeOf<unknown>();
    expectTypeOf(provider.authenticate).returns.resolves.toEqualTypeOf<IdentityResult>();
  });

  it('password member has no startAuthorization; redirect member does', () => {
    expectTypeOf<IPasswordIdentityProvider>()
      .toHaveProperty('kind')
      .toEqualTypeOf<'password'>();
    expectTypeOf<IRedirectIdentityProvider>()
      .toHaveProperty('kind')
      .toEqualTypeOf<'redirect'>();
    expectTypeOf<IRedirectIdentityProvider>().toHaveProperty('startAuthorization');
    // @ts-expect-error — startAuthorization is not on the password member.
    expectTypeOf<IPasswordIdentityProvider>().toHaveProperty('startAuthorization');
  });

  it('startAuthorization maps a RedirectStartContext to a RedirectStartResult', () => {
    expectTypeOf<IRedirectIdentityProvider['startAuthorization']>()
      .parameter(0)
      .toEqualTypeOf<RedirectStartContext>();
    expectTypeOf<IRedirectIdentityProvider['startAuthorization']>()
      .returns.resolves.toEqualTypeOf<RedirectStartResult>();

    const ctx: RedirectStartContext = { state: 's', redirectUri: 'https://x/cb' };
    const res: RedirectStartResult = {
      redirectUrl: 'https://idp/authorize',
      session: { nonce: 'n' },
      expectedCallbackMethod: 'POST',
    };
    expect(ctx.state).toBe('s');
    expect(res.redirectUrl).toBe('https://idp/authorize');
  });
});

describe('IAuthAdapter composable flows (ADR-0063 §1)', () => {
  // case: S-398.1
  it('supports credentials, redirect (GET/POST + replayGuard), and socket-verified request flows', async () => {
    const field: AuthCredentialFieldSchema = {
      name: 'bindPassword',
      label: 'LDAP Password',
      type: 'password',
      maxLength: 256,
      secret: true,
    };
    const descriptor: ProviderPublicDescriptor = {
      id: 'corp-ldap',
      kind: 'credentials',
      label: 'Corporate LDAP',
      flows: ['credentials'],
      fields: [field],
    };
    const replayGuard: AssertionReplayGuard = {
      consumeOnce: async (_ns, _id, expiresAtMs) => expiresAtMs > 0,
    };
    const verified: VerifiedIdentity = {
      externalId: 'uid=alice,ou=people,dc=acme,dc=com',
      email: 'alice@acme.com',
      emailVerified: true,
      groups: ['release-admins'],
      groupsComplete: true,
    };
    const adapter: IComposableAuthAdapter = {
      id: 'corp-suite',
      flows: {
        credentials: {
          fields: [field],
          authenticate: async (): Promise<AuthAdapterResult> => ({ ok: true, identity: verified }),
        },
        redirect: {
          expectedCallbackMethod: 'POST',
          supportsCliLoopback: true,
          supportsCliDevice: true,
          startAuthorization: async (ctx) => ({
            redirectUrl: `https://idp.acme.test/sso?RelayState=${ctx.state}`,
            expectedCallbackMethod: 'POST',
          }),
          authenticateCallback: async (payload: AuthCallbackPayload) => {
            const fresh = await replayGuard.consumeOnce('corp-suite', payload.state, 10_000);
            return fresh ? { ok: true, identity: verified } : { ok: false, reason: 'replayed' };
          },
        },
        request: {
          identityHeaderNames: ['x-forwarded-user', 'x-forwarded-email'],
          upstreamLogoutUrl: 'https://sso.acme.test/logout',
          authenticateRequest: async (req: AuthRequestMeta) =>
            req.remoteAddress === '127.0.0.1'
              ? { ok: true, identity: verified }
              : { ok: false, reason: 'untrusted-proxy' },
        },
      },
      getOperationalState: async () => ({ state: 'operational', checkedAt: 1 }),
      getPublicDescriptor: () => descriptor,
    };

    const asAuthAdapter: IAuthAdapter = adapter;
    expect(asAuthAdapter.id).toBe('corp-suite');
    expectTypeOf<ICredentialsIdentityProvider['kind']>().toEqualTypeOf<'credentials'>();
    expectTypeOf<IRequestIdentityProvider['kind']>().toEqualTypeOf<'request'>();
    expectTypeOf<AuthAdapterFactory<{ issuer: string }>>()
      .returns.toEqualTypeOf<IAuthAdapter | Promise<IAuthAdapter>>();

    const cbRes = await adapter.flows.redirect?.authenticateCallback({
      method: 'POST',
      redirectUri: 'https://acme.kblabs.test/api/auth/oauth/corp-suite/callback',
      state: 'tx-1',
      form: { SAMLResponse: 'PHNhbWw+' },
    });
    expect(cbRes).toEqual({ ok: true, identity: verified });
  });
});

describe('narrow identity ports (DD-2)', () => {
  it('IdentityUserPort.findByEmailTenant returns a nullable IdentityUserRecord', () => {
    expectTypeOf<IdentityUserPort['findByEmailTenant']>()
      .returns.resolves.toEqualTypeOf<IdentityUserRecord | null>();
    const rec: IdentityUserRecord = { userId: 'u', tenantId: 't', email: 'a@b.c', status: 'active' };
    expectTypeOf(rec.status).toEqualTypeOf<'pending' | 'active' | 'disabled'>();
  });

  it('IdentityCredentialPort.getCredential returns a nullable IdentityCredentialRecord', () => {
    expectTypeOf<IdentityCredentialPort['getCredential']>()
      .returns.resolves.toEqualTypeOf<IdentityCredentialRecord | null>();
    const cred: IdentityCredentialRecord = { userId: 'u', providerId: 'email-password', hash: 'h' };
    expect(cred.providerId).toBe('email-password');
  });

  it('IdentityProviderDeps bundles the ports, tenant, bcryptCost, logger, optional fetch & replayGuard', () => {
    expectTypeOf<IdentityProviderDeps>().toHaveProperty('users').toEqualTypeOf<IdentityUserPort>();
    expectTypeOf<IdentityProviderDeps>().toHaveProperty('credentials').toEqualTypeOf<IdentityCredentialPort>();
    expectTypeOf<IdentityProviderDeps>().toHaveProperty('tenantId').toEqualTypeOf<string>();
    expectTypeOf<IdentityProviderDeps>().toHaveProperty('bcryptCost').toEqualTypeOf<number>();
    expectTypeOf<IdentityProviderDeps>().toHaveProperty('logger');
    expectTypeOf<IdentityProviderDeps['replayGuard']>().toEqualTypeOf<
      AssertionReplayGuard | undefined
    >();
  });

  it('IdentityProviderFactory takes (config, deps) and yields a provider', () => {
    type F = IdentityProviderFactory<{ issuer: string }>;
    expectTypeOf<F>().parameter(0).toEqualTypeOf<{ issuer: string }>();
    expectTypeOf<F>().parameter(1).toEqualTypeOf<IdentityProviderDeps>();
    expectTypeOf<F>().returns.toEqualTypeOf<IIdentityProvider | Promise<IIdentityProvider>>();
  });
});

describe('IPolicyDecisionPoint & AuthenticatedPrincipal contracts (ADR-0063 §3–§4)', () => {
  it('exposes check, enumeratePermissions, and optional ADR-0063 authorize / enumerateScopedPermissions', () => {
    expectTypeOf<IPolicyDecisionPoint>().toHaveProperty('check');
    expectTypeOf<IPolicyDecisionPoint>().toHaveProperty('enumeratePermissions');
    expectTypeOf<IPolicyDecisionPoint>().toHaveProperty('authorize');
    expectTypeOf<IPolicyDecisionPoint>().toHaveProperty('enumerateScopedPermissions');
  });

  it('PolicyDecision is a discriminated union on `allow`', () => {
    const allow: PolicyDecision = { allow: true };
    const deny: PolicyDecision = { allow: false, reason: 'no_membership' };
    expect(allow.allow).toBe(true);
    expect(deny.allow).toBe(false);
    if (!deny.allow) {
      expectTypeOf(deny.reason).toEqualTypeOf<string>();
    }
  });

  // case: S-401.6
  // case: S-403.7
  it('discriminates AuthenticatedPrincipal variants, PatScopeConstraints, and InitiatingPrincipalRef', () => {
    expect(HUMAN_ASSURANCE_LEVELS).toEqual([
      'none',
      'human-session',
      'browser-operator',
      'owner-reauthenticated',
    ]);
    expect(AUTHORIZATION_SCOPES).toEqual([
      'public',
      'organization',
      'project',
      'execution',
      'self',
      'internal-service',
    ]);
    expect(AUTHORIZATION_PLANES).toEqual(['http', 'ws', 'sse', 'cli', 'mcp', 'workflow']);

    const constraints: PatScopeConstraints = {
      allowedProjectIds: ['project-open-a'],
      allowedPermissions: ['workflows:read'],
    };
    const patPrincipal: AuthenticatedPrincipal = {
      kind: 'pat',
      tokenId: 'tok_1',
      ownerUserId: 'usr_owner',
      tenantId: 'default',
      allowedProjectIds: constraints.allowedProjectIds,
      allowedPermissions: constraints.allowedPermissions,
    };
    const initiatingRef: InitiatingPrincipalRef = {
      tenantId: 'default',
      projectId: 'project-open-a',
      principalKind: patPrincipal.kind,
      principalId: patPrincipal.ownerUserId,
      credentialId: patPrincipal.tokenId,
      initiatorUserId: patPrincipal.ownerUserId,
      credentialConstraints: constraints,
      submittedExecutionCeiling: ['workflows:read'],
    };
    const req: AuthorizationRequest = {
      principal: patPrincipal,
      action: PERMISSIONS.WORKFLOWS_READ,
      plane: 'http' satisfies AuthorizationPlane,
      minimumAssurance: 'none' satisfies HumanAssurance,
      resource: {
        type: 'workflow',
        projectId: 'project-open-a',
        scope: 'project' satisfies AuthorizationScope,
      },
    };
    const decision: AuthorizationDecision = {
      allow: true,
      reason: 'granted',
      policyRevision: 4,
      authorityValidUntil: 1_900_000_000_000,
      effectivePermissions: ['workflows:read'],
    };
    const routeDecl: RouteAuthScopeDeclaration = {
      method: 'GET',
      url: '/api/v1/plugins',
      scope: 'project',
      requiredPermissions: [PERMISSIONS.PLUGINS_READ],
    };

    expect(initiatingRef.credentialId).toBe('tok_1');
    expect(req.action).toBe('workflows:read');
    expect(decision.policyRevision).toBe(4);
    expect(routeDecl.scope).toBe('project');
  });
});

describe('Identity shape', () => {
  it('carries userId, tenantId, and type (user|machine)', () => {
    const user: Identity = { userId: 'u1', tenantId: 't1', type: 'user' };
    const machine: Identity = { userId: 'm1', tenantId: 't1', type: 'machine' };
    expectTypeOf(user.type).toEqualTypeOf<'user' | 'machine'>();
    expect(user.userId).toBe('u1');
    expect(machine.type).toBe('machine');
  });

  it('does NOT include role, scopes, or permissions (CD-7, ADR principle 3)', () => {
    // @ts-expect-error — role must not be part of Identity.
    const bad1: Identity = { userId: 'u', tenantId: 't', type: 'user', role: 'admin' };
    // @ts-expect-error — scopes must not be part of Identity.
    const bad2: Identity = { userId: 'u', tenantId: 't', type: 'user', scopes: [] };
    void bad1;
    void bad2;
  });
});

describe('Resource and PolicyContext shapes', () => {
  it('Resource has type, optional id and tenantId', () => {
    const r1: Resource = { type: 'invite' };
    const r2: Resource = { type: 'user', id: 'u1', tenantId: 't1' };
    expect(r1.type).toBe('invite');
    expect(r2.id).toBe('u1');
  });

  it('PolicyContext is an open record', () => {
    const ctx: PolicyContext = { ip: '1.2.3.4', ua: 'test' };
    expect(ctx.ip).toBe('1.2.3.4');
  });
});

describe('Required exports surface', () => {
  it('lists all auth contract names at the entrypoint', async () => {
    const mod = await import('../index.js');
    expect(mod).toHaveProperty('PERMISSIONS');
    expect(mod).toHaveProperty('WILDCARD_PERMISSION');
    expect(mod).toHaveProperty('pluginAccessPermissionId');
    expect(mod).toHaveProperty('pluginCapabilityPermissionId');
    expect(mod).toHaveProperty('resolvePluginPermissionId');
    expect(mod).toHaveProperty('permissionSetAllows');
  });
});
