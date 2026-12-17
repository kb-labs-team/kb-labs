import { describe, expect, it, vi } from 'vitest';
import { applyPluginGovernance } from '../pipeline.js';
import type { PlatformServices, PermissionSpec } from '@kb-labs/plugin-contracts';

describe('plugin analytics governance', () => {
  it('keeps publication available while hiding raw reads and read capabilities without a grant', async () => {
    const track = vi.fn();
    const getEvents = vi.fn();
    const getDailyStats = vi.fn();
    const platform = { analytics: { track, identify: vi.fn(), flush: vi.fn(), getEvents, getDailyStats } } as unknown as PlatformServices;
    const permissions: PermissionSpec = { platform: { analytics: true } };
    const governed = applyPluginGovernance(platform, permissions, 'publisher');
    await governed.analytics.track('event', { count: 1 });
    expect(track).toHaveBeenCalledWith('event', { count: 1 });
    expect(governed.analytics.getEvents).toBeUndefined();
    expect(governed.analytics.getDailyStats).toBeUndefined();
  });
});
