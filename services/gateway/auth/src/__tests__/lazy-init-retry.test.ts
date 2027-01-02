import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import type { IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import { ApiTokensStore } from '../api-tokens-store.js';
import { PolicyRevisionsStore } from '../policy-revisions-store.js';
import { SessionsStore } from '../sessions-store.js';
import { UsersStore } from '../users-store.js';

function createFailOnceDocs(): IDocumentDatabase {
  const base = createInMemoryDocumentDatabase();
  const seen = new Set<string>();
  const origEnsure = base.ensureCollection.bind(base);
  base.ensureCollection = async (name, opts) => {
    if (!seen.has(name)) {
      seen.add(name);
      throw new Error(`transient ensureCollection failure for ${name}`);
    }
    return origEnsure(name, opts);
  };
  return base;
}

describe('gateway/auth lazy store initialisation retry', () => {
  // case: S-280.15
  it('retries ensureCollection after a transient rejection on UsersStore', async () => {
    const store = new UsersStore(createFailOnceDocs());
    await expect(store.getById('u1')).rejects.toThrow(/transient ensureCollection failure/);
    const created = await store.create({
      userId: 'u1',
      tenantId: 'tenant-a',
      email: 'alice@example.com',
      status: 'active',
    });
    expect(created.userId).toBe('u1');
    await expect(store.getById('u1')).resolves.toMatchObject({ email: 'alice@example.com' });
  });

  // case: S-280.15
  it('retries ensureCollection after a transient rejection on SessionsStore', async () => {
    const store = new SessionsStore(createFailOnceDocs(), {
      refreshTtlMs: 60_000,
      graceWindowMs: 5_000,
    });
    // SessionsStore initializes two collections; each transient failure resets initialised.
    await expect(store.ensureSchema()).rejects.toThrow(/transient ensureCollection failure.*session_families/);
    await expect(store.ensureSchema()).rejects.toThrow(/transient ensureCollection failure.*refresh_tokens/);
    await expect(store.ensureSchema()).resolves.toBeUndefined();
  });

  // case: S-280.15
  it('retries ensureCollection after a transient rejection on ApiTokensStore', async () => {
    const store = new ApiTokensStore(createFailOnceDocs());
    await expect(store.ensureSchema()).rejects.toThrow(/transient ensureCollection failure/);
    await expect(store.ensureSchema()).resolves.toBeUndefined();
    const { record } = await store.create({
      userId: 'u1',
      tenantId: 'tenant-a',
      name: 'ci-token',
      allowedPermissions: ['read'],
    });
    expect(record.tokenId).toBeTruthy();
  });

  // case: S-280.15
  it('retries ensureCollection after a transient rejection on PolicyRevisionsStore', async () => {
    const store = new PolicyRevisionsStore(createFailOnceDocs());
    await expect(store.ensureSchema()).rejects.toThrow(/transient ensureCollection failure/);
    await expect(store.ensureSchema()).resolves.toBeUndefined();
    await expect(store.initializeForNewTenant('tenant-a')).resolves.toBe(1);
  });
});
