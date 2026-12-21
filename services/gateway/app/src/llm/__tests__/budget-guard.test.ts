import { describe, expect, it } from 'vitest';
import { createLlmBudgetGuard } from '../budget-guard.js';

function createAtomicMockKv() {
  const counts = new Map<string, number>();
  const ttls = new Map<string, number>();
  return {
    async incr(key: string, delta: number): Promise<number> {
      const next = (counts.get(key) ?? 0) + delta;
      counts.set(key, next);
      return next;
    },
    async expire(key: string, ttlMs: number): Promise<boolean> {
      ttls.set(key, ttlMs);
      return true;
    },
    async ttl(key: string): Promise<number | null> {
      return ttls.get(key) ?? null;
    },
  };
}

describe('LLM budget guard — atomic caps under concurrency', () => {
  it('enforces tenant RPM cap exactly across 20 concurrent requests', async () => {
    const kv = createAtomicMockKv();
    const guard = createLlmBudgetGuard({
      kv,
      config: {
        tenantRpm: 5,
        tenantDailyMaxRequests: 100,
        tenantDailyMaxTokens: 1_000_000,
        globalDailyMaxTokens: 1_000_000,
        globalDailySpendCapUsd: 100,
      },
    });

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        guard.reserve({ tenantId: 'tenant-a', estimatedInputTokens: 10, requestedMaxTokens: 100 }),
      ),
    );

    const allowed = results.filter((r) => r.allowed);
    const denied = results.filter((r) => !r.allowed);
    expect(allowed).toHaveLength(5);
    expect(denied).toHaveLength(15);
    for (const d of denied) {
      if (!d.allowed) {
        expect(d.retryAfterSec).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('enforces tenant daily token cap atomically across 20 concurrent requests', async () => {
    const guard = createLlmBudgetGuard({
      config: {
        tenantRpm: 100,
        tenantDailyMaxRequests: 100,
        tenantDailyMaxTokens: 500,
        globalDailyMaxTokens: 1_000_000,
        globalDailySpendCapUsd: 100,
      },
    });

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        guard.reserve({ tenantId: 'tenant-b', estimatedInputTokens: 20, requestedMaxTokens: 80 }),
      ),
    );

    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    expect(results.filter((r) => !r.allowed)).toHaveLength(15);
  });

  it('enforces global daily spend cap and reconciles on commit/release', async () => {
    const guard = createLlmBudgetGuard({
      config: {
        tenantRpm: 100,
        tenantDailyMaxRequests: 100,
        tenantDailyMaxTokens: 1_000_000,
        globalDailyMaxTokens: 1_000_000,
        globalDailySpendCapUsd: 0.05,
        estimatedUsdPer1kTokens: 0.01,
      },
    });

    // Each request reserves 1000 tokens = $0.01 -> max 5 allowed
    const r1 = await guard.reserve({ tenantId: 't1', estimatedInputTokens: 100, requestedMaxTokens: 900 });
    expect(r1.allowed).toBe(true);
    if (r1.allowed) {
      await r1.reservation.commit(200); // release 800 tokens worth of spend
    }

    const r2 = await guard.reserve({ tenantId: 't2', estimatedInputTokens: 100, requestedMaxTokens: 900 });
    expect(r2.allowed).toBe(true);
    if (r2.allowed) {
      await r2.reservation.release(); // release full reservation
    }

    const burst = await Promise.all(
      Array.from({ length: 10 }, () =>
        guard.reserve({ tenantId: 't3', estimatedInputTokens: 100, requestedMaxTokens: 900 }),
      ),
    );
    // 0.002 used out of 0.05 -> 4 requests of 0.01 fit (0.042 <= 0.05), 5th would be 0.052 > 0.05
    expect(burst.filter((r) => r.allowed)).toHaveLength(4);
    expect(burst.filter((r) => !r.allowed)).toHaveLength(6);
  });

  it('rejects requests exceeding maxTokensPerRequest', async () => {
    const guard = createLlmBudgetGuard({ config: { maxTokensPerRequest: 1024 } });
    const res = await guard.reserve({ tenantId: 't1', estimatedInputTokens: 10, requestedMaxTokens: 2048 });
    expect(res.allowed).toBe(false);
  });
});
