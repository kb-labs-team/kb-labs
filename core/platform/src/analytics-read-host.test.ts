import { describe, expect, it, vi } from 'vitest';
import { AnalyticsReadHost, bindPluginAnalytics, issueAnalyticsReadScope } from './analytics-read-host.js';
import { AdapterUnavailableError } from './errors.js';
import type { IAnalytics, StatsQuery } from './adapters/analytics.js';

const query: StatsQuery = {
  type: ['llm.completion.completed', 'llm.stream.completed'],
  from: '2026-11-01T00:00:00.000Z',
  to: '2026-11-30T23:59:59.999Z',
  groupBy: 'day', breakdownBy: 'payload.model',
  metrics: ['pricedCostUsd', 'pricedCount', 'totalTokens'],
};

describe('governed analytics aggregates', () => {
  // case: S-370.4
  it('allows only bounded run-category aggregates', async () => {
    const getDailyStats = vi.fn().mockResolvedValue([]);
    const host = new AnalyticsReadHost({ track: vi.fn(), identify: vi.fn(), flush: vi.fn(), getDailyStats });
    const scope = issueAnalyticsReadScope({ pluginId: 'usage', types: ['llm.completion.completed', 'llm.stream.completed'] });
    const runQuery: StatsQuery = { ...query, payloadRunId: 'run-1', breakdownBy: 'payload.usageCategory',
      metrics: [...query.metrics!, 'usageCount'] };
    await host.getDailyStats(scope, runQuery);
    expect(getDailyStats).toHaveBeenCalledWith(runQuery);
    await expect(host.getDailyStats(scope, { ...runQuery, payloadRunId: undefined })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(host.getDailyStats(scope, { ...runQuery, payloadRunId: "' OR 1=1" })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  // case: S-121.10
  it('binds the declared event types and forwards only the approved aggregate query', async () => {
    const getDailyStats = vi.fn().mockResolvedValue([{ date: '2026-11-01', count: 2 }]);
    const analytics: IAnalytics = { track: vi.fn(), identify: vi.fn(), flush: vi.fn(), getDailyStats };
    const host = new AnalyticsReadHost(analytics);
    const scope = issueAnalyticsReadScope({ pluginId: 'usage', types: ['llm.completion.completed', 'llm.stream.completed'] });
    await expect(host.getDailyStats(scope, query)).resolves.toEqual([{ date: '2026-11-01', count: 2 }]);
    expect(getDailyStats).toHaveBeenCalledWith(query);
    await expect(host.getDailyStats(scope, { ...query, type: 'private.event' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(host.getDailyStats(scope + 'forged', query)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(getDailyStats).toHaveBeenCalledTimes(1);
  });

  // case: S-121.10
  it('rejects unbounded and non-aggregate queries before touching the adapter', async () => {
    const getDailyStats = vi.fn();
    const host = new AnalyticsReadHost({ track: vi.fn(), identify: vi.fn(), flush: vi.fn(), getDailyStats });
    const scope = issueAnalyticsReadScope({ pluginId: 'usage', types: ['llm.completion.completed', 'llm.stream.completed'] });
    for (const invalid of [
      { ...query, from: undefined },
      { ...query, from: '2025-01-01T00:00:00.000Z' },
      { ...query, to: 'invalid' },
      { ...query, from: '2026-12-01T00:00:00.000Z' },
      { ...query, groupBy: 'hour' as const },
      { ...query, breakdownBy: 'payload.secret' },
      { ...query, metrics: ['secret'] },
      { ...query, source: 'other' },
      { ...query, limit: 1 },
      { ...query, type: [] },
    ]) {
      await expect(host.getDailyStats(scope, invalid)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(getDailyStats).not.toHaveBeenCalled();
  });

  it('reports an unsupported adapter without returning fabricated results', async () => {
    const host = new AnalyticsReadHost({ track: vi.fn(), identify: vi.fn(), flush: vi.fn() });
    const scope = issueAnalyticsReadScope({ pluginId: 'usage', types: ['llm.completion.completed', 'llm.stream.completed'] });
    await expect(host.getDailyStats(scope, query)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

describe('bindPluginAnalytics', () => {
  it('does not eagerly access analytics methods on a degraded proxy until invoked', () => {
    const unavailable = new AdapterUnavailableError('analytics', 'load-failed', 'analytics unavailable');
    const throwingProxy = new Proxy(Object.create(null) as IAnalytics, {
      get(_target, property) {
        if (property === 'then' || typeof property === 'symbol') { return undefined; }
        throw unavailable;
      },
    });
    const host = new AnalyticsReadHost({ track: vi.fn(), identify: vi.fn(), flush: vi.fn() });

    const bound = bindPluginAnalytics(throwingProxy, host, 'scope-token');
    expect(typeof bound.track).toBe('function');
    expect(typeof bound.identify).toBe('function');
    expect(typeof bound.flush).toBe('function');

    expect(() => bound.track('event.name', { a: 1 })).toThrow(AdapterUnavailableError);
    expect(() => bound.identify('user-1')).toThrow(AdapterUnavailableError);
    expect(() => bound.flush()).toThrow(AdapterUnavailableError);
  });

  it('forwards track, identify, and flush lazily to the underlying analytics adapter', async () => {
    const analytics: IAnalytics = {
      track: vi.fn(async () => {}),
      identify: vi.fn(async () => {}),
      flush: vi.fn(async () => {}),
    };
    const host = new AnalyticsReadHost(analytics);

    const bound = bindPluginAnalytics(analytics, host, 'scope-token');
    await bound.track('evt', { ok: true });
    await bound.identify('u1', { role: 'dev' });
    await bound.flush();

    expect(analytics.track).toHaveBeenCalledWith('evt', { ok: true });
    expect(analytics.identify).toHaveBeenCalledWith('u1', { role: 'dev' });
    expect(analytics.flush).toHaveBeenCalledTimes(1);
  });
});
