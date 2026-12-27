import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginCommandContextV3 } from '@kb-labs/sdk';
import type { DailyStats, EventsStats, IPluginAnalytics, PluginAnalyticsDailyQuery } from '@kb-labs/sdk/adapters';
import { createTestContext } from '@kb-labs/sdk/testing';
import overviewCommand from '../../src/cli/commands/overview.js';

describe('@kb-labs/analytics overview CLI command', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function makeContext(analytics: IPluginAnalytics): PluginCommandContextV3 {
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/analytics', host: 'cli' });
    cleanups.push(cleanup);
    return {
      ...ctx,
      platform: { ...ctx.platform, analytics },
    };
  }

  // audit: analytics overview aggregates real stats, LLM/embeddings reports, and period event trends
  it('aggregates project stats, LLM and embeddings usage, and new vs existing event trends', async () => {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const previousPeriodDay = new Date(now - 9 * 86_400_000).toISOString().slice(0, 10);

    const stats: EventsStats = {
      totalEvents: 7,
      byType: { 'llm.completion.completed': 3, 'workflow.completed': 4 },
      bySource: { '@kb-labs/mind': 3, '@kb-labs/workflow': 4 },
      byActor: { 'user-1': 7 },
      timeRange: { from: `${previousPeriodDay}T00:00:00.000Z`, to: `${today}T23:59:59.000Z` },
      persistence: { kind: 'durable' },
    };

    const dailyQueries: PluginAnalyticsDailyQuery[] = [];
    const analytics: IPluginAnalytics = {
      track: vi.fn(async () => {}),
      identify: vi.fn(async () => {}),
      flush: vi.fn(async () => {}),
      async getStats(): Promise<EventsStats> {
        return stats;
      },
      async getDailyStats(query: PluginAnalyticsDailyQuery): Promise<DailyStats[]> {
        dailyQueries.push(query);
        const types = Array.isArray(query.type) ? query.type : [query.type];
        if (types.includes('embeddings.embed.completed') && query.breakdownBy === 'payload.model') {
          return [
            {
              date: today,
              breakdown: 'embed-model-a',
              count: 2,
              metrics: { pricedCount: 2, pricedCostUsd: 0.05, totalTokens: 400 },
            },
          ];
        }
        if (types.includes('llm.completion.completed') && query.breakdownBy === 'payload.model') {
          return [
            {
              date: today,
              breakdown: 'llm-model-a',
              count: 3,
              metrics: { pricedCount: 3, pricedCostUsd: 1.25, totalTokens: 900 },
            },
          ];
        }
        return [];
      },
      async getEventTypeStats(): Promise<DailyStats[]> {
        return [
          { date: previousPeriodDay, breakdown: 'workflow.completed', count: 2 },
          { date: today, breakdown: 'workflow.completed', count: 4 },
          { date: today, breakdown: 'llm.completion.completed', count: 3 },
        ];
      },
    };

    const ctx = makeContext(analytics);
    const jsonResult = await overviewCommand.execute(ctx, {
      argv: [],
      flags: { json: true },
    });
    if (!jsonResult || ('ok' in jsonResult && jsonResult.ok === false)) {
      throw new Error(`Expected success overview result, got ${JSON.stringify(jsonResult)}`);
    }

    expect(jsonResult.days).toBe(7);
    expect(jsonResult.stats).toEqual(stats);
    expect(jsonResult.llm).toEqual({ calls: 3, priced: 3, tokens: 900, usd: 1.25 });
    expect(jsonResult.embeddings).toEqual({ calls: 2, priced: 2, tokens: 400, usd: 0.05 });
    expect(jsonResult.eventTrends.current).toEqual(
      expect.arrayContaining([
        { type: 'workflow.completed', count: 4, isNew: false },
        { type: 'llm.completion.completed', count: 3, isNew: true },
      ]),
    );
    expect(jsonResult.eventTrends.previous).toEqual([{ type: 'workflow.completed', count: 2 }]);
    expect(dailyQueries.length).toBeGreaterThanOrEqual(2);
    expect(ctx.ui.info).not.toHaveBeenCalled();

    await overviewCommand.execute(ctx, {
      argv: [],
      flags: { json: false },
    });
    expect(ctx.ui.info).toHaveBeenCalledWith('7 events · 2 types · 2 sources');
  });

  // audit: analytics overview fails cleanly when adapter lacks getStats or getEventTypeStats
  it('throws KB_ANALYTICS_STATS_UNSUPPORTED when stats methods are unavailable', async () => {
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/analytics', host: 'cli' });
    cleanups.push(cleanup);

    await expect(
      overviewCommand.execute(ctx, {
        argv: [],
        flags: { json: true },
      }),
    ).rejects.toMatchObject({ code: 'KB_ANALYTICS_STATS_UNSUPPORTED' });
  });
});
