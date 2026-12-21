import { describe, expect, it, vi } from 'vitest';
import { PermissionError } from '@kb-labs/plugin-contracts';
import type { IPlatformAdapters } from '@kb-labs/core-platform';
import { computeAllowedIpcAdapters, createHostGovernedIpcPlatform } from '../host-ipc-governance.js';
import { sanitizeChildEnv, assertSafeChildEnvOverrides } from '../../sandbox/sanitize-env.js';
import { createMockPlatform } from '../../__tests__/test-mocks.js';

describe('Track 8B IPC governance and env sanitization', () => {
  it('requires host-issued scopes for analyticsReadHost and activityHost in allowlist and pins calls', async () => {
    const baseDescriptor = {
      hostType: 'rest' as const,
      pluginId: 'plugin-a',
      pluginVersion: '1.0.0',
      requestId: 'req-1',
      mode: 'secured' as const,
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      userId: 'alice',
      permissions: {
        platform: {
          analyticsRead: { types: ['llm.complete'] },
          activity: { read: true },
        },
      },
      hostContext: {
        host: 'rest' as const,
        method: 'GET',
        path: '/test',
        requestId: 'req-1',
        traceId: 'trace-1',
        securedMode: true,
      },
    };

    // Without descriptor scopes, allowlist omits host-scoped adapters and wrappers are not exposed
    expect(computeAllowedIpcAdapters(baseDescriptor.permissions, baseDescriptor)).toEqual(['logger']);

    const activityCall = vi.fn(async () => ({ ok: true }));
    const getDailyStats = vi.fn(async () => []);
    const getEvents = vi.fn(async () => ({ events: [], total: 0, hasMore: false }));
    const getStats = vi.fn(async () => ({
      totalEvents: 0,
      byType: {},
      bySource: {},
      byActor: {},
      timeRange: { from: '', to: '' },
      persistence: { kind: 'durable' as const },
    }));
    const getEventTypeStats = vi.fn(async () => []);

    const rawPlatform: IPlatformAdapters = {
      ...(createMockPlatform() as unknown as IPlatformAdapters),
      analytics: {
        track: vi.fn(async () => {}),
        identify: vi.fn(async () => {}),
        flush: vi.fn(async () => {}),
      },
      activityHost: { call: activityCall },
      analyticsReadHost: { getDailyStats, getEvents, getStats, getEventTypeStats },
    };

    const unscoped = createHostGovernedIpcPlatform(rawPlatform, baseDescriptor);
    expect(unscoped.allowedAdapters).not.toContain('activityHost');
    expect(unscoped.allowedAdapters).not.toContain('analyticsReadHost');
    expect(unscoped.governed.activityHost).toBeUndefined();
    expect(unscoped.governed.analyticsReadHost).toBeUndefined();

    // With scopes, calls ignore any client-supplied scope and pin to descriptor scopes
    const scopedDescriptor = {
      ...baseDescriptor,
      activityScope: 'host-activity-scope',
      analyticsReadScope: 'host-analytics-scope',
    };
    const scoped = createHostGovernedIpcPlatform(rawPlatform, scopedDescriptor);
    expect(scoped.allowedAdapters).toEqual(expect.arrayContaining(['activityHost', 'analyticsReadHost']));
    expect(scoped.governed.activityHost).not.toBe(rawPlatform.activityHost);
    expect(scoped.governed.analyticsReadHost).not.toBe(rawPlatform.analyticsReadHost);

    await scoped.governed.activityHost!.call('spoofed-scope', 'activity.read', { id: '1' });
    expect(activityCall).toHaveBeenCalledWith('host-activity-scope', 'activity.read', { id: '1' });

    await scoped.governed.analyticsReadHost!.getDailyStats('spoofed-1', {} as never);
    await scoped.governed.analyticsReadHost!.getEvents('spoofed-2', {} as never);
    await scoped.governed.analyticsReadHost!.getStats('spoofed-3');
    await scoped.governed.analyticsReadHost!.getEventTypeStats('spoofed-4', { from: '2026-01-01', to: '2026-01-02' });
    expect(getDailyStats).toHaveBeenCalledWith('host-analytics-scope', {});
    expect(getEvents).toHaveBeenCalledWith('host-analytics-scope', {});
    expect(getStats).toHaveBeenCalledWith('host-analytics-scope');
    expect(getEventTypeStats).toHaveBeenCalledWith('host-analytics-scope', { from: '2026-01-01', to: '2026-01-02' });
  });

  it('wraps config to descriptor.configSection and blocks getRawConfig()', async () => {
    const getConfig = vi.fn(async (productId: string) => ({ productId }));
    const getRawConfig = vi.fn(async () => ({ secret: true }));
    const rawPlatform: IPlatformAdapters = {
      ...(createMockPlatform() as unknown as IPlatformAdapters),
      config: { getConfig, getRawConfig },
    };

    const { governed, allowedAdapters } = createHostGovernedIpcPlatform(rawPlatform, {
      hostType: 'rest',
      pluginId: 'plugin-a',
      pluginVersion: '1.0.0',
      requestId: 'req-cfg',
      mode: 'secured',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      userId: 'alice',
      configSection: 'mind',
      permissions: {},
      hostContext: { host: 'rest', method: 'GET', path: '/x', requestId: 'req-cfg', traceId: 't-1', securedMode: true },
    });

    expect(allowedAdapters).toContain('config');
    await expect(governed.config.getConfig('mind', 'default')).resolves.toEqual({ productId: 'mind' });
    await expect(governed.config.getConfig('gateway')).rejects.toThrow(PermissionError);
    await expect(governed.config.getRawConfig()).rejects.toThrow(PermissionError);
    expect(getRawConfig).not.toHaveBeenCalled();
  });

  it('wraps invoke with exact and trailing wildcard allowlist checks', async () => {
    const call = vi.fn(async (req) => ({ success: true, data: req.pluginId }));
    const isAvailable = vi.fn(async () => true);
    const rawPlatform: IPlatformAdapters = {
      ...(createMockPlatform() as unknown as IPlatformAdapters),
      invoke: { call, isAvailable },
    };

    const { governed } = createHostGovernedIpcPlatform(rawPlatform, {
      hostType: 'rest',
      pluginId: 'plugin-a',
      pluginVersion: '1.0.0',
      requestId: 'req-inv',
      mode: 'secured',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      userId: 'alice',
      permissions: { invoke: { allow: ['exact-plugin', 'allowed/*'] } },
      hostContext: { host: 'rest', method: 'GET', path: '/x', requestId: 'req-inv', traceId: 't-1', securedMode: true },
    });

    await expect(governed.invoke.call({ pluginId: 'exact-plugin', command: 'run' })).resolves.toEqual({
      success: true,
      data: 'exact-plugin',
    });
    await expect(governed.invoke.call({ pluginId: 'allowed/sub', command: 'run' })).resolves.toEqual({
      success: true,
      data: 'allowed/sub',
    });
    await expect(governed.invoke.call({ pluginId: 'forbidden', command: 'run' })).rejects.toThrow(PermissionError);
    await expect(governed.invoke.isAvailable('allowed/x')).resolves.toBe(true);
    await expect(governed.invoke.isAvailable('forbidden')).rejects.toThrow(PermissionError);
  });

  it('narrows stateOnlyCache to the current execution userId', async () => {
    const rawPlatform = createMockPlatform() as unknown as IPlatformAdapters;
    rawPlatform.cache.get = vi.fn(async () => null) as never;
    const { governed } = createHostGovernedIpcPlatform(rawPlatform, {
      hostType: 'rest',
      pluginId: 'plugin-a',
      pluginVersion: '1.0.0',
      requestId: 'req-st',
      mode: 'secured',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      userId: 'alice',
      permissions: { state: { namespaces: ['my:*'] } },
      hostContext: { host: 'rest', method: 'GET', path: '/x', requestId: 'req-st', traceId: 't-1', securedMode: true },
    });

    await expect(governed.cache.get('state:cursor')).resolves.toBeNull();
    await expect(governed.cache.get('u:alice/state:pref')).resolves.toBeNull();
    await expect(governed.cache.get('u:bob/state:pref')).rejects.toThrow(PermissionError);
    await expect(governed.cache.get('u:alice/other:key')).rejects.toThrow(PermissionError);
  });

  it('strips newly added secrets/SOPS prefixes and blocks shell/git override hijacks', () => {
    const sanitized = sanitizeChildEnv({
      SAFE: '1',
      KB_AUTH_SECRET: 'a',
      KB_PROJECT_RUNTIME_TOKEN: 'b',
      KB_RUNTIME_TOKEN: 'c',
      GATEWAY_BOOTSTRAP_ADMIN_PASSWORD: 'd',
      SOPS_AGE_KEY: 'e',
      sops_age_key_file: 'f',
    });
    expect(sanitized).toEqual({ SAFE: '1' });

    for (const key of ['SHELLOPTS', 'BASHOPTS', 'PS4', 'IFS', 'CDPATH', 'GIT_SSH', 'GIT_ASKPASS', 'GIT_EXTERNAL_DIFF', 'LESSOPEN', 'LESSCLOSE']) {
      expect(() => assertSafeChildEnvOverrides({ [key]: 'evil' })).toThrow(PermissionError);
    }
  });
});
