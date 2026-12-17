import { describe, expect, it, vi } from 'vitest';
import { mockLogger } from '@kb-labs/shared-testing';
import { WorkflowHostService, type WorkflowHostServiceOptions } from '../host/workflow-host-service.js';
import { CronMutationRefusedError } from '../cron-discovery.js';

describe('cron change activity', () => {
  // case: S-361.5
  it('publishes only effective changes after successful writes', async () => {
    const job = { id: 'nightly', name: 'Nightly', source: 'user', enabled: true };
    const setUserCronEnabled = vi.fn(async (_id: string, enabled: boolean) => {
      await Promise.resolve();
      job.enabled = enabled;
    });
    const publishCronChange = vi.fn(async () => {});
    const host = new WorkflowHostService({
      engine: { publishCronChange }, logger: mockLogger(),
      cronScheduler: { getJob: () => job }, cronDiscovery: { setUserCronEnabled },
    } as unknown as WorkflowHostServiceOptions);
    await Promise.all([
      host.setCronEnabled('nightly', false, 'tenant'),
      host.setCronEnabled('nightly', false, 'tenant'),
    ]);
    await host.setCronEnabled('nightly', true, 'tenant');
    job.source = 'plugin';
    await expect(host.setCronEnabled('nightly', false, 'tenant')).rejects.toBeInstanceOf(CronMutationRefusedError);
    expect(setUserCronEnabled).toHaveBeenCalledTimes(2);
    expect(publishCronChange.mock.calls).toEqual([
      ['nightly', 'Nightly', false, 'tenant'],
      ['nightly', 'Nightly', true, 'tenant'],
    ]);
  });
});
