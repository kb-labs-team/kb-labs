/**
 * Tests for the identity provider loader (ADR-0020, Phase 1.13 / DD-3).
 *
 * The loader is the gateway-side analogue of the platform adapter loader:
 * config-driven, factory-based, with the built-in `email-password`
 * provider as the zero-config default — NOT hardcoded in bootstrap.
 *
 * Invariants under test:
 * - Empty / absent `providers` config → the built-in `email-password`
 *   provider is registered (the default door).
 * - An explicit `{ 'email-password': { type: 'email-password' } }` entry
 *   produces the same provider.
 * - A non-builtin `type` is treated as a package name; if it cannot be
 *   imported the loader **fails fast** (throws) rather than silently
 *   skipping — a misconfigured auth door must never boot half-open.
 * - Deps (the narrow ports) are injected into the built provider.
 * - Duplicate provider ids surface as a throw (via the registry).
 */

import { describe, expect, it } from 'vitest';
import bcrypt from 'bcryptjs';
import type {
  IdentityProviderDeps,
  IdentityUserPort,
  IdentityCredentialPort,
  IdentityUserRecord,
  IdentityCredentialRecord,
} from '@kb-labs/core-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { AuthProviderInstancesStore } from '../auth-provider-instances-store.js';
import { CredentialsStore } from '../credentials-store.js';
import { MembershipsStore } from '../memberships-store.js';
import { PolicyRevisionsStore } from '../policy-revisions-store.js';
import { runRbacStartupMigration } from '../rbac-migration.js';
import { RoleBindingsStore } from '../role-bindings-store.js';
import { RolesStore } from '../roles-store.js';
import { SecurityAuditStore } from '../security-audit-store.js';
import { UserIdentitiesStore } from '../user-identities-store.js';
import { UsersStore } from '../users-store.js';
import { loadIdentityProviders } from '../provider-loader.js';

const TENANT = 'tenant-a';

const noopLogger = {
  warn: () => {},
  info: () => {},
  error: () => {},
};

function makeDeps(overrides: Partial<IdentityProviderDeps> = {}): IdentityProviderDeps {
  const users: IdentityUserPort = {
    findByEmailTenant: async () => null,
  };
  const credentials: IdentityCredentialPort = {
    getCredential: async () => null,
  };
  return {
    users,
    credentials,
    tenantId: TENANT,
    bcryptCost: 4,
    logger: noopLogger,
    ...overrides,
  };
}

describe('loadIdentityProviders', () => {
  it('registers the built-in email-password provider when no providers are configured', async () => {
    const registry = await loadIdentityProviders(undefined, makeDeps());
    expect(registry.list()).toEqual([{ id: 'email-password', kind: 'password' }]);
  });

  it('treats an empty providers object the same as undefined (default door)', async () => {
    const registry = await loadIdentityProviders({}, makeDeps());
    expect(registry.list()).toEqual([{ id: 'email-password', kind: 'password' }]);
  });

  it('registers email-password from an explicit config entry', async () => {
    const registry = await loadIdentityProviders(
      { 'email-password': { type: 'email-password' } },
      makeDeps(),
    );
    const provider = registry.get('email-password');
    expect(provider?.kind).toBe('password');
  });

  it('fails fast when a configured non-builtin type cannot be imported', async () => {
    await expect(
      loadIdentityProviders(
        { corp: { type: '@kb-labs/identity-provider-does-not-exist-xyz' } },
        makeDeps(),
      ),
    ).rejects.toThrow();
  });

  it('injects the narrow ports into the built provider', async () => {
    // Build a real bcrypt hash so the provider's compare succeeds and we
    // prove the credential port was wired through.
    const hash = await bcrypt.hash('s3cret-passw0rd', 4);
    const user: IdentityUserRecord = {
      userId: 'u1',
      tenantId: TENANT,
      email: 'alice@example.com',
      status: 'active',
    };
    const cred: IdentityCredentialRecord = {
      userId: 'u1',
      providerId: 'email-password',
      hash,
    };

    let userLookups = 0;
    const users: IdentityUserPort = {
      findByEmailTenant: async (email, tenantId) => {
        userLookups += 1;
        return email === user.email && tenantId === TENANT ? user : null;
      },
    };
    const credentials: IdentityCredentialPort = {
      getCredential: async (userId, providerId) =>
        userId === 'u1' && providerId === 'email-password' ? cred : null,
    };

    const registry = await loadIdentityProviders(undefined, makeDeps({ users, credentials }));
    const provider = registry.get('email-password')!;
    const result = await provider.authenticate({
      email: 'alice@example.com',
      password: 's3cret-passw0rd',
    });

    expect(userLookups).toBe(1);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.email).toBe('alice@example.com');
      expect(result.externalId).toBe('u1');
    }
  });

  it('assembles the built-in oidc redirect provider from config', async () => {
    // The instance id is the config key (`corp`); the loader injects it so the
    // provider can self-identify and build its per-instance callback URL.
    const registry = await loadIdentityProviders(
      {
        corp: {
          type: 'oidc',
          issuer: 'https://idp.example.com',
          clientId: 'client-abc',
          clientSecret: 'shh',
        },
      },
      makeDeps(),
    );
    expect(registry.list()).toEqual([{ id: 'corp', kind: 'redirect' }]);
  });

  it('throws when two entries resolve to the same provider id', async () => {
    await expect(
      loadIdentityProviders(
        {
          a: { type: 'email-password' },
          b: { type: 'email-password' },
        },
        makeDeps(),
      ),
    ).rejects.toThrow(/already registered/);
  });

  it('aligns explicit email-password issuerOrDirectoryId with runRbacStartupMigration seed without conflict', async () => {
    const now = Date.now();
    const docs = createInMemoryDocumentDatabase();
    const users = new UsersStore(docs);
    const credentials = new CredentialsStore(docs);
    const memberships = new MembershipsStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    const roles = new RolesStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
    const authProviderInstances = new AuthProviderInstancesStore(docs, { policyRevisions });
    const userIdentities = new UserIdentitiesStore(docs, () => now);
    const audit = new SecurityAuditStore(docs, () => now);

    await users.create({
      userId: 'u-boot',
      tenantId: TENANT,
      email: 'admin@example.com',
      status: 'active',
      bootstrapManaged: true,
    });
    await credentials.setCredential({ userId: 'u-boot', providerId: 'email-password', hash: 'h1' });
    await memberships.addMembership({ userId: 'u-boot', tenantId: TENANT, groupId: 'tenant-admin' });

    await runRbacStartupMigration({
      docs,
      users,
      credentials,
      memberships,
      roles,
      roleBindings,
      policyRevisions,
      authProviderInstances,
      userIdentities,
      audit,
    });

    const registry = await loadIdentityProviders(
      {
        'email-password': { type: 'email-password' },
        corp: {
          type: 'oidc',
          issuer: 'https://idp.example.com',
          clientId: 'client-abc',
          clientSecret: 'shh',
        },
      },
      makeDeps(),
      { authProviderInstances },
    );

    expect(registry.list()).toEqual([
      { id: 'email-password', kind: 'password' },
      { id: 'corp', kind: 'redirect' },
    ]);
    const seeded = await authProviderInstances.getByProviderId(TENANT, 'email-password');
    expect(seeded?.issuerOrDirectoryId).toBe(`local:email-password:${TENANT}`);
  });
});
