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

    // case: S-481.1
    it('coalesces multiple subscribers on one topic into a single range fetch and isolates slow handlers', async () => {
      let rangeCalls = 0;
      const countingCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, ttl) => cache.set(k, v, ttl),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrem: (k, m) => cache.zrem(k, m),
        setIfNotExists: (k, v, ttl) => cache.setIfNotExists(k, v, ttl),
        async zrangebyscore(k, min, max) {
          if (min > 0) {
            rangeCalls++;
          }
          return cache.zrangebyscore(k, min, max);
        },
      };

      const bus = new CacheEventBusAdapter(countingCache, {
        pollIntervalMs: 100,
        maxIdlePollIntervalMs: 400,
        cleanupIntervalMs: 60_000,
        keyPrefix: 'test:eventbus:',
      });

      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
      const fast1: number[] = [];
      const fast2: number[] = [];
      const slow: number[] = [];

      bus.subscribe<{ n: number }>('shared', async (ev) => {
        slow.push(ev.n);
        if (ev.n === 1) {
          await slowGate;
        }
      });
      bus.subscribe<{ n: number }>('shared', async (ev) => {
        fast1.push(ev.n);
      });
      bus.subscribe<{ n: number }>('shared', async (ev) => {
        fast2.push(ev.n);
      });

      // Idle poll #1 executes ONE zrangebyscore across all 3 subscribers.
      await vi.advanceTimersByTimeAsync(110);
      expect(rangeCalls).toBe(1);

      await bus.publish('shared', { n: 1 });
      await vi.advanceTimersByTimeAsync(10);
      expect(fast1).toEqual([1]);
      expect(fast2).toEqual([1]);
      expect(slow).toEqual([1]);

      // Publish event 2 while subscriber 1 is still blocked on event 1.
      await bus.publish('shared', { n: 2 });
      await vi.advanceTimersByTimeAsync(10);
      expect(fast1).toEqual([1, 2]);
      expect(fast2).toEqual([1, 2]);
      expect(slow).toEqual([1]);

      releaseSlow();
      await vi.advanceTimersByTimeAsync(20);
      expect(slow).toEqual([1, 2]);
      bus.dispose();
    });

    // case: S-481.1
    it('backs off while idle and wakes immediately on in-process publish without awaiting handlers', async () => {
      let rangeCalls = 0;
      const countingCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, ttl) => cache.set(k, v, ttl),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrem: (k, m) => cache.zrem(k, m),
        setIfNotExists: (k, v, ttl) => cache.setIfNotExists(k, v, ttl),
        async zrangebyscore(k, min, max) {
          if (min > 0) {
            rangeCalls++;
          }
          return cache.zrangebyscore(k, min, max);
        },
      };

      const bus = new CacheEventBusAdapter(countingCache, {
        pollIntervalMs: 100,
        maxIdlePollIntervalMs: 1_000,
        cleanupIntervalMs: 60_000,
        keyPrefix: 'test:eventbus:',
      });

      let releaseHandler!: () => void;
      const handlerGate = new Promise<void>((resolve) => { releaseHandler = resolve; });
      const received: string[] = [];

      bus.subscribe<{ id: string }>('idle-wake', async (ev) => {
        received.push(ev.id);
        await handlerGate;
      });

      // Idle backoff over 2,000ms: polls at 100, 300, 700, 1500 -> 4 polls (not 20).
      await vi.advanceTimersByTimeAsync(2_000);
      expect(rangeCalls).toBeLessThanOrEqual(5);

      // publish() resolves immediately without awaiting blocked handler and wakes poll.
      await bus.publish('idle-wake', { id: 'woken' });
      await vi.advanceTimersByTimeAsync(5);
      expect(received).toEqual(['woken']);
      releaseHandler();
      bus.dispose();
    });

    // case: S-481.1
    it('trims topics to maxEventsPerTopic even with zero subscribers without dropping newer same-ms events', async () => {
      const bus = new CacheEventBusAdapter(cache, {
        pollIntervalMs: 100,
        cleanupIntervalMs: 60_000,
        eventTtlMs: 86_400_000,
        maxEventsPerTopic: 5,
        keyPrefix: 'test:eventbus:',
      });

      // Publish 2 older events, then 6 events in the exact same millisecond (total 8, cap 5).
      await bus.publish('capped', { seq: 1 });
      await bus.publish('capped', { seq: 2 });
      vi.advanceTimersByTime(100);
      for (let seq = 3; seq <= 8; seq++) {
        await bus.publish('capped', { seq });
      }
      await vi.advanceTimersByTimeAsync(20);

      const remaining = (await cache.zrangebyscore('test:eventbus:capped', 0, Date.now() + 1_000))
        .map((raw) => JSON.parse(raw) as { data: { seq: number } });
      expect(remaining).toHaveLength(5);
      expect(remaining.map((ev) => ev.data.seq)).toEqual([4, 5, 6, 7, 8]);
      bus.dispose();
    });

    // case: S-481.1
    it('orders same-millisecond publishes monotonically across separate adapter instances', async () => {
      const busA = new CacheEventBusAdapter(cache, { pollIntervalMs: 100, keyPrefix: 'test:eventbus:' });
      const busB = new CacheEventBusAdapter(cache, { pollIntervalMs: 100, keyPrefix: 'test:eventbus:' });
      try {
        await busA.publish('cross-instance', { order: 1 });
        await busB.publish('cross-instance', { order: 2 });
        await busA.publish('cross-instance', { order: 3 });
        await busB.publish('cross-instance', { order: 4 });

        const stored = await cache.zrangebyscore('test:eventbus:cross-instance', 0, Date.now() + 1);
        const parsed = stored.map((raw) => JSON.parse(raw) as { mono?: string; data: { order: number } });
        expect(parsed.map((ev) => ev.data.order)).toEqual([1, 2, 3, 4]);
        for (let i = 1; i < parsed.length; i++) {
          expect(parsed[i]!.mono! > parsed[i - 1]!.mono!).toBe(true);
        }
      } finally {
        busA.dispose();
        busB.dispose();
      }
    });

    // case: S-481.1
    it('does not advance cursor past an earlier failed event across subsequent drained batches', async () => {
      const base = Date.now();
      await cache.zadd(
        `test:eventbus:${TEST_TOPIC}`,
        base + 10,
        JSON.stringify({ id: 'ev-fail', topic: TEST_TOPIC, data: { id: 'fail' }, timestamp: base + 10 }),
      );
      await cache.zadd(
        `test:eventbus:${TEST_TOPIC}`,
        base + 20,
        JSON.stringify({ id: 'ev-later', topic: TEST_TOPIC, data: { id: 'later' }, timestamp: base + 20 }),
      );

      let releaseLater!: () => void;
      const laterGate = new Promise<void>((resolve) => { releaseLater = resolve; });
      const attempts = new Map<string, number>();

      eventBus.subscribe<{ id: string }>(TEST_TOPIC, async (payload) => {
        const count = (attempts.get(payload.id) ?? 0) + 1;
        attempts.set(payload.id, count);
        if (payload.id === 'fail' && count === 1) {
          throw new Error('transient');
        }
        if (payload.id === 'later' && count === 1) {
          await laterGate;
        }
      });

      // Poll 1: ev-fail throws (attempt 1, ts=base+10), then ev-later pauses inside drainSubscriber.
      await vi.advanceTimersByTimeAsync(110);
      // Queue ev-newest (ts=base+30) while ev-later is still in flight so drainSubscriber loops into batch 2.
      await cache.zadd(
        `test:eventbus:${TEST_TOPIC}`,
        base + 30,
        JSON.stringify({ id: 'ev-newest', topic: TEST_TOPIC, data: { id: 'newest' }, timestamp: base + 30 }),
      );
      await vi.advanceTimersByTimeAsync(110);
      releaseLater();
      await vi.advanceTimersByTimeAsync(200);

      expect(attempts.get('fail')).toBe(2);
      expect(attempts.get('later')).toBe(1);
      expect(attempts.get('newest')).toBe(1);
    });

    // case: S-481.1
    it('caps per-subscriber deliveryQueue while leaving overflow events in cache for later polls', async () => {
      const cap = 1_000;
      const total = cap + 5;
      const base = Date.now();
      for (let i = 0; i < total; i++) {
        await cache.zadd(
          `test:eventbus:backlog`,
          base + 1 + i,
          JSON.stringify({ id: `ev-${i}`, topic: 'backlog', data: { i }, timestamp: base + 1 + i }),
        );
      }

      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const received: number[] = [];

      const bus = new CacheEventBusAdapter(cache, {
        pollIntervalMs: 50,
        cleanupIntervalMs: 60_000,
        maxEventsPerTopic: 100,
        keyPrefix: 'test:eventbus:',
      });
      bus.subscribe<{ i: number }>('backlog', async (ev) => {
        received.push(ev.i);
        if (ev.i === 0) {
          await firstGate;
        }
      });

      // Advance past all 1005 event timestamps while event 0 is still blocked so the poll sees every event.
      await vi.advanceTimersByTimeAsync(total + 150);
      const internalSub = [...(bus as unknown as { subscriptions: Map<string, { deliveryQueue: unknown[]; pendingIds: Set<string> }> }).subscriptions.values()][0]!;
      expect(internalSub.deliveryQueue.length).toBeLessThanOrEqual(cap);
      expect(internalSub.pendingIds.size).toBeLessThanOrEqual(cap);

      releaseFirst();
      await vi.advanceTimersByTimeAsync(500);
      expect(received).toHaveLength(total);
      expect(received[0]).toBe(0);
      expect(received[total - 1]).toBe(total - 1);
      bus.dispose();
    });

    // case: S-481.1
    it('clones event payloads per subscriber so mutations cannot leak across subscribers', async () => {
      const seen: Array<{ nested: { flag: boolean } }> = [];
      eventBus.subscribe<{ nested: { flag: boolean } }>('clone-topic', async (ev) => {
        seen.push(structuredClone(ev));
        ev.nested.flag = true;
      });
      eventBus.subscribe<{ nested: { flag: boolean } }>('clone-topic', async (ev) => {
        seen.push(structuredClone(ev));
      });

      await vi.advanceTimersByTimeAsync(10);
      await eventBus.publish('clone-topic', { nested: { flag: false } });
      await vi.advanceTimersByTimeAsync(10);

      expect(seen).toHaveLength(2);
      expect(seen[0]!.nested.flag).toBe(false);
      expect(seen[1]!.nested.flag).toBe(false);
    });

    // case: S-481.1
    it('does not reschedule polling or run cleanup after disconnect during an in-flight zrangebyscore', async () => {
      let releaseRange!: (value: string[]) => void;
      const zrangebyscore = vi.fn(() => new Promise<string[]>((resolve) => { releaseRange = resolve; }));
      const zremrangebyscore = vi.fn(async () => 0);
      const delayedCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, t) => cache.set(k, v, t),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        setIfNotExists: (k, v, t) => cache.setIfNotExists(k, v, t),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrem: (k, m) => cache.zrem(k, m),
        zrangebyscore,
        zremrangebyscore,
      };
      const bus = new CacheEventBusAdapter(delayedCache, { pollIntervalMs: 50, cleanupIntervalMs: 50 });
      bus.subscribe('disconnect-race', async () => {});

      await vi.advanceTimersByTimeAsync(60);
      expect(zrangebyscore).toHaveBeenCalledTimes(1);
      bus.disconnect();
      releaseRange([]);
      await vi.advanceTimersByTimeAsync(500);

      expect(zrangebyscore).toHaveBeenCalledTimes(1);
      expect(zremrangebyscore).not.toHaveBeenCalled();
    });

    // case: S-481.1
    it('suppresses burst cleanup during cleanup error backoff and handles concurrent publishes during trim', async () => {
      let failCleanup = true;
      let rangeDeleteCalls = 0;
      let publishDuringTrimDone = false;
      const busHolder: { current?: CacheEventBusAdapter } = {};

      const controlledCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, t) => cache.set(k, v, t),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        setIfNotExists: (k, v, t) => cache.setIfNotExists(k, v, t),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrem: (k, m) => cache.zrem(k, m),
        zrangebyscore: async (k, min, max) => {
          const members = await cache.zrangebyscore(k, min, max);
          if (!failCleanup && !publishDuringTrimDone && members.length > 3) {
            publishDuringTrimDone = true;
            await busHolder.current?.publish('burst-topic', { seq: 99 });
          }
          return members;
        },
        zremrangebyscore: async (k, min, max) => {
          rangeDeleteCalls++;
          if (failCleanup) {
            throw new Error('cleanup outage');
          }
          const members = await cache.zrangebyscore(k, min, max);
          for (const member of members) {
            await cache.zrem(k, member);
          }
          return members.length;
        },
      };

      const busRef = new CacheEventBusAdapter(controlledCache, {
        pollIntervalMs: 100,
        cleanupIntervalMs: 5_000,
        eventTtlMs: 86_400_000,
        maxEventsPerTopic: 3,
        keyPrefix: 'test:eventbus:',
      });
      busHolder.current = busRef;

      try {
        // Trigger initial cleanup error -> consecutiveErrors = 1, nextAllowedAt >= +5000ms.
        await busRef.publish('burst-topic', { seq: 1 });
        await vi.advanceTimersByTimeAsync(10);
        expect(rangeDeleteCalls).toBe(1);

        // Additional burst publishes must NOT bypass cleanup error backoff.
        await busRef.publish('burst-topic', { seq: 2 });
        await busRef.publish('burst-topic', { seq: 3 });
        await busRef.publish('burst-topic', { seq: 4 });
        await vi.advanceTimersByTimeAsync(10);
        expect(rangeDeleteCalls).toBe(1);

        // Once backoff elapses and cleanup succeeds, concurrent publish during trim triggers a follow-up pass.
        failCleanup = false;
        await vi.advanceTimersByTimeAsync(10_000);
        await busRef.publish('burst-topic', { seq: 5 });
        await vi.advanceTimersByTimeAsync(20);

        const remaining = (await cache.zrangebyscore('test:eventbus:burst-topic', 0, Date.now() + 1_000))
          .map((raw) => JSON.parse(raw) as { data: { seq: number } });
        expect(remaining.length).toBeLessThanOrEqual(3);
        expect(publishDuringTrimDone).toBe(true);
      } finally {
        busRef.dispose();
      }
    });

    // case: S-481.1
    it('does not re-deliver event C when C arrived in a later poll while B was retrying', async () => {
      const base = Date.now();
      await cache.zadd(
        `test:eventbus:retry-dedup`,
        base + 1,
        JSON.stringify({ id: 'ev-a', topic: 'retry-dedup', data: { id: 'A' }, timestamp: base + 1 }),
      );
      await cache.zadd(
        `test:eventbus:retry-dedup`,
        base + 2,
        JSON.stringify({ id: 'ev-b', topic: 'retry-dedup', data: { id: 'B' }, timestamp: base + 2 }),
      );

      let releaseA!: () => void;
      const aGate = new Promise<void>((resolve) => { releaseA = resolve; });
      let bFailed = false;
      const deliveries: string[] = [];

      eventBus.subscribe<{ id: string }>('retry-dedup', async (payload) => {
        deliveries.push(payload.id);
        if (payload.id === 'A') {
          await aGate;
        }
        if (payload.id === 'B' && !bFailed) {
          bFailed = true;
          throw new Error('transient B');
        }
      });

      // Poll 1 picks up A and B; A blocks inside drainSubscriber.
      await vi.advanceTimersByTimeAsync(110);
      // C arrives in Poll 2 (NOT in Poll 1's snapshotEvents!) while drainSubscriber is still active.
      await cache.zadd(
        `test:eventbus:retry-dedup`,
        base + 3,
        JSON.stringify({ id: 'ev-c', topic: 'retry-dedup', data: { id: 'C' }, timestamp: base + 3 }),
      );
      await vi.advanceTimersByTimeAsync(110);
      releaseA();
      await vi.advanceTimersByTimeAsync(300);

      expect(deliveries.filter((id) => id === 'A')).toHaveLength(1);
      expect(deliveries.filter((id) => id === 'B')).toHaveLength(2);
      expect(deliveries.filter((id) => id === 'C')).toHaveLength(1);
    });

    // case: S-481.1
    it('drops orphaned failed event entries once evicted from cache so the cursor unpins', async () => {
      const base = Date.now();
      const rawFailed = JSON.stringify({ id: 'ev-gone', topic: 'orphan-retry', data: { id: 'gone' }, timestamp: base + 1 });
      const rawLater = JSON.stringify({ id: 'ev-later', topic: 'orphan-retry', data: { id: 'later' }, timestamp: base + 50 });
      await cache.zadd('test:eventbus:orphan-retry', base + 1, rawFailed);
      await cache.zadd('test:eventbus:orphan-retry', base + 50, rawLater);

      eventBus.subscribe<{ id: string }>('orphan-retry', async (ev) => {
        if (ev.id === 'gone') {
          throw new Error('always fails');
        }
      });

      // Poll 1 attempts ev-gone (fails once -> pins cursor before base+50) and delivers ev-later (recorded in seenIds).
      await vi.advanceTimersByTimeAsync(110);
      const sub = [...(eventBus as unknown as {
        subscriptions: Map<string, { failedAttempts: Map<string, unknown>; lastTimestamp: number }>;
      }).subscriptions.values()][0]!;
      expect(sub.failedAttempts.size).toBe(1);
      expect(sub.lastTimestamp).toBeLessThan(base + 50);

      // Evict ev-gone externally (simulating TTL / maxEvents trim): next idle poll drops orphan AND advances cursor to base+50.
      await cache.zrem('test:eventbus:orphan-retry', rawFailed);
      await vi.advanceTimersByTimeAsync(110);
      expect(sub.failedAttempts.size).toBe(0);
      expect(sub.lastTimestamp).toBe(base + 50);
    });

    // case: S-481.1
    it('re-runs cleanup when a publish arrives during an exactly-at-cap zero-subscriber scan', async () => {
      let triggered = false;
      const holder: { bus?: CacheEventBusAdapter } = {};
      const raceCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, t) => cache.set(k, v, t),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        setIfNotExists: (k, v, t) => cache.setIfNotExists(k, v, t),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrem: (k, m) => cache.zrem(k, m),
        zrangebyscore: async (k, min, max) => {
          const members = await cache.zrangebyscore(k, min, max);
          if (!triggered && members.length === 3) {
            triggered = true;
            await holder.bus?.publish('exact-cap', { seq: 4 });
          }
          return members;
        },
      };

      const bus = new CacheEventBusAdapter(raceCache, {
        pollIntervalMs: 100,
        cleanupIntervalMs: 60_000,
        eventTtlMs: 86_400_000,
        maxEventsPerTopic: 3,
        keyPrefix: 'test:eventbus:',
      });
      holder.bus = bus;
      try {
        await bus.publish('exact-cap', { seq: 1 });
        await vi.advanceTimersByTimeAsync(10);
        // After cleanupIntervalMs elapses, publish #2 and #3; on the scan seeing exact cap (3), seq 4 arrives concurrently.
        await vi.advanceTimersByTimeAsync(60_000);
        await bus.publish('exact-cap', { seq: 2 });
        await bus.publish('exact-cap', { seq: 3 });
        await vi.advanceTimersByTimeAsync(20);

        const remaining = await cache.zrangebyscore('test:eventbus:exact-cap', 0, Date.now() + 1_000);
        expect(triggered).toBe(true);
        expect(remaining.length).toBeLessThanOrEqual(3);
      } finally {
        bus.dispose();
      }
    });

    // case: S-481.1
    it('enforces maxEventsPerTopic across spaced zero-subscriber publishes without repeating TTL sweeps', async () => {
      let ttlSweeps = 0;
      const ttlCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, t) => cache.set(k, v, t),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        setIfNotExists: (k, v, t) => cache.setIfNotExists(k, v, t),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrangebyscore: (k, min, max) => cache.zrangebyscore(k, min, max),
        zrem: (k, m) => cache.zrem(k, m),
        zremrangebyscore: async (k, min, max) => {
          if (max < Date.now() - 10_000) {
            ttlSweeps++;
          }
          const members = await cache.zrangebyscore(k, min, max);
          for (const member of members) {
            await cache.zrem(k, member);
          }
          return members.length;
        },
      };

      const bus = new CacheEventBusAdapter(ttlCache, {
        pollIntervalMs: 100,
        cleanupIntervalMs: 60_000,
        eventTtlMs: 86_400_000,
        maxEventsPerTopic: 3,
        keyPrefix: 'test:eventbus:',
      });
      try {
        for (let seq = 1; seq <= 6; seq++) {
          await bus.publish('spaced-cap', { seq });
          await vi.advanceTimersByTimeAsync(1_000);
        }

        const remaining = await cache.zrangebyscore('test:eventbus:spaced-cap', 0, Date.now() + 1_000);
        expect(remaining).toHaveLength(3);
        expect(ttlSweeps).toBe(1);
      } finally {
        bus.dispose();
      }
    });

    // case: S-481.1
    it('runs only one TTL sweep when two publishes arrive concurrently below maxEventsPerTopic', async () => {
      let ttlSweeps = 0;
      const ttlCache: ICache = {
        get: (k) => cache.get(k),
        set: (k, v, t) => cache.set(k, v, t),
        delete: (k) => cache.delete(k),
        clear: (p) => cache.clear(p),
        setIfNotExists: (k, v, t) => cache.setIfNotExists(k, v, t),
        zadd: (k, s, m) => cache.zadd(k, s, m),
        zrangebyscore: (k, min, max) => cache.zrangebyscore(k, min, max),
        zrem: (k, m) => cache.zrem(k, m),
        zremrangebyscore: async (k, min, max) => {
          ttlSweeps++;
          const members = await cache.zrangebyscore(k, min, max);
          for (const member of members) {
            await cache.zrem(k, member);
          }
          return members.length;
        },
      };

      const bus = new CacheEventBusAdapter(ttlCache, {
        pollIntervalMs: 100,
        cleanupIntervalMs: 60_000,
        eventTtlMs: 86_400_000,
        maxEventsPerTopic: 1_000,
        keyPrefix: 'test:eventbus:',
      });
      try {
        await Promise.all([
          bus.publish('below-cap', { seq: 1 }),
          bus.publish('below-cap', { seq: 2 }),
        ]);
        await vi.advanceTimersByTimeAsync(50);

        expect(ttlSweeps).toBe(1);
      } finally {
        bus.dispose();
      }
    });

    // case: S-481.1
    it('advances cursor past already-delivered later events once an earlier retry succeeds', async () => {
      const base = Date.now();
      await cache.zadd(
        'test:eventbus:retry-advance',
        base + 2,
        JSON.stringify({ id: 'ev-b', topic: 'retry-advance', data: { id: 'B' }, timestamp: base + 2 }),
      );
      await cache.zadd(
        'test:eventbus:retry-advance',
        base + 3,
        JSON.stringify({ id: 'ev-c', topic: 'retry-advance', data: { id: 'C' }, timestamp: base + 3 }),
      );

      let bFailed = false;
      const deliveries: string[] = [];
      eventBus.subscribe<{ id: string }>('retry-advance', async (payload) => {
        deliveries.push(payload.id);
        if (payload.id === 'B' && !bFailed) {
          bFailed = true;
          throw new Error('transient B');
        }
      });

      // Poll 1: B fails (holds cursor before base+2), C succeeds (stored in seenIds with base+3).
      await vi.advanceTimersByTimeAsync(110);
      const sub = [...(eventBus as unknown as {
        subscriptions: Map<string, { lastTimestamp: number }>;
      }).subscriptions.values()][0]!;
      expect(sub.lastTimestamp).toBeLessThan(base + 3);

      // Poll 2: B retries and succeeds -> cursor must advance straight to base+3 (no stale re-reads).
      await vi.advanceTimersByTimeAsync(110);
      expect(deliveries).toEqual(['B', 'C', 'B']);
      expect(sub.lastTimestamp).toBe(base + 3);
    });

    // case: S-481.1
    it('schedules follow-up cardinality cleanup after a same-ms burst exceeds MAX_CLEANUP_PASSES', async () => {
      for (const { count, cap, topic, withSubscriber } of [
        { count: 25, cap: 3, topic: 'burst-25', withSubscriber: false },
        { count: 1020, cap: 1000, topic: 'burst-1020', withSubscriber: false },
        { count: 1020, cap: 1000, topic: 'burst-1020-sub', withSubscriber: true },
      ]) {
        const bus = new CacheEventBusAdapter(cache, {
          pollIntervalMs: 1,
          maxEventsPerTopic: cap,
          cleanupIntervalMs: 60_000,
          eventTtlMs: 86_400_000,
          keyPrefix: 'test:eventbus:',
        });
        try {
          if (withSubscriber) {
            bus.subscribe(topic, async () => {});
          }
          for (let i = 1; i <= count; i++) {
            await bus.publish(topic, { i });
          }
          await vi.advanceTimersByTimeAsync(50);
          const remaining = await cache.zrangebyscore(`test:eventbus:${topic}`, 0, Date.now() + 1_000);
          expect(remaining.length).toBeLessThanOrEqual(cap);
        } finally {
          bus.dispose();
        }
      }
    });

    // case: S-481.1
    it('shares in-process cardinality estimates across adapter instances sharing an ICache', async () => {
      const busA = new CacheEventBusAdapter(cache, {
        maxEventsPerTopic: 3,
        cleanupIntervalMs: 60_000,
        eventTtlMs: 86_400_000,
        keyPrefix: 'test:eventbus:',
      });
      const busB = new CacheEventBusAdapter(cache, {
        maxEventsPerTopic: 3,
        cleanupIntervalMs: 60_000,
        eventTtlMs: 86_400_000,
        keyPrefix: 'test:eventbus:',
      });
      try {
        await busA.publish('shared-cap', { seq: 1 });
        await vi.advanceTimersByTimeAsync(1_000);
        await busB.publish('shared-cap', { seq: 2 });
        await vi.advanceTimersByTimeAsync(1_000);
        await busA.publish('shared-cap', { seq: 3 });
        await vi.advanceTimersByTimeAsync(1_000);
        await busB.publish('shared-cap', { seq: 4 });
        await vi.advanceTimersByTimeAsync(50);

        const remaining = await cache.zrangebyscore('test:eventbus:shared-cap', 0, Date.now() + 1_000);
        expect(remaining.length).toBeLessThanOrEqual(3);
      } finally {
        busA.dispose();
        busB.dispose();
      }
    });
  });
});
