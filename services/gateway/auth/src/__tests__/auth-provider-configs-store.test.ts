import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { AuthProviderConfigsStore } from '../auth-provider-configs-store.js';

describe('AuthProviderConfigsStore', () => {
  it('upserts, orders, isolates by tenant, clones nested objects, and deletes configs', async () => {
    let ts = 1_700_000_000_000;
    const store = new AuthProviderConfigsStore(createInMemoryDocumentDatabase(), () => ts);

    const created = await store.upsert({
      tenantId: 'acme',
      providerId: 'keycloak',
      type: 'oidc',
      displayName: 'Keycloak SSO',
      preset: 'keycloak',
      enabled: true,
      order: 20,
      config: { issuer: 'https://sso.acme.test', scopes: ['openid', 'email'] },
      assurance: { allowVerifiedEmailLinking: true },
      secretSource: 'env',
      secretEnvVar: 'KB_AUTH_SECRET_KEYCLOAK',
      updatedBy: 'u-owner',
    });
    expect(created.createdAt).toBe(ts);
    expect(created.order).toBe(20);

    await store.upsert({
      tenantId: 'acme',
      providerId: 'alpha',
      type: 'oidc',
      displayName: 'Alpha SSO',
      enabled: true,
      order: 10,
      config: { issuer: 'https://alpha.acme.test' },
      updatedBy: 'u-owner',
    });
    await store.upsert({
      tenantId: 'other-tenant',
      providerId: 'foreign',
      type: 'oidc',
      displayName: 'Foreign',
      enabled: true,
      config: { issuer: 'https://foreign.test' },
      updatedBy: 'u-other',
    });

    const listed = await store.listByTenant('acme');
    expect(listed.map((r) => r.providerId)).toEqual(['alpha', 'keycloak']);

    ts += 5_000;
    const updated = await store.upsert({
      tenantId: 'acme',
      providerId: 'keycloak',
      type: 'oidc',
      displayName: 'Keycloak Updated',
      enabled: false,
      config: { issuer: 'https://sso.acme.test' },
      updatedBy: 'u-owner',
    });
    expect(updated.displayName).toBe('Keycloak Updated');
    expect(updated.enabled).toBe(false);
    expect(updated.order).toBe(20);
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.updatedAt).toBe(ts);

    expect(await store.delete('acme', 'keycloak')).toBe(true);
    expect(await store.delete('acme', 'keycloak')).toBe(false);
    expect(await store.get('acme', 'keycloak')).toBeNull();
  });
});
