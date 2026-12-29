import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CacheEventBusAdapter, createAdapter, manifest } from './index.js';
import type { ICache } from '@kb-labs/sdk/adapters';

/**
 * Mock ICache implementation for testing.
 */
class MockCache implements ICache {
  private store = new Map<string, unknown>();
  private sortedSets = new Map<string, Array<{ score: number; member: string }>>();

  async get<T>(key: string): Promise<T | null> {
    return (this.store.get(key) as T) ?? null;
  }

  async set<T>(key: string, value: T, _ttl?: number): Promise<void> {
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async clear(_pattern?: string): Promise<void> {
    this.store.clear();
    this.sortedSets.clear();
  }

  async zadd(key: string, score: number, member: string): Promise<void> {
    let set = this.sortedSets.get(key);
    if (!set) {
      set = [];
      this.sortedSets.set(key, set);
    }

    // Remove existing member if present
    const existingIndex = set.findIndex(m => m.member === member);
    if (existingIndex !== -1) {
      set.splice(existingIndex, 1);
    }

    // Add new member and sort by score
    set.push({ score, member });
    set.sort((a, b) => a.score - b.score || a.member.localeCompare(b.member));
  }

  async zrangebyscore(key: string, min: number, max: number): Promise<string[]> {
    const set = this.sortedSets.get(key);
    if (!set) {
      return [];
    }

    return set
      .filter(m => m.score >= min && m.score <= max)
      .map(m => m.member);
  }

  async zrem(key: string, member: string): Promise<void> {
    const set = this.sortedSets.get(key);
    if (!set) {
      return;
    }

    const index = set.findIndex(m => m.member === member);
    if (index !== -1) {
      set.splice(index, 1);
    }
  }

  async setIfNotExists<T>(key: string, value: T, _ttl?: number): Promise<boolean> {
    if (this.store.has(key)) {
      return false;
    }
    this.store.set(key, value);
    return true;
  }
}

const TEST_TOPIC = 'test.topic';

describe('CacheEventBusAdapter', () => {
  let cache: MockCache;
  let eventBus: CacheEventBusAdapter;

  beforeEach(() => {
    vi.useFakeTimers();
    cache = new MockCache();
    eventBus = new CacheEventBusAdapter(cache, {
      pollIntervalMs: 100,
      eventTtlMs: 60000, // 1 minute
      keyPrefix: 'test:eventbus:',
    });
  });

  afterEach(() => {
    eventBus.disconnect();
    vi.useRealTimers();
  });

  describe('publish', () => {
    it('should store event in cache', async () => {
      await eventBus.publish(TEST_TOPIC, { message: 'hello' });

      const events = await cache.zrangebyscore('test:eventbus:test.topic', 0, Date.now() + 1000);
      expect(events).toHaveLength(1);

      const storedEvent = JSON.parse(events[0]!);
      expect(storedEvent.topic).toBe(TEST_TOPIC);
      expect(storedEvent.data).toEqual({ message: 'hello' });
      expect(storedEvent.id).toBeDefined();
      expect(storedEvent.timestamp).toBeDefined();
    });

    it('should store multiple events in order', async () => {
      await eventBus.publish(TEST_TOPIC, { order: 1 });
      vi.advanceTimersByTime(10);
      await eventBus.publish(TEST_TOPIC, { order: 2 });
      vi.advanceTimersByTime(10);
      await eventBus.publish(TEST_TOPIC, { order: 3 });

      const events = await cache.zrangebyscore('test:eventbus:test.topic', 0, Date.now() + 1000);
      expect(events).toHaveLength(3);

      const parsed = events.map(e => JSON.parse(e));
      expect(parsed[0].data.order).toBe(1);
      expect(parsed[1].data.order).toBe(2);
      expect(parsed[2].data.order).toBe(3);
    });

    it('preserves publish order for events written within the same wall-clock millisecond', async () => {
      const received: number[] = [];
      eventBus.subscribe(TEST_TOPIC, async (event: { order: number }) => {
        received.push(event.order);
      });
      await vi.advanceTimersByTimeAsync(1);

      await eventBus.publish(TEST_TOPIC, { order: 1 });
      await eventBus.publish(TEST_TOPIC, { order: 2 });
      await eventBus.publish(TEST_TOPIC, { order: 3 });

      const stored = await cache.zrangebyscore('test:eventbus:test.topic', 0, Date.now() + 1);
      const parsed = stored.map((event) => JSON.parse(event));
      expect(parsed.map((event) => event.timestamp)).toEqual([parsed[0].timestamp, parsed[0].timestamp, parsed[0].timestamp]);
      expect(parsed.map((event) => event.sequence)).toEqual(['0000000000000001', '0000000000000002', '0000000000000003']);

      await vi.advanceTimersByTimeAsync(200);
      expect(received).toEqual([1, 2, 3]);
    });
  });

  describe('subscribe', () => {
    it('should receive published events via polling', async () => {
      const received: unknown[] = [];

      eventBus.subscribe(TEST_TOPIC, async (event) => {
        received.push(event);
      });

      // Advance time so event timestamp > subscription lastTimestamp
      await vi.advanceTimersByTimeAsync(10);

      // Publish an event
      await eventBus.publish(TEST_TOPIC, { message: 'hello' });

      // Advance timer to trigger poll
      await vi.advanceTimersByTimeAsync(150);

      expect(received).toHaveLength(1);
      expect(received[0]).toEqual({ message: 'hello' });
    });

    it('should return unsubscribe function', () => {
      const unsubscribe = eventBus.subscribe(TEST_TOPIC, async () => {});

      expect(eventBus.subscriptionCount).toBe(1);

      unsubscribe();

      expect(eventBus.subscriptionCount).toBe(0);
    });

    it('should support multiple subscribers on same topic', async () => {
      const received1: unknown[] = [];
      const received2: unknown[] = [];

      eventBus.subscribe(TEST_TOPIC, async (event) => {
        received1.push(event);
      });

      eventBus.subscribe(TEST_TOPIC, async (event) => {
        received2.push(event);
      });

      // Advance time so event timestamp > subscription lastTimestamp
      await vi.advanceTimersByTimeAsync(10);

      await eventBus.publish(TEST_TOPIC, { message: 'hello' });

      await vi.advanceTimersByTimeAsync(150);

      expect(received1).toHaveLength(1);
      expect(received2).toHaveLength(1);
    });

    it('should not receive events from other topics', async () => {
      const received: unknown[] = [];

      eventBus.subscribe('topic.a', async (event) => {
        received.push(event);
      });

      await eventBus.publish('topic.b', { message: 'wrong topic' });

      await vi.advanceTimersByTimeAsync(150);

      expect(received).toHaveLength(0);
    });
  });

  describe('disconnect', () => {
    it('should stop all subscriptions', () => {
      eventBus.subscribe('topic.a', async () => {});
      eventBus.subscribe('topic.b', async () => {});

      expect(eventBus.subscriptionCount).toBe(2);

      eventBus.disconnect();

      expect(eventBus.subscriptionCount).toBe(0);
    });
  });

  describe('createAdapter', () => {
    it('should create adapter with default config', () => {
      const adapter = createAdapter({}, { cache });

      expect(adapter).toBeInstanceOf(CacheEventBusAdapter);
      adapter.disconnect();
    });

    it('should create adapter with custom config', () => {
      const adapter = createAdapter(
        {
          pollIntervalMs: 500,
          eventTtlMs: 3600000,
          keyPrefix: 'custom:',
        },
        { cache },
      );

      expect(adapter).toBeInstanceOf(CacheEventBusAdapter);
      adapter.dispose();
    });
  });

  describe('hardening', () => {
    it('syncs manifest version to 2.123.0', () => {
      expect(manifest.version).toBe('2.123.0');
    });

    it('rejects invalid pollIntervalMs and eventTtlMs', () => {
      expect(() => new CacheEventBusAdapter(cache, { pollIntervalMs: 0 })).toThrow(RangeError);
      expect(() => new CacheEventBusAdapter(cache, { pollIntervalMs: -10 })).toThrow(RangeError);
      expect(() => new CacheEventBusAdapter(cache, { pollIntervalMs: Number.NaN })).toThrow(RangeError);
      expect(() => new CacheEventBusAdapter(cache, { eventTtlMs: -1 })).toThrow(RangeError);
      expect(() => new CacheEventBusAdapter(cache, { eventTtlMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    });

    it('prevents overlapping poll() runs while a handler is still in flight', async () => {
      let concurrent = 0;
      let maxConcurrent = 0;
      let releaseHandler: () => void = () => {};
      const gate = new Promise<void>((resolve) => { releaseHandler = resolve; });

      eventBus.subscribe(TEST_TOPIC, async () => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await gate;
        concurrent -= 1;
      });

      await vi.advanceTimersByTimeAsync(10);
      await eventBus.publish(TEST_TOPIC, { slow: true });

      // Trigger multiple poll intervals while the first handler is still blocked.
      await vi.advanceTimersByTimeAsync(500);
      expect(maxConcurrent).toBe(1);

      releaseHandler();
      await vi.advanceTimersByTimeAsync(200);
      expect(concurrent).toBe(0);
    });

    it('does not invoke handler or cleanup after unsubscribe during zrangebyscore', async () => {
      let releaseRange: (value: string[]) => void = () => {};
      const delayedCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, t) => cache.set(k, v, t),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        setIfNotExists: (k, v, t) => cache.setIfNotExists(k, v, t),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrem: vi.fn((k, m) => cache.zrem(k, m)),
        zrangebyscore: vi.fn(() => new Promise<string[]>((resolve) => { releaseRange = resolve; })),
      };
      const bus = new CacheEventBusAdapter(delayedCache, { pollIntervalMs: 50 });
      const handler = vi.fn(async () => {});
      const unsubscribe = bus.subscribe(TEST_TOPIC, handler);

      await vi.advanceTimersByTimeAsync(60);
      unsubscribe();
      releaseRange([JSON.stringify({ id: 'e1', topic: TEST_TOPIC, data: { x: 1 }, timestamp: Date.now() })]);
      await vi.advanceTimersByTimeAsync(50);

      expect(handler).not.toHaveBeenCalled();
      expect(delayedCache.zrem).not.toHaveBeenCalled();
      bus.dispose();
    });

    it('cleans up old events in bounded batches', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const oldTimestamp = Date.now() - 120_000;
      for (let i = 0; i < 120; i += 1) {
        await cache.zadd(
          `test:eventbus:${TEST_TOPIC}`,
          oldTimestamp + i,
          JSON.stringify({ id: `old-${i}`, topic: TEST_TOPIC, data: i, timestamp: oldTimestamp + i }),
        );
      }

      const trackedCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, t) => cache.set(k, v, t),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        setIfNotExists: (k, v, t) => cache.setIfNotExists(k, v, t),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrangebyscore: (k, min, max) => cache.zrangebyscore(k, min, max),
        zrem: async (k, m) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Promise.resolve();
          await cache.zrem(k, m);
          inFlight -= 1;
        },
      };

      const bus = new CacheEventBusAdapter(trackedCache, {
        pollIntervalMs: 100,
        eventTtlMs: 60_000,
        keyPrefix: 'test:eventbus:',
      });
      bus.subscribe(TEST_TOPIC, async () => {});
      await vi.advanceTimersByTimeAsync(150);

      expect(maxInFlight).toBeLessThanOrEqual(50);
      expect(await cache.zrangebyscore(`test:eventbus:${TEST_TOPIC}`, 0, Date.now())).toHaveLength(0);
      bus.dispose();
    });

    it('does not re-deliver event C when A succeeds, B fails, and C succeeds across timestamps', async () => {
      const base = Date.now();
      await cache.zadd(
        `test:eventbus:${TEST_TOPIC}`,
        base + 1,
        JSON.stringify({ id: 'ev-a', topic: TEST_TOPIC, data: { id: 'A' }, timestamp: base + 1 }),
      );
      await cache.zadd(
        `test:eventbus:${TEST_TOPIC}`,
        base + 2,
        JSON.stringify({ id: 'ev-b', topic: TEST_TOPIC, data: { id: 'B' }, timestamp: base + 2 }),
      );
      await cache.zadd(
        `test:eventbus:${TEST_TOPIC}`,
        base + 3,
        JSON.stringify({ id: 'ev-c', topic: TEST_TOPIC, data: { id: 'C' }, timestamp: base + 3 }),
      );

      const deliveries: string[] = [];
      let bFailedOnce = false;

      eventBus.subscribe<{ id: string }>(TEST_TOPIC, async (payload) => {
        deliveries.push(payload.id);
        if (payload.id === 'B' && !bFailedOnce) {
          bFailedOnce = true;
          throw new Error('transient failure on B');
        }
      });

      // Poll 1: A ok (cursor advances to base+1), B fails (holds cursor), C ok (must stay in seenIds).
      await vi.advanceTimersByTimeAsync(120);
      // Poll 2: B retried and succeeds; C must NOT be re-delivered.
      await vi.advanceTimersByTimeAsync(120);

      expect(deliveries.filter((id) => id === 'A')).toHaveLength(1);
      expect(deliveries.filter((id) => id === 'B')).toHaveLength(2);
      expect(deliveries.filter((id) => id === 'C')).toHaveLength(1);
    });
  });

  describe('resilience, cleanup throttling, and structured logging', () => {
    // case: S-280.14
    it('throttles cleanup per topic, prefers zremrangebyscore, and avoids cleanup on every poll tick', async () => {
      let rangeRemoveCalls = 0;
      let rangeQueryCalls = 0;
      const base = Date.now();
      const rangeCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, ttl) => cache.set(k, v, ttl),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrem: (k, m) => cache.zrem(k, m),
        setIfNotExists: (k, v, ttl) => cache.setIfNotExists(k, v, ttl),
        async zrangebyscore(k, min, max) {
          if (min === 0 && max < base) {
            rangeQueryCalls++;
          }
          return cache.zrangebyscore(k, min, max);
        },
        async zremrangebyscore(k, min, max) {
          rangeRemoveCalls++;
          const members = await cache.zrangebyscore(k, min, max);
          for (const member of members) {
            await cache.zrem(k, member);
          }
          return members.length;
        },
      };

      const bus = new CacheEventBusAdapter(rangeCache, {
        pollIntervalMs: 100,
        cleanupIntervalMs: 60_000,
        eventTtlMs: 10_000,
        keyPrefix: 'test:eventbus:',
      });

      await rangeCache.zadd('test:eventbus:throttled', base - 20_000, JSON.stringify({
        id: 'old', topic: 'throttled', data: {}, timestamp: base - 20_000,
      }));
      await rangeCache.zadd('test:eventbus:throttled', base + 1_000, JSON.stringify({
        id: 'fresh', topic: 'throttled', data: {}, timestamp: base + 1_000,
      }));

      bus.subscribe('throttled', async () => {});
      // Advance 10 poll cycles (1s) within a 60s cleanup window.
      await vi.advanceTimersByTimeAsync(1_050);

      expect(rangeRemoveCalls).toBe(1);
      expect(rangeQueryCalls).toBe(0);
      expect(await cache.zrangebyscore('test:eventbus:throttled', 0, base + 5_000)).toHaveLength(1);
      bus.dispose();
    });

    // case: S-280.14
    it('backs off exponentially on broker outage, logs rate-limited structured warnings with zero console.error, and recovers with one log', async () => {
      const warns: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
      const infos: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
      const logger = {
        info: (msg: string, meta?: Record<string, unknown>) => { infos.push({ msg, meta }); },
        warn: (msg: string, meta?: Record<string, unknown>) => { warns.push({ msg, meta }); },
        error: () => {},
        fatal: () => {},
        debug: () => {},
        trace: () => {},
        flush: async () => {},
        child: () => logger,
      };
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      let failing = true;
      let pollAttempts = 0;
      const flakyCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, ttl) => cache.set(k, v, ttl),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrem: (k, m) => cache.zrem(k, m),
        setIfNotExists: (k, v, ttl) => cache.setIfNotExists(k, v, ttl),
        async zrangebyscore(k, min, max) {
          pollAttempts++;
          if (failing) {
            throw new Error('broker unavailable');
          }
          return cache.zrangebyscore(k, min, max);
        },
      };

      const bus = new CacheEventBusAdapter(flakyCache, {
        pollIntervalMs: 100,
        maxPollBackoffMs: 2_000,
        cleanupIntervalMs: 60_000,
        keyPrefix: 'test:eventbus:',
      }, logger);

      const received: string[] = [];
      bus.subscribe<{ id: string }>('resilient', async (event) => {
        received.push(event.id);
      });

      // Under a tight 1s interval at 100ms, 5s would execute ~50 polls; backoff keeps it small.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pollAttempts).toBeGreaterThanOrEqual(2);
      expect(pollAttempts).toBeLessThan(12);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(warns.length).toBeGreaterThanOrEqual(1);
      expect(warns.length).toBeLessThan(pollAttempts);

      // Broker returns -> next poll delivers event and logs exactly one recovery message.
      failing = false;
      await bus.publish('resilient', { id: 'after-outage' });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(received).toEqual(['after-outage']);
      expect(infos.filter((entry) => /recover/i.test(entry.msg))).toHaveLength(1);

      // Disposing stops any further polling immediately.
      const attemptsAtDispose = pollAttempts;
      bus.dispose();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pollAttempts).toBe(attemptsAtDispose);
      consoleErrorSpy.mockRestore();
    });

    // case: S-280.14
    it('falls back permanently to bounded zrem on UnsupportedCacheOperationError without disabling native range delete on transient errors', async () => {
      const infos: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
      const warns: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
      const logger = {
        info: (msg: string, meta?: Record<string, unknown>) => { infos.push({ msg, meta }); },
        warn: (msg: string, meta?: Record<string, unknown>) => { warns.push({ msg, meta }); },
        error: () => {},
        fatal: () => {},
        debug: () => {},
        trace: () => {},
        flush: async () => {},
        child: () => logger,
      };
      const base = Date.now();

      // Case 1: remote adapter does not implement zremrangebyscore -> single fallback + never retried.
      let unsupportedCalls = 0;
      const unsupportedRangeCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, ttl) => cache.set(k, v, ttl),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrangebyscore: (k, min, max) => cache.zrangebyscore(k, min, max),
        zrem: (k, m) => cache.zrem(k, m),
        setIfNotExists: (k, v, ttl) => cache.setIfNotExists(k, v, ttl),
        async zremrangebyscore() {
          unsupportedCalls++;
          const err = new Error("Cache operation 'zremrangebyscore' is not supported by the remote cache adapter.");
          err.name = 'UnsupportedCacheOperationError';
          throw err;
        },
      };

      const fallbackBus = new CacheEventBusAdapter(unsupportedRangeCache, {
        pollIntervalMs: 100,
        cleanupIntervalMs: 200,
        eventTtlMs: 10_000,
        keyPrefix: 'test:eventbus:',
      }, logger);

      await unsupportedRangeCache.zadd('test:eventbus:fallback', base - 20_000, JSON.stringify({
        id: 'old-1', topic: 'fallback', data: {}, timestamp: base - 20_000,
      }));
      await unsupportedRangeCache.zadd('test:eventbus:fallback', base + 1_000, JSON.stringify({
        id: 'fresh-1', topic: 'fallback', data: {}, timestamp: base + 1_000,
      }));

      fallbackBus.subscribe('fallback', async () => {});
      await vi.advanceTimersByTimeAsync(1_000);
      expect(unsupportedCalls).toBe(1);
      expect(await cache.zrangebyscore('test:eventbus:fallback', 0, base + 5_000)).toHaveLength(1);
      expect(infos.filter((entry) => /zremrangebyscore/.test(entry.msg))).toHaveLength(1);
      expect(warns).toHaveLength(0);
      fallbackBus.dispose();

      // Case 2: transient broker error keeps native range delete enabled for recovery.
      let failTransient = true;
      let transientCalls = 0;
      const transientCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, ttl) => cache.set(k, v, ttl),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrangebyscore: (k, min, max) => cache.zrangebyscore(k, min, max),
        zrem: (k, m) => cache.zrem(k, m),
        setIfNotExists: (k, v, ttl) => cache.setIfNotExists(k, v, ttl),
        async zremrangebyscore(k, min, max) {
          transientCalls++;
          if (failTransient) {
            throw new Error('temporary network reset');
          }
          const members = await cache.zrangebyscore(k, min, max);
          for (const member of members) {
            await cache.zrem(k, member);
          }
          return members.length;
        },
      };

      const recoveryBus = new CacheEventBusAdapter(transientCache, {
        pollIntervalMs: 100,
        cleanupIntervalMs: 200,
        maxPollBackoffMs: 400,
        eventTtlMs: 10_000,
        keyPrefix: 'test:eventbus:',
      }, logger);

      await transientCache.zadd('test:eventbus:transient', base - 20_000, JSON.stringify({
        id: 'old-2', topic: 'transient', data: {}, timestamp: base - 20_000,
      }));
      recoveryBus.subscribe('transient', async () => {});
      await vi.advanceTimersByTimeAsync(150);
      expect(transientCalls).toBe(1);
      expect(await cache.zrangebyscore('test:eventbus:transient', 0, base + 5_000)).toHaveLength(1);

      failTransient = false;
      await vi.advanceTimersByTimeAsync(600);
      expect(transientCalls).toBeGreaterThanOrEqual(2);
      expect(await cache.zrangebyscore('test:eventbus:transient', 0, base + 5_000)).toHaveLength(0);
      recoveryBus.dispose();
    });
  });
});
