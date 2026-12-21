import { describe, expect, it, vi } from 'vitest';
import { PermissionError } from '@kb-labs/plugin-contracts';
import type { PlatformServices, PermissionSpec } from '@kb-labs/plugin-contracts';
import { applyPluginGovernance } from '../pipeline.js';
import { normalizeExecutionScope } from '../execution-scope.js';

describe('plugin analytics governance', () => {
  it('throws PermissionError on ungranted read methods while stamping track scope', async () => {
    const track = vi.fn();
    const getEvents = vi.fn();
    const getDailyStats = vi.fn();
    const platform = { analytics: { track, identify: vi.fn(), flush: vi.fn(), getEvents, getDailyStats } } as unknown as PlatformServices;
    const permissions: PermissionSpec = { platform: { analytics: true } };
    const scope = normalizeExecutionScope({
      mode: 'secured',
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      actorType: 'plugin',
      principalId: 'publisher',
    });
    const governed = applyPluginGovernance(platform, permissions, 'publisher', [], undefined, undefined, scope);
    await governed.analytics.track('event', { count: 1, _tenantId: 'spoofed' });
    expect(track).toHaveBeenCalledWith('event', {
      count: 1,
      _tenantId: 'tenant-1',
      _projectId: 'proj-1',
      _principalId: 'publisher',
    });
    expect(() => governed.analytics.getEvents?.({} as never)).toThrow(PermissionError);
    expect(() => governed.analytics.getStats?.()).toThrow(PermissionError);
    expect(() => governed.analytics.getDailyStats?.({} as never)).toThrow(PermissionError);
  });

  it('denies ungranted app actors on analytics', () => {
    const platform = { analytics: { track: vi.fn(), identify: vi.fn(), flush: vi.fn() } } as unknown as PlatformServices;
    const appScope = normalizeExecutionScope({
      mode: 'secured',
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      actorType: 'app',
      principalId: 'my-app',
    });
    const governed = applyPluginGovernance(platform, {}, 'my-app', [], undefined, undefined, appScope);
    expect(() => governed.analytics.track).toThrow(PermissionError);
  });
});
