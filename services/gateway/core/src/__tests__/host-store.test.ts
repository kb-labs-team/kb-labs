import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { HostStore } from '../stores/host-store.js';

describe('HostStore', () => {
  // case: S-421.3
  it('persists and restores hardware, drainingAt, and leaseEpoch across reads', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new HostStore(docs);

    const hardware = {
      cpuCores: 16,
      memoryMb: 65536,
      diskGb: 500,
      gpu: {
        vendor: 'nvidia',
        model: 'L40S',
        vramMb: 49152,
        count: 2,
      },
      runtimes: ['docker' as const],
      arch: 'x64',
      os: 'linux',
    };

    await store.save({
      hostId: 'node-gpu-1',
      name: 'GPU Worker 1',
      namespaceId: 'ns-prod',
      capabilities: ['execution'],
      status: 'draining',
      lastSeen: 1_700_000_000_000,
      connections: [],
      hostType: 'cloud',
      projectIds: ['proj-ml'],
      hardware,
      drainingAt: 1_700_000_012_345,
      leaseEpoch: 7,
      createdAt: 1_700_000_000_000,
    });

    const reloaded = await store.get('node-gpu-1', 'ns-prod');
    expect(reloaded).not.toBeNull();
    expect(reloaded?.hardware).toEqual(hardware);
    expect(reloaded?.drainingAt).toBe(1_700_000_012_345);
    expect(reloaded?.leaseEpoch).toBe(7);

    const listed = await store.list('ns-prod');
    expect(listed).toHaveLength(1);
    expect(listed[0]?.hardware).toEqual(hardware);
    expect(listed[0]?.drainingAt).toBe(1_700_000_012_345);
    expect(listed[0]?.leaseEpoch).toBe(7);

    // Clearing drainingAt removes it cleanly on subsequent read
    await store.save({
      ...reloaded!,
      drainingAt: undefined,
      leaseEpoch: 8,
    });
    const cleared = await store.get('node-gpu-1', 'ns-prod');
    expect(cleared?.drainingAt).toBeUndefined();
    expect(cleared?.leaseEpoch).toBe(8);
    expect(cleared?.hardware).toEqual(hardware);
  });
});
