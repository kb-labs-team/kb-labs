import { beforeEach, describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import { PlatformAppsStore } from '../platform-apps-store.js';

interface RawPlatformAppDoc extends BaseDocument {
  appId: string;
  tokenHash?: string;
}

describe('PlatformAppsStore', () => {
  let docs: IDocumentDatabase;
  let store: PlatformAppsStore;
  let now: number;

  beforeEach(() => {
    docs = createInMemoryDocumentDatabase();
    now = 1_000;
    store = new PlatformAppsStore(docs, () => now);
  });

  // case: S-383.3
  it('stores only a SHA-256 tokenHash, defaults projectId to _platform, lists without hashes, and expires apps', async () => {
    const created = await store.create({
      name: 'billing-worker',
      tenantId: 'tenant-a',
      manifestPermissions: { platform: { cache: { namespaces: ['billing:'] } } },
      createdBy: 'admin-1',
      ttlMs: 5_000,
    });

    expect(created.token).toMatch(/^kbl_app_/);
    expect(created.record.appId).toMatch(/^app_/);
    expect(created.record.projectId).toBe('_platform');
    expect(created.record).not.toHaveProperty('tokenHash');

    // Verify raw document stores tokenHash and never plaintext token
    const rawDocs = await docs.find<RawPlatformAppDoc>('platform_apps', { appId: { $eq: created.record.appId } });
    expect(rawDocs).toHaveLength(1);
    expect(typeof rawDocs[0]?.tokenHash).toBe('string');
    expect(rawDocs[0]?.tokenHash).not.toBe(created.token);
    expect(JSON.stringify(rawDocs[0])).not.toContain(created.token);

    expect(await store.findActive(created.token)).toMatchObject(created.record);
    expect(await store.findActive('kbl_pat_wrong-prefix')).toBeNull();
    expect(await store.findActive('kbl_app_missing')).toBeNull();

    const listed = await store.listByTenant('tenant-a');
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject(created.record);
    expect(listed[0]).not.toHaveProperty('tokenHash');
    expect(await store.listByTenant('tenant-b')).toEqual([]);

    expect(await store.getById(created.record.appId, 'tenant-a')).toMatchObject(created.record);
    expect(await store.getById(created.record.appId, 'tenant-b')).toBeNull();

    now = 6_000;
    expect(await store.findActive(created.token)).toBeNull();
  });

  // case: S-383.3
  it('validates projectId format and rejects traversal/invalid characters', async () => {
    for (const bad of ['..', '.', 'proj/a', 'proj\\a', 'has space', 'a:b']) {
      await expect(store.create({
        name: 'bad-app',
        tenantId: 'tenant-a',
        projectId: bad,
        manifestPermissions: {},
        createdBy: 'admin-1',
      })).rejects.toThrow(/Invalid projectId/);
    }

    const ok = await store.create({
      name: 'good-app',
      tenantId: 'tenant-a',
      projectId: 'proj_1.alpha-beta',
      manifestPermissions: {},
      createdBy: 'admin-1',
    });
    expect(ok.record.projectId).toBe('proj_1.alpha-beta');
  });

  // case: S-383.3
  it('scopes revocation to tenant and immediately invalidates the app token', async () => {
    const created = await store.create({
      name: 'sync-app',
      tenantId: 'tenant-a',
      manifestPermissions: {},
      createdBy: 'admin-1',
    });

    expect(await store.revoke(created.record.appId, 'tenant-b')).toBe(false);
    expect(await store.findActive(created.token)).not.toBeNull();

    expect(await store.revoke(created.record.appId, 'tenant-a')).toBe(true);
    expect(await store.revoke(created.record.appId, 'tenant-a')).toBe(false);
    expect(await store.findActive(created.token)).toBeNull();
  });
});
