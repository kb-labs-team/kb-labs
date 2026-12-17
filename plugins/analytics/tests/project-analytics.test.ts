import { describe, expect, it, vi } from 'vitest';
import { runLlmReport } from '../src/report.js';
import { getProjectEvents, getProjectOverview } from '../src/project-analytics.js';
import { parseLlmReportInput } from '../src/contracts.js';

describe('Project Analytics', () => {
  // case: S-121.14
  it('reads both embedding completion types with pricing and tokens', async () => {
    const getDailyStats = vi.fn().mockResolvedValue([
      { date: '2026-12-15', breakdown: 'embed-a', count: 2, metrics: { pricedCount: 1, pricedCostUsd: 0.1, totalTokens: 25 } },
    ]);
    const report = await runLlmReport({ platform: { analytics: { getDailyStats } } } as never,
      { resource: 'embeddings', days: 7, endDate: '2026-12-15' });
    expect(getDailyStats).toHaveBeenCalledWith(expect.objectContaining({
      type: ['embeddings.embed.completed', 'embeddings.embedBatch.completed'],
      metrics: ['pricedCostUsd', 'pricedCount', 'totalTokens'],
    }));
    expect(report.current).toEqual({ calls: 2, priced: 1, usd: 0.1, tokens: 25 });
    expect(() => parseLlmReportInput({ resource: 'storage' })).toThrow();
  });

  // case: S-121.14
  it('removes payloads from lists and returns payload only for a selected event', async () => {
    const event = { id: 'one', type: 'sample', payload: { private: true } };
    const getEvents = vi.fn().mockResolvedValue({ events: [event], total: 1, hasMore: false });
    const ctx = { platform: { analytics: { getEvents } } } as never;
    expect((await getProjectEvents(ctx, { type: 'sample', source: 'app' })).events[0]).not.toHaveProperty('payload');
    expect((await getProjectEvents(ctx, { detailId: 'one' })).events[0]).toHaveProperty('payload');
    expect(getEvents).toHaveBeenLastCalledWith({ limit: 100, offset: 0 });
  });

  // case: S-121.14
  it('returns measured project stats and usage for both resources', async () => {
    const stats = { totalEvents: 4, byType: {}, bySource: {}, byActor: {}, persistence: { kind: 'durable' } };
    const ctx = { platform: { analytics: { getStats: vi.fn().mockResolvedValue(stats), getDailyStats: vi.fn().mockResolvedValue([]),
      getEventTypeStats: vi.fn().mockResolvedValue([]) } } } as never;
    expect(await getProjectOverview(ctx)).toMatchObject({
      stats, llm: { calls: 0 }, embeddings: { calls: 0 },
    });
  });

  // case: S-121.14
  it('distinguishes event types newly seen in the current period from existing types', async () => {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const earlier = new Date(now.getTime() - 8 * 86400000).toISOString().slice(0, 10);
    const ctx = { platform: { analytics: {
      getStats: vi.fn().mockResolvedValue({}),
      getDailyStats: vi.fn().mockResolvedValue([]),
      getEventTypeStats: vi.fn().mockResolvedValue([
        { date: earlier, breakdown: 'existing', count: 2 },
        { date: today, breakdown: 'existing', count: 3 },
        { date: today, breakdown: 'new', count: 1 },
      ]),
    } } } as never;
    expect((await getProjectOverview(ctx)).eventTrends).toMatchObject({
      current: expect.arrayContaining([{ type: 'existing', count: 3, isNew: false }, { type: 'new', count: 1, isNew: true }]),
      previous: [{ type: 'existing', count: 2 }],
    });
  });
});
