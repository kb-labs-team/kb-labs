import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { AutomationGrantsStore } from '../automation-grants-store.js';

describe('AutomationGrantsStore revision-fenced mutations (V3-03 / V3-04)', () => {
  it('deleteGrantIfRevision deletes only when revision matches', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new AutomationGrantsStore(docs);

    const created = await store.upsertGrant({
      grantId: 'grant_rev_del',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_1',
      trigger: 'event',
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:read'],
      configuredByUserId: 'admin_1',
    });
    expect(created.revision).toBe(1);

    // Wrong revision does not delete
    expect(await store.deleteGrantIfRevision('tenant-1', 'grant_rev_del', 99)).toBe(false);
    expect(await store.getGrant('tenant-1', 'grant_rev_del')).not.toBeNull();

    // Matching revision deletes atomically
    expect(await store.deleteGrantIfRevision('tenant-1', 'grant_rev_del', 1)).toBe(true);
    expect(await store.getGrant('tenant-1', 'grant_rev_del')).toBeNull();
  });

  it('restoreGrantIfRevision restores snapshot losslessly on matching revision and rejects stale rollback', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new AutomationGrantsStore(docs);

    await store.upsertGrant({
      grantId: 'grant_rev_restore',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_1',
      trigger: 'event',
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:read'],
      configuredByUserId: 'orig_admin',
    });
    const updated = await store.upsertGrant({
      grantId: 'grant_rev_restore',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_1',
      trigger: 'event',
      allowedPluginIds: ['ops', 'ci'],
      allowedPermissions: ['workflows:read', 'workflows:write'],
      shell: { allow: ['git status'], runtime: 'sandbox' },
      configuredByUserId: 'patch_admin',
    });
    expect(updated.revision).toBe(2);

    // Restore against matching revision (2) restores original permissions and unsets shell
    const restored = await store.restoreGrantIfRevision('tenant-1', 'grant_rev_restore', 2, {
      projectId: 'proj_1',
      automationId: 'sub_1',
      trigger: 'event',
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:read'],
      configuredByUserId: 'orig_admin',
    });
    expect(restored).toBe(true);

    const afterRestore = await store.getGrant('tenant-1', 'grant_rev_restore');
    expect(afterRestore).toMatchObject({
      grantId: 'grant_rev_restore',
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:read'],
      configuredByUserId: 'orig_admin',
      revision: 3,
    });
    expect(afterRestore?.shell).toBeUndefined();

    // Concurrent advance (revision 3 -> 4) causes stale rollback against revision 2 to fail without overwriting
    await store.upsertGrant({
      grantId: 'grant_rev_restore',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_1',
      trigger: 'event',
      allowedPluginIds: ['ops', 'security'],
      allowedPermissions: ['workflows:write'],
      configuredByUserId: 'winner_admin',
    });
    expect(
      await store.restoreGrantIfRevision('tenant-1', 'grant_rev_restore', 2, {
        projectId: 'proj_1',
        automationId: 'sub_1',
        trigger: 'event',
        allowedPluginIds: ['stale'],
        allowedPermissions: ['workflows:read'],
        configuredByUserId: 'loser_admin',
      }),
    ).toBe(false);
    expect(await store.getGrant('tenant-1', 'grant_rev_restore')).toMatchObject({
      allowedPluginIds: ['ops', 'security'],
      allowedPermissions: ['workflows:write'],
      configuredByUserId: 'winner_admin',
      revision: 4,
    });
  });
});
