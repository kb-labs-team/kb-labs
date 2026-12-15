import { describe, expect, it, vi } from 'vitest';
import { ActivityService } from '@kb-labs/core-platform';
import { InMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { trackMarketplaceInstall } from '../marketplace-install-activity.js';

const context = { tenantId: 'tenant', projectId: 'project-a', actorId: 'user', actorType: 'shared' as const, permissions: ['activity.read', 'activity.publish', 'activity.update'] };

describe('Marketplace install Activity', () => {
  // case: S-182.12
  it('records the outcome in the original project and omits unsafe specifications', async () => {
    const activity = new ActivityService(new InMemoryDocumentDatabase());
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const startedGate = new Promise<void>(resolve => { started = resolve; });
    const install = trackMarketplaceInstall(activity, context, '@kb-labs/commit@1.2.3', async () => {
      started();
      await gate;
      return 'installed';
    });
    await startedGate;
    const live = await activity.execute(context, 'activity.snapshot', { view: 'live' });
    expect(live.records).toHaveLength(1);
    const other = await activity.execute({ ...context, projectId: 'project-b' }, 'activity.snapshot', { view: 'live' });
    expect(other.records).toHaveLength(0);
    release();
    await expect(install).resolves.toBe('installed');
    const history = await activity.execute(context, 'activity.snapshot', { view: 'history' });
    expect(history.records[0]).toMatchObject({ title: 'Install @kb-labs/commit@1.2.3', status: 'completed' });
    await expect(trackMarketplaceInstall(activity, context, 'https://user:secret@example.com/pkg', async () => {
      throw new Error('secret failure');
    })).rejects.toThrow('secret failure');
    const failed = await activity.execute(context, 'activity.snapshot', { view: 'history' });
    expect(JSON.stringify(failed)).not.toContain('secret');
    expect(failed.records).toEqual(expect.arrayContaining([expect.objectContaining({ title: 'Install plugin', status: 'failed' })]));
  });

  // case: S-182.12
  it('preserves the install result if Activity is unavailable', async () => {
    const activity = new ActivityService(new InMemoryDocumentDatabase());
    vi.spyOn(activity, 'execute').mockRejectedValue(new Error('storage unavailable'));
    await expect(trackMarketplaceInstall(activity, context, '@kb-labs/commit', async () => 'installed')).resolves.toBe('installed');
  });
});
