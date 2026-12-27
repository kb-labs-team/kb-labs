import { describe, expect, it } from 'vitest';
import type { BaseDocument } from '@kb-labs/core-platform/adapters';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { HOST_TOKEN_HASH_PREFIX, HostStore, hashHostToken } from '../stores/host-store.js';

interface StoredTokenDoc extends BaseDocument {
  token: string;
  hostId: string;
  namespaceId: string;
}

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

  // case: S-383.5
  it('stores only SHA-256 verifiers for newly saved host tokens and removes them on delete', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new HostStore(docs);
    const rawToken = ['kbl', 'host', 'fixture', 'verifier'].join('_');

    await store.saveToken(rawToken, 'host-1', 'ns-1');

    const storedRows = await docs.find<StoredTokenDoc>('host_tokens', {});
    expect(storedRows).toHaveLength(1);
    expect(storedRows[0]?.token).toBe(hashHostToken(rawToken));
    expect(storedRows[0]?.token.startsWith(HOST_TOKEN_HASH_PREFIX)).toBe(true);
    expect(storedRows[0]?.token).not.toContain(rawToken);

    await expect(store.resolveToken(rawToken)).resolves.toEqual({
      hostId: 'host-1',
      namespaceId: 'ns-1',
    });

    await store.deleteToken(rawToken);
    await expect(store.resolveToken(rawToken)).resolves.toBeNull();
  });

  // case: S-383.5
  it('resolves legacy N-1 plaintext host_tokens rows and migrates them in place to sha256:<hex>', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new HostStore(docs);
    const legacyToken = ['kbl', 'host', 'fixture', 'legacy'].join('_');

    await docs.ensureCollection('host_tokens', { indexes: [{ path: 'token', unique: true }] });
    await docs.insertOne<StoredTokenDoc>('host_tokens', {
      token: legacyToken,
      hostId: 'h-legacy',
      namespaceId: 'ns-1',
    });

    await expect(store.resolveToken(legacyToken)).resolves.toEqual({
      hostId: 'h-legacy',
      namespaceId: 'ns-1',
    });

    const migratedRows = await docs.find<StoredTokenDoc>('host_tokens', {});
    expect(migratedRows).toHaveLength(1);
    expect(migratedRows[0]?.token).toBe(hashHostToken(legacyToken));
    expect(migratedRows[0]?.token).not.toBe(legacyToken);

    await store.save({
      hostId: 'h-legacy',
      name: 'Legacy Node',
      namespaceId: 'ns-1',
      capabilities: [],
      status: 'offline',
      lastSeen: 1,
      connections: [],
    });
    expect(await store.delete('h-legacy', 'ns-1')).toBe(true);
    await expect(store.resolveToken(legacyToken)).resolves.toBeNull();
  });
});
