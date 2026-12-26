import { describe, expect, it, vi } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import {
  AutomationGrantConflictError,
  AutomationGrantsStore,
} from '../automation-grants-store.js';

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

  it('V3-03: createGrantOnly inserts once at rev 1, rejects duplicate automation or grantId with 409, and leaves winner untouched', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new AutomationGrantsStore(docs);

    const first = await store.createGrantOnly({
      grantId: 'grant_A',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_1',
      trigger: 'event',
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:read'],
      configuredByUserId: 'admin_a',
    });
    expect(first).toMatchObject({
      grantId: 'grant_A',
      revision: 1,
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:read'],
      configuredByUserId: 'admin_a',
    });

    // Second createGrantOnly for same automation with different grantId throws 409 and leaves grant_A at rev 1
    let conflictErr: unknown;
    try {
      await store.createGrantOnly({
        grantId: 'grant_B',
        tenantId: 'tenant-1',
        projectId: 'proj_1',
        automationId: 'sub_1',
        trigger: 'event',
        allowedPluginIds: ['evil'],
        allowedPermissions: ['workflows:write'],
        configuredByUserId: 'admin_b',
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeInstanceOf(AutomationGrantConflictError);
    expect(conflictErr).toMatchObject({
      code: 'AUTOMATION_GRANT_CONFLICT',
      statusCode: 409,
    });

    const intact = await store.getGrant('tenant-1', 'grant_A');
    expect(intact).toMatchObject({
      grantId: 'grant_A',
      revision: 1,
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:read'],
      configuredByUserId: 'admin_a',
    });
    expect(await store.getGrant('tenant-1', 'grant_B')).toBeNull();

    // Duplicate grantId for a different automation also rejects with 409
    await expect(
      store.createGrantOnly({
        grantId: 'grant_A',
        tenantId: 'tenant-1',
        projectId: 'proj_1',
        automationId: 'sub_2',
        trigger: 'event',
        allowedPluginIds: ['ops'],
        allowedPermissions: ['workflows:read'],
        configuredByUserId: 'admin_c',
      }),
    ).rejects.toMatchObject({
      code: 'AUTOMATION_GRANT_CONFLICT',
      statusCode: 409,
    });

    // Concurrent race bypassing pre-check: unique index guarantees exactly 1 winner and 1 conflict (409)
    const origFind = docs.find.bind(docs);
    let raceChecks = 0;
    let releaseRace!: () => void;
    const bothChecked = new Promise<void>((resolve) => {
      releaseRace = resolve;
    });
    const findSpy = vi.spyOn(docs, 'find').mockImplementation(async (...args) => {
      const result = await origFind(...args);
      if (raceChecks < 2) {
        raceChecks += 1;
        if (raceChecks === 2) {
          releaseRace();
        } else {
          await bothChecked;
        }
      }
      return result;
    });
    try {
      const outcomes = await Promise.allSettled([
        store.createGrantOnly({
          grantId: 'grant_race_1',
          tenantId: 'tenant-1',
          projectId: 'proj_1',
          automationId: 'sub_race',
          trigger: 'event',
          allowedPluginIds: ['alpha'],
          allowedPermissions: ['workflows:read'],
          configuredByUserId: 'user_1',
        }),
        store.createGrantOnly({
          grantId: 'grant_race_2',
          tenantId: 'tenant-1',
          projectId: 'proj_1',
          automationId: 'sub_race',
          trigger: 'event',
          allowedPluginIds: ['beta'],
          allowedPermissions: ['workflows:write'],
          configuredByUserId: 'user_2',
        }),
      ]);
      const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
      const rejected = outcomes.filter((o) => o.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toMatchObject({
        code: 'AUTOMATION_GRANT_CONFLICT',
        statusCode: 409,
      });
      const winner = await store.findByAutomation('tenant-1', 'proj_1', 'sub_race', 'event');
      expect(winner?.revision).toBe(1);
    } finally {
      findSpy.mockRestore();
    }
  });

  it('V3-04: updateGrantIfRevision atomically bumps revision on match and returns null on stale revision without mutating', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new AutomationGrantsStore(docs);

    const initial = await store.createGrantOnly({
      grantId: 'grant_cas',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_cas',
      trigger: 'event',
      allowedPluginIds: ['ops'],
      allowedPermissions: ['workflows:read'],
      configuredByUserId: 'orig_admin',
    });
    expect(initial.revision).toBe(1);

    // Winning writer advances rev 1 -> rev 2
    const winner = await store.updateGrantIfRevision('tenant-1', 'grant_cas', 1, {
      grantId: 'grant_cas',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_cas',
      trigger: 'event',
      allowedPluginIds: ['ops', 'security'],
      allowedPermissions: ['workflows:read', 'workflows:write'],
      shell: { allow: ['git status'], runtime: 'sandbox' },
      configuredByUserId: 'winner_admin',
    });
    expect(winner).toMatchObject({
      grantId: 'grant_cas',
      revision: 2,
      allowedPluginIds: ['ops', 'security'],
      allowedPermissions: ['workflows:read', 'workflows:write'],
      shell: { allow: ['git status'], runtime: 'sandbox' },
      configuredByUserId: 'winner_admin',
    });

    // Losing writer attempting to mutate against stale rev 1 is rejected cleanly with null
    const loser = await store.updateGrantIfRevision('tenant-1', 'grant_cas', 1, {
      grantId: 'grant_cas',
      tenantId: 'tenant-1',
      projectId: 'proj_1',
      automationId: 'sub_cas',
      trigger: 'event',
      allowedPluginIds: ['stale'],
      allowedPermissions: ['workflows:read'],
      configuredByUserId: 'loser_admin',
    });
    expect(loser).toBeNull();

    // Rev 2 grant remains completely intact
    expect(await store.getGrant('tenant-1', 'grant_cas')).toMatchObject({
      grantId: 'grant_cas',
      revision: 2,
      allowedPluginIds: ['ops', 'security'],
      allowedPermissions: ['workflows:read', 'workflows:write'],
      shell: { allow: ['git status'], runtime: 'sandbox' },
      configuredByUserId: 'winner_admin',
    });
  });
});
