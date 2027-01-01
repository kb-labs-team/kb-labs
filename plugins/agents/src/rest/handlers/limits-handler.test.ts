import { describe, expect, it, vi } from 'vitest';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';

const sharedCache = new InMemoryCache();

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: vi.fn(async () => ({})),
    useCache: vi.fn(() => sharedCache),
  };
});

import { limitsHandler } from './limits-handler.js';

describe('rest/handlers/limits-handler', () => {
  it('returns empty snapshots in secured mode without probing', async () => {
    const ctx = {
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      cwd: '/tmp/proj-1',
      hostContext: { securedMode: true },
      caller: { userId: 'user-1' },
    } as unknown as PluginContextV3;

    const result = await limitsHandler.execute(ctx, { query: { backendId: 'agy' } } as RestInput);
    expect(result.schemaVersion).toBe(1);
    expect(result.snapshots).toEqual([]);
    expect(result.effective.state).toBe('unknown');
  });

  it('returns normalized schemaVersion:1 limits envelope in local mode', async () => {
    const ctx = {
      tenantId: 'local',
      projectId: 'proj-local',
      cwd: '/tmp/proj-local',
      hostContext: { securedMode: false },
      caller: { userId: 'local-operator' },
    } as unknown as PluginContextV3;

    const result = await limitsHandler.execute(ctx, { query: { backendId: 'native' } } as RestInput);
    expect(result.schemaVersion).toBe(1);
    expect(Array.isArray(result.snapshots)).toBe(true);
    expect(['available', 'exhausted', 'unknown']).toContain(result.effective.state);
  });
});
