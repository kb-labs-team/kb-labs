import { describe, expect, it } from 'vitest';
import { mockCache } from '@kb-labs/sdk/testing';
import { CACHE_KEYS } from '../../src/contracts/index.js';
import { withSingleflight } from '../../src/core/singleflight.js';

describe('core/singleflight — concurrent deduplication, cross-worker cache polling, and error lock cleanup', () => {
  // case: S-475.2
  it('deduplicates concurrent in-process callers and works cleanly when cache is undefined', async () => {
    const cache = mockCache();
    let computeCount = 0;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const runCompute = async () => {
      computeCount += 1;
      await gate;
      return { value: 42 };
    };

    const p1 = withSingleflight(cache, 'unit:dedup', 'quality:snap:test-dedup', runCompute);
    const p2 = withSingleflight(cache, 'unit:dedup', 'quality:snap:test-dedup', runCompute);
    const p3 = withSingleflight(cache, 'unit:dedup', 'quality:snap:test-dedup', runCompute);

    releaseGate();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(computeCount).toBe(1);
    expect(r1).toEqual({ value: 42 });
    expect(r2).toBe(r1);
    expect(r3).toBe(r1);
    expect(await cache.get(`${CACHE_KEYS.LOCK_PREFIX}unit:dedup`)).toBeNull();

    const uncached = await withSingleflight(undefined, 'unit:no-cache', undefined, async () => 'ok');
    expect(uncached).toBe('ok');
  });

  // case: S-475.2
  it('cleans up in-process flight and distributed cache lock on error so subsequent retries succeed', async () => {
    const cache = mockCache();
    let attempts = 0;
    let releaseFailGate!: () => void;
    const failGate = new Promise<void>((resolve) => {
      releaseFailGate = resolve;
    });

    const failingCompute = async (): Promise<string> => {
      attempts += 1;
      await failGate;
      throw new Error('provider transient failure');
    };

    const f1 = withSingleflight(cache, 'unit:err', 'quality:snap:err', failingCompute);
    const f2 = withSingleflight(cache, 'unit:err', 'quality:snap:err', failingCompute);
    releaseFailGate();

    await expect(f1).rejects.toThrow('provider transient failure');
    await expect(f2).rejects.toThrow('provider transient failure');
    expect(attempts).toBe(1);
    expect(await cache.get(`${CACHE_KEYS.LOCK_PREFIX}unit:err`)).toBeNull();

    const recovered = await withSingleflight(cache, 'unit:err', 'quality:snap:err', async () => {
      attempts += 1;
      return 'recovered';
    });
    expect(recovered).toBe('recovered');
    expect(attempts).toBe(2);
  });

  // case: S-475.2
  it('waits on pre-held cross-worker cache lock and returns populated resultCacheKey without re-computing', async () => {
    const cache = mockCache();
    const lockKey = `${CACHE_KEYS.LOCK_PREFIX}unit:cross-worker`;
    const resultKey = 'quality:snap:cross-worker';
    await cache.set(lockKey, 'other-worker-token', 30_000);

    setTimeout(() => {
      void cache.set(resultKey, { fromPeerWorker: true }, 60_000);
    }, 15);

    let fallbackExecuted = false;
    const res = await withSingleflight(cache, 'unit:cross-worker', resultKey, async () => {
      fallbackExecuted = true;
      return { fromPeerWorker: false };
    });

    expect(fallbackExecuted).toBe(false);
    expect(res).toEqual({ fromPeerWorker: true });
    // Peer worker's lock token is left intact because this caller did not acquire it
    expect(await cache.get(lockKey)).toBe('other-worker-token');
  });
});
