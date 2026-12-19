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
});
