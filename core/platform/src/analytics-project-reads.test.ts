import { describe, expect, it, vi } from 'vitest';
import { AnalyticsReadHost, issueAnalyticsReadScope } from './analytics-read-host.js';

describe('governed project analytics', () => {
  // case: S-121.15
  it('reads custom project events and strips payload unless explicitly granted', async () => {
    const getEvents = vi.fn(async () => ({ events: [{ id: '1', schema: 'kb.v1' as const, type: 'allowed', ts: '2026-01-01T00:00:00Z', ingestTs: '2026-01-01T00:00:00Z', source: { product: 'test', version: '1' }, runId: 'run', payload: { secret: 1 } }], total: 1, hasMore: false }));
    const host = new AnalyticsReadHost({ track: vi.fn(), identify: vi.fn(), flush: vi.fn(), getEvents });
    const scope = issueAnalyticsReadScope({ pluginId: 'p', types: ['allowed'], projectEvents: true });
    const result = await host.getEvents(scope, { limit: 10 });
    expect(getEvents).toHaveBeenCalledWith({ limit: 10 });
    expect(result.events[0]).not.toHaveProperty('payload');
    await expect(host.getEvents(scope, { type: 'custom.event' })).resolves.toBeDefined();
    await expect(host.getEvents(scope, { limit: 101 })).rejects.toThrow();
    const raw = issueAnalyticsReadScope({ pluginId: 'p', types: ['allowed'], projectEvents: true, payload: true });
    expect((await host.getEvents(raw, {})).events[0]).toHaveProperty('payload');
  });

  // case: S-121.15
  it('requires declared stats and bounds daily type queries', async () => {
    const getDailyStats = vi.fn(async () => []);
    const host = new AnalyticsReadHost({ track: vi.fn(), identify: vi.fn(), flush: vi.fn(), getDailyStats });
    const scope = issueAnalyticsReadScope({ pluginId: 'p', types: ['allowed'], projectStats: true });
    await host.getEventTypeStats(scope, { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' });
    expect(getDailyStats).toHaveBeenCalledWith({ from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z', groupBy: 'day', breakdownBy: 'type', metrics: [] });
    await expect(host.getEventTypeStats(scope, { from: '2026-01-01T00:00:00.000Z', to: '2026-05-01T00:00:00.000Z' })).rejects.toThrow();
    await expect(host.getEvents(scope, {})).rejects.toThrow();
  });
});
