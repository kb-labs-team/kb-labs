import { describe, expect, it, vi } from 'vitest';
import type { CacheAdapter } from '@kb-labs/plugin-contracts';
import { HistoricalMetricsCollector } from '../historical-metrics.js';
import { metricsCollector } from '../../../middleware/metrics.js';

function createMemoryCache(): CacheAdapter {
  const store = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => (store.get(key) as T) ?? null,
    set: async (key: string, value: unknown) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    clear: async () => {
      store.clear();
    },
  } as unknown as CacheAdapter;
}

describe('HistoricalMetricsCollector', () => {
  // case: S-378.1
  it('isolates time-series cache keys by scopeKey when sharing one cache backend', async () => {
    const cache = createMemoryCache();
    const quietLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const collectorA = new HistoricalMetricsCollector(cache, { scopeKey: 'prj_alpha' }, quietLogger);
    const collectorB = new HistoricalMetricsCollector(cache, { scopeKey: 'prj_beta' }, quietLogger);

    const spy = vi.spyOn(metricsCollector, 'getMetrics');
    spy.mockReturnValueOnce({
      requests: { total: 270, active: 1, success: 270, clientErrors: 0, serverErrors: 0, byMethod: {}, byStatus: {}, byRoute: {}, byTenant: {} },
      latency: { total: 2700, count: 270, min: 5, max: 20, average: 10, histogram: [] },
      errors: { total: 0, byCode: {} },
      timestamps: { startTime: Date.now() - 10_000, lastRequest: Date.now() },
      headers: { filteredInbound: 0, filteredOutbound: 0, sensitiveInbound: 0, validationErrors: 0, varyApplied: 0, dryRunDecisions: 0, perPlugin: [] },
      redis: { updates: 0, healthyTransitions: 0, unhealthyTransitions: 0, lastUpdateTs: null, lastHealthyTs: null, lastUnhealthyTs: null, lastStatus: null, roleStates: [] },
      perPlugin: [],
      perTenant: [],
    } as ReturnType<typeof metricsCollector.getMetrics>);
    spy.mockReturnValueOnce({
      requests: { total: 0, active: 0, success: 0, clientErrors: 0, serverErrors: 0, byMethod: {}, byStatus: {}, byRoute: {}, byTenant: {} },
      latency: { total: 0, count: 0, min: Infinity, max: 0, average: 0, histogram: [] },
      errors: { total: 0, byCode: {} },
      timestamps: { startTime: Date.now() - 10_000, lastRequest: Date.now() },
      headers: { filteredInbound: 0, filteredOutbound: 0, sensitiveInbound: 0, validationErrors: 0, varyApplied: 0, dryRunDecisions: 0, perPlugin: [] },
      redis: { updates: 0, healthyTransitions: 0, unhealthyTransitions: 0, lastUpdateTs: null, lastHealthyTs: null, lastUnhealthyTs: null, lastStatus: null, roleStates: [] },
      perPlugin: [],
      perTenant: [],
    } as ReturnType<typeof metricsCollector.getMetrics>);

    await (collectorA as unknown as { collect: () => Promise<void> }).collect();
    await (collectorB as unknown as { collect: () => Promise<void> }).collect();

    const alphaPoints = await collectorA.queryHistory({ metric: 'requests', range: '5m' });
    const betaPoints = await collectorB.queryHistory({ metric: 'requests', range: '5m' });

    expect(alphaPoints).toHaveLength(1);
    expect(alphaPoints[0]?.value).toBe(270);
    expect(betaPoints).toHaveLength(1);
    expect(betaPoints[0]?.value).toBe(0);

    spy.mockRestore();
  });

  // case: S-480.3
  it('serves all history ranges from an in-memory ring buffer without cache read-modify-write amplification', async () => {
    const cache = createMemoryCache();
    const getSpy = vi.spyOn(cache, 'get');
    const setSpy = vi.spyOn(cache, 'set');
    const quietLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const collector = new HistoricalMetricsCollector(
      cache,
      { scopeKey: 'prj_ring', maxPoints: { '1m': 2, '5m': 4, '10m': 5, '30m': 5, '1h': 5 } },
      quietLogger,
    );

    const metricsSpy = vi.spyOn(metricsCollector, 'getMetrics');
    for (let i = 1; i <= 5; i += 1) {
      metricsSpy.mockReturnValueOnce({
        requests: { total: i * 10, active: 0, success: i * 10, clientErrors: 0, serverErrors: 0, byMethod: {}, byStatus: {}, byRoute: {}, byTenant: {} },
        latency: { total: i * 100, count: i * 10, min: 1, max: 20, average: 10, histogram: [] },
        errors: { total: 0, byCode: {} },
        timestamps: { startTime: Date.now() - 60_000, lastRequest: Date.now() },
        headers: { filteredInbound: 0, filteredOutbound: 0, sensitiveInbound: 0, validationErrors: 0, varyApplied: 0, dryRunDecisions: 0, perPlugin: [] },
        redis: { updates: 0, healthyTransitions: 0, unhealthyTransitions: 0, lastUpdateTs: null, lastHealthyTs: null, lastUnhealthyTs: null, lastStatus: null, roleStates: [] },
        perPlugin: [],
        perTenant: [],
      } as ReturnType<typeof metricsCollector.getMetrics>);
      await (collector as unknown as { collect: () => Promise<void> }).collect();
    }

    const historyGets = getSpy.mock.calls.filter(([k]) => String(k).startsWith('metrics:history:'));
    const historySets = setSpy.mock.calls.filter(([k]) => String(k).startsWith('metrics:history:'));
    expect(historyGets).toHaveLength(0);
    expect(historySets).toHaveLength(0);

    const p1m = await collector.queryHistory({ metric: 'requests', range: '1m' });
    const p5m = await collector.queryHistory({ metric: 'requests', range: '5m' });
    const p1h = await collector.queryHistory({ metric: 'requests', range: '1h' });
    expect(p1m.map((p) => p.value)).toEqual([40, 50]);
    expect(p5m.map((p) => p.value)).toEqual([20, 30, 40, 50]);
    expect(p1h.map((p) => p.value)).toEqual([10, 20, 30, 40, 50]);

    const agg = await collector.queryHistory({ metric: 'requests', range: '1h', interval: '1m' });
    expect(agg.length).toBeGreaterThanOrEqual(1);

    const stats = await collector.getStats();
    expect(stats.timeSeries['1m']?.points).toBe(2);
    expect(stats.timeSeries['1h']?.points).toBe(5);
    expect(getSpy.mock.calls.filter(([k]) => String(k).startsWith('metrics:history:'))).toHaveLength(0);

    metricsSpy.mockRestore();
  });

  // case: S-480.3
  it('does not overwrite persisted heatmap history when initial cache read fails transiently', async () => {
    const cache = createMemoryCache();
    await cache.set('metrics:heatmap:prj_hm:7d', {
      latency: [{ day: 'Mon', hour: 10, value: 42 }],
      errors: [],
      requests: [{ day: 'Mon', hour: 10, value: 99 }],
    });
    const origGet = cache.get.bind(cache);
    const getSpy = vi.spyOn(cache, 'get').mockRejectedValueOnce(new Error('transient read error'));
    const setSpy = vi.spyOn(cache, 'set');
    const quietLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const collector = new HistoricalMetricsCollector(cache, { scopeKey: 'prj_hm' }, quietLogger);

    await (collector as unknown as {
      updateHeatmapAggregation: (s: {
        timestamp: number;
        requests: { total: number; success: number; clientErrors: number; serverErrors: number };
        latency: { average: number; min: number; max: number };
        uptime: number;
        perPlugin: never[];
      }) => Promise<void>;
    }).updateHeatmapAggregation({
      timestamp: Date.now(),
      requests: { total: 5, success: 5, clientErrors: 0, serverErrors: 0 },
      latency: { average: 1, min: 1, max: 1 },
      uptime: 10,
      perPlugin: [],
    });

    expect(setSpy).not.toHaveBeenCalled();
    getSpy.mockImplementation(origGet);
    const preserved = await cache.get<{ latency: Array<{ value: number }> }>('metrics:heatmap:prj_hm:7d');
    expect(preserved?.latency[0]?.value).toBe(42);
  });
});
