import { describe, it, expect, vi } from 'vitest';
import { ResourceBroker } from '../resource-broker.js';
import { InMemoryRateLimitBackend } from '../../rate-limit/in-memory-backend.js';
import type { AcquireResult, RateLimitBackend, RateLimitConfig, RateLimitStats } from '../../types.js';

function makeBroker(): ResourceBroker {
  return new ResourceBroker(new InMemoryRateLimitBackend());
}

describe('ResourceBroker — getStats', () => {
  it('includes registered resource in stats with zero counters', () => {
    const broker = makeBroker();
    broker.register('llm', { executor: async (_op, args) => args[0] });

    const stats = broker.getStats();

    expect(stats.resources['llm']).toBeDefined();
    expect(stats.totalRequests).toBe(0);
    expect(stats.queueSize).toBe(0);
    expect(stats.uptime).toBeGreaterThanOrEqual(0);
  });

  it('uptime grows over time', async () => {
    const broker = makeBroker();
    const before = broker.getStats().uptime;
    await new Promise<void>(resolve => { setTimeout(resolve, 20); });
    const after = broker.getStats().uptime;

    expect(after).toBeGreaterThan(before);
  });
});

describe('ResourceBroker — isShuttingDown', () => {
  it('returns false before shutdown', () => {
    const broker = makeBroker();
    expect(broker.isShuttingDown()).toBe(false);
  });

  it('returns true after shutdown()', async () => {
    const broker = makeBroker();
    await broker.shutdown();
    expect(broker.isShuttingDown()).toBe(true);
  });
});

describe('ResourceBroker — getRegisteredResources', () => {
  it('returns empty array when no resources are registered', () => {
    const broker = makeBroker();
    expect(broker.getRegisteredResources()).toEqual([]);
  });

  it('returns all registered resource names', () => {
    const broker = makeBroker();
    broker.register('llm', { executor: async () => null });
    broker.register('embeddings', { executor: async () => null });

    const names = broker.getRegisteredResources();
    expect(names).toHaveLength(2);
    expect(names).toContain('llm');
    expect(names).toContain('embeddings');
  });
});

describe('ResourceBroker — hasResource', () => {
  it('returns true for a registered resource', () => {
    const broker = makeBroker();
    broker.register('llm', { executor: async () => null });
    expect(broker.hasResource('llm')).toBe(true);
  });

  it('returns false for an unregistered resource', () => {
    const broker = makeBroker();
    expect(broker.hasResource('vectorStore')).toBe(false);
  });
});

describe('ResourceBroker — unregister', () => {
  it('hasResource returns false after unregister', () => {
    const broker = makeBroker();
    broker.register('llm', { executor: async () => null });
    broker.unregister('llm');
    expect(broker.hasResource('llm')).toBe(false);
  });

  it('removes the resource from getRegisteredResources list', () => {
    const broker = makeBroker();
    broker.register('llm', { executor: async () => null });
    broker.register('embeddings', { executor: async () => null });
    broker.unregister('llm');

    expect(broker.getRegisteredResources()).toEqual(['embeddings']);
  });

  it('is safe to call for a resource that was never registered', () => {
    const broker = makeBroker();
    expect(() => broker.unregister('nonexistent')).not.toThrow();
  });
});

describe('ResourceBroker — pressure control', () => {
  // safetyMargin: 1 disables the default 0.9 cushion so test math is exact.

  it('registerLimit registers the resource without an executor', () => {
    const broker = makeBroker();
    broker.registerLimit('webhook', { requestsPerSecond: 5, safetyMargin: 1 });

    expect(broker.hasResource('webhook')).toBe(true);
    expect(broker.getRegisteredResources()).toContain('webhook');
  });

  it('enqueue on a limit-only resource resolves with a limit-only error', async () => {
    const broker = makeBroker();
    broker.registerLimit('webhook', { requestsPerSecond: 5, safetyMargin: 1 });

    const response = await broker.enqueue({
      resource: 'webhook',
      operation: 'noop',
      args: [],
      priority: 'normal',
    });

    expect(response.success).toBe(false);
    expect(response.error?.message).toMatch(/limit-only/i);
    expect(response.retries).toBe(0);
  });

  it('tryAcquire allows up to the configured RPS', async () => {
    const broker = makeBroker();
    broker.registerLimit('webhook', { requestsPerSecond: 5, safetyMargin: 1 });

    const results = [];
    for (let i = 0; i < 5; i++) {
      results.push(await broker.tryAcquire('webhook'));
    }

    for (const r of results) {
      expect(r.allowed).toBe(true);
      expect(typeof r.release).toBe('function');
    }
  });

  it('tryAcquire rejects requests over the RPS limit and release is a safe noop', async () => {
    const broker = makeBroker();
    broker.registerLimit('webhook', { requestsPerSecond: 2, safetyMargin: 1 });

    const r1 = await broker.tryAcquire('webhook');
    const r2 = await broker.tryAcquire('webhook');
    const r3 = await broker.tryAcquire('webhook');

    expect(r1.allowed).toBe(true);
    expect(r2.allowed).toBe(true);
    expect(r3.allowed).toBe(false);
    expect(r3.waitTimeMs).toBeGreaterThan(0);

    // release() on a rejected acquisition must be a safe noop
    await expect(r3.release()).resolves.toBeUndefined();
  });

  it('release() frees a concurrent slot for a subsequent tryAcquire', async () => {
    const broker = makeBroker();
    broker.registerLimit('webhook', {
      maxConcurrentRequests: 1,
      safetyMargin: 1,
    });

    const r1 = await broker.tryAcquire('webhook');
    expect(r1.allowed).toBe(true);

    const r2 = await broker.tryAcquire('webhook');
    expect(r2.allowed).toBe(false);

    await r1.release();

    const r3 = await broker.tryAcquire('webhook');
    expect(r3.allowed).toBe(true);
    await r3.release();
  });

  it('release() is idempotent and never drops activeRequests below zero', async () => {
    const broker = makeBroker();
    broker.registerLimit('webhook', {
      maxConcurrentRequests: 2,
      safetyMargin: 1,
    });

    const r = await broker.tryAcquire('webhook');
    expect(r.allowed).toBe(true);

    await r.release();
    await r.release(); // double release — must be a noop

    const stats = broker.getStats();
    expect(stats.resources['webhook']?.rateLimits.activeRequests).toBe(0);
  });

  it('registerLimit and register coexist independently on the same broker', async () => {
    const broker = makeBroker();
    broker.register('llm', {
      executor: async (_op, args) => args[0],
    });
    broker.registerLimit('webhook', { requestsPerSecond: 2, safetyMargin: 1 });

    // enqueue on llm still works
    const queued = await broker.enqueue({
      resource: 'llm',
      operation: 'complete',
      args: ['hello'],
      priority: 'normal',
    });
    expect(queued.success).toBe(true);
    expect(queued.data).toBe('hello');

    // tryAcquire on webhook respects its own limit
    const w1 = await broker.tryAcquire('webhook');
    const w2 = await broker.tryAcquire('webhook');
    const w3 = await broker.tryAcquire('webhook');
    expect(w1.allowed).toBe(true);
    expect(w2.allowed).toBe(true);
    expect(w3.allowed).toBe(false);
    await w1.release();
    await w2.release();

    // enqueue on the limit-only resource is rejected
    const rejected = await broker.enqueue({
      resource: 'webhook',
      operation: 'noop',
      args: [],
      priority: 'normal',
    });
    expect(rejected.success).toBe(false);
    expect(rejected.error?.message).toMatch(/limit-only/i);
  });

  it('tryAcquire after shutdown returns allowed=false with a noop release', async () => {
    const broker = makeBroker();
    broker.registerLimit('webhook', { requestsPerSecond: 5, safetyMargin: 1 });

    await broker.shutdown();

    const r = await broker.tryAcquire('webhook');
    expect(r.allowed).toBe(false);
    await expect(r.release()).resolves.toBeUndefined();
  });

  it('tryAcquire on an unregistered resource throws a contract error', async () => {
    const broker = makeBroker();
    await expect(broker.tryAcquire('unknown')).rejects.toThrow(
      /not registered/i
    );
  });
});

describe('ResourceBroker — shutdown', () => {
  it('resolves without throwing on an empty queue', async () => {
    const broker = makeBroker();
    await expect(broker.shutdown()).resolves.toBeUndefined();
  });

  it('rejects enqueue calls after shutdown', async () => {
    const broker = makeBroker();
    broker.register('llm', { executor: async () => 'ok' });
    await broker.shutdown();

    const response = await broker.enqueue({
      resource: 'llm',
      operation: 'complete',
      args: [],
      priority: 'normal',
    });

    expect(response.success).toBe(false);
    expect(response.error?.message).toMatch(/shutting down/i);
  });

  it('immediately fails queued items without waiting full timeoutMs', async () => {
    const backend: RateLimitBackend = {
      acquire: async () => ({ allowed: false, waitTimeMs: 60_000 }),
      release: async () => {},
      getStats: async (resource: string): Promise<RateLimitStats> => ({
        resource,
        tokensThisMinute: 0,
        requestsThisMinute: 0,
        requestsThisSecond: 0,
        activeRequests: 0,
        totalRequests: 0,
        totalTokens: 0,
        waitCount: 0,
        totalWaitTime: 0,
      }),
      reset: async () => {},
    };
    const broker = new ResourceBroker(backend);
    broker.register('llm', { executor: async () => 'ok' });

    const pending = broker.enqueue({
      resource: 'llm',
      operation: 'complete',
      args: [],
      priority: 'normal',
    });

    const start = Date.now();
    await broker.shutdown(5000);
    const elapsed = Date.now() - start;

    const response = await pending;
    expect(response.success).toBe(false);
    expect(response.error?.message).toMatch(/shutdown/i);
    expect(elapsed).toBeLessThan(1000);
  });

  it('bounds wait for active in-flight executions to timeoutMs', async () => {
    const broker = makeBroker();
    let releaseExec!: () => void;
    const execGate = new Promise<void>(resolve => { releaseExec = resolve; });

    broker.register('llm', {
      executor: async () => {
        await execGate;
        return 'done';
      },
    });

    const inFlight = broker.enqueue({
      resource: 'llm',
      operation: 'complete',
      args: [],
      priority: 'normal',
    });

    // Wait until executor has actually started
    await new Promise<void>(resolve => { setTimeout(resolve, 20); });

    const start = Date.now();
    await broker.shutdown(80);
    const elapsed = Date.now() - start;

    expect(elapsed).toBeGreaterThanOrEqual(60);
    expect(elapsed).toBeLessThan(1000);

    releaseExec();
    await inFlight;
  });
});

describe('ResourceBroker — hardening regressions', () => {
  function makeStats(resource: string): RateLimitStats {
    return {
      resource,
      tokensThisMinute: 0,
      requestsThisMinute: 0,
      requestsThisSecond: 0,
      activeRequests: 0,
      totalRequests: 0,
      totalTokens: 0,
      waitCount: 0,
      totalWaitTime: 0,
    };
  }

  it('removes exact peeked item when a higher-priority item arrives during acquire()', async () => {
    let releaseFirstAcquire!: (value: AcquireResult) => void;
    let firstAcquireStarted!: () => void;
    const firstAcquireStartedPromise = new Promise<void>(resolve => { firstAcquireStarted = resolve; });
    let acquireCalls = 0;
    let releaseCalls = 0;

    const backend: RateLimitBackend = {
      acquire: async () => {
        acquireCalls++;
        if (acquireCalls === 1) {
          firstAcquireStarted();
          return new Promise<AcquireResult>(resolve => { releaseFirstAcquire = resolve; });
        }
        return { allowed: true };
      },
      release: async () => {
        releaseCalls++;
      },
      getStats: async (resource: string) => makeStats(resource),
      reset: async () => {},
    };

    const executions: string[] = [];
    const broker = new ResourceBroker(backend);
    broker.register('llm', {
      executor: async (_op, args) => {
        const label = String(args[0]);
        executions.push(label);
        return label;
      },
    });

    const normalPromise = broker.enqueue<string>({
      resource: 'llm',
      operation: 'complete',
      args: ['normal'],
      priority: 'normal',
    });

    await firstAcquireStartedPromise;

    // Enqueue high-priority item while normal item's acquire() is still in flight.
    const highPromise = broker.enqueue<string>({
      resource: 'llm',
      operation: 'complete',
      args: ['high'],
      priority: 'high',
    });

    // Grant normal item's permit now.
    releaseFirstAcquire({ allowed: true });

    const [normalRes, highRes] = await Promise.all([normalPromise, highPromise]);

    expect(normalRes.success).toBe(true);
    expect(normalRes.data).toBe('normal');
    expect(highRes.success).toBe(true);
    expect(highRes.data).toBe('high');

    // Both executors ran exactly once, starting with the item whose permit was granted.
    expect(executions).toHaveLength(2);
    expect(executions[0]).toBe('normal');
    expect(executions[1]).toBe('high');
    expect(acquireCalls).toBe(2);
    expect(releaseCalls).toBe(2);
  });

  it('rejects impossible estimatedTokens upfront without stalling the queue', async () => {
    const broker = makeBroker();
    broker.register('llm', {
      rateLimits: { maxTokensPerRequest: 100, tokensPerMinute: 500, safetyMargin: 1 },
      executor: async (_op, args) => args[0],
    });

    const tooLargeForReq = await broker.enqueue({
      resource: 'llm',
      operation: 'complete',
      args: ['big-req'],
      priority: 'normal',
      estimatedTokens: 150,
    });
    expect(tooLargeForReq.success).toBe(false);
    expect(tooLargeForReq.error?.message).toMatch(/maxTokensPerRequest/);

    broker.register('tpm-limited', {
      rateLimits: { tokensPerMinute: 200, safetyMargin: 1 },
      executor: async (_op, args) => args[0],
    });
    const tooLargeForTpm = await broker.enqueue({
      resource: 'tpm-limited',
      operation: 'complete',
      args: ['big-tpm'],
      priority: 'normal',
      estimatedTokens: 250,
    });
    expect(tooLargeForTpm.success).toBe(false);
    expect(tooLargeForTpm.error?.message).toMatch(/tokensPerMinute/);

    // Subsequent valid request still succeeds immediately.
    const valid = await broker.enqueue({
      resource: 'llm',
      operation: 'complete',
      args: ['ok'],
      priority: 'normal',
      estimatedTokens: 50,
    });
    expect(valid.success).toBe(true);
    expect(valid.data).toBe('ok');
  });

  it('rejects cleanly when maxQueueSize backpressure limit is reached', async () => {
    let releaseFirstAcquire!: (value: AcquireResult) => void;
    let firstAcquireStarted!: () => void;
    const firstAcquireStartedPromise = new Promise<void>(resolve => { firstAcquireStarted = resolve; });

    const backend: RateLimitBackend = {
      acquire: async () => {
        firstAcquireStarted();
        return new Promise<AcquireResult>(resolve => { releaseFirstAcquire = resolve; });
      },
      release: async () => {},
      getStats: async (resource: string) => makeStats(resource),
      reset: async () => {},
    };

    const broker = new ResourceBroker(backend, { maxQueueSize: 1 });
    broker.register('llm', { executor: async () => 'ok' });

    const first = broker.enqueue({
      resource: 'llm',
      operation: 'complete',
      args: [],
      priority: 'normal',
    });
    await firstAcquireStartedPromise;

    const overflow = await broker.enqueue({
      resource: 'llm',
      operation: 'complete',
      args: [],
      priority: 'normal',
    });
    expect(overflow.success).toBe(false);
    expect(overflow.error?.message).toMatch(/queue is full/i);

    releaseFirstAcquire({ allowed: true });
    expect((await first).success).toBe(true);
  });

  it('handles acquire() throwing without stalling the queue or leaking permits', async () => {
    let calls = 0;
    let releases = 0;
    const backend: RateLimitBackend = {
      acquire: async () => {
        calls++;
        if (calls === 1) {
          throw new Error('backend unavailable');
        }
        return { allowed: true };
      },
      release: async () => {
        releases++;
      },
      getStats: async (resource: string) => makeStats(resource),
      reset: async () => {},
    };

    const broker = new ResourceBroker(backend);
    broker.register('llm', { executor: async (_op, args) => args[0] });

    const first = broker.enqueue({
      resource: 'llm',
      operation: 'complete',
      args: ['first'],
      priority: 'normal',
    });
    const second = broker.enqueue({
      resource: 'llm',
      operation: 'complete',
      args: ['second'],
      priority: 'normal',
    });

    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.success).toBe(false);
    expect(r1.error?.message).toBe('backend unavailable');
    expect(r2.success).toBe(true);
    expect(r2.data).toBe('second');
    expect(releases).toBe(1);
  });

  it('balances acquire() and release() 1:1 across retries', async () => {
    let acquires = 0;
    let releases = 0;
    const backend: RateLimitBackend = {
      acquire: async (_resource: string, _tokens: number, _config: RateLimitConfig) => {
        acquires++;
        return { allowed: true };
      },
      release: async () => {
        releases++;
      },
      getStats: async (resource: string) => makeStats(resource),
      reset: async () => {},
    };

    let attempts = 0;
    const broker = new ResourceBroker(backend);
    broker.register('llm', {
      maxRetries: 2,
      baseDelay: 5,
      maxDelay: 10,
      executor: async () => {
        attempts++;
        if (attempts < 2) {
          throw new Error('503 Service Unavailable');
        }
        return 'recovered';
      },
    });

    const res = await broker.enqueue<string>({
      resource: 'llm',
      operation: 'complete',
      args: [],
      priority: 'normal',
    });

    expect(res.success).toBe(true);
    expect(res.data).toBe('recovered');
    expect(attempts).toBe(2);
    expect(acquires).toBe(2);
    expect(releases).toBe(2);
    expect(acquires).toBe(releases);
  });

  it('clears timeout timer on success and does not auto-retry timed-out executions', async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const broker = makeBroker();
    broker.register('fast', {
      timeout: 5000,
      executor: async () => 'fast-ok',
    });

    const fastRes = await broker.enqueue<string>({
      resource: 'fast',
      operation: 'complete',
      args: [],
      priority: 'normal',
    });
    expect(fastRes.success).toBe(true);
    expect(clearTimeoutSpy).toHaveBeenCalled();

    let slowAttempts = 0;
    broker.register('slow', {
      timeout: 30,
      maxRetries: 3,
      baseDelay: 5,
      executor: async () => {
        slowAttempts++;
        await new Promise<void>(resolve => { setTimeout(resolve, 100); });
        return 'late';
      },
    });

    const slowRes = await broker.enqueue<string>({
      resource: 'slow',
      operation: 'complete',
      args: [],
      priority: 'normal',
    });
    expect(slowRes.success).toBe(false);
    expect(slowRes.error?.message).toMatch(/timeout/i);
    expect(slowAttempts).toBe(1);
    clearTimeoutSpy.mockRestore();
  });

  it('holds concurrency permit and active count until timed-out executor settles', async () => {
    const broker = makeBroker();
    let active = 0;
    let peak = 0;

    broker.register('serial', {
      rateLimits: {
        requestsPerMinute: 600,
        maxConcurrentRequests: 1,
      },
      timeout: 20,
      maxRetries: 0,
      executor: async () => {
        active++;
        peak = Math.max(peak, active);
        try {
          await new Promise<void>((resolve) => { setTimeout(resolve, 150); });
          return 'done';
        } finally {
          active--;
        }
      },
    });

    const p1 = broker.enqueue({ resource: 'serial', operation: 'op', args: [1], priority: 'normal' });
    const p2 = broker.enqueue({ resource: 'serial', operation: 'op', args: [2], priority: 'normal' });

    const r1 = await p1;
    expect(r1.success).toBe(false);
    expect(r1.error?.message).toMatch(/timeout/i);

    await broker.shutdown(500);
    const r2 = await p2;
    expect(r2.success).toBe(false);
    expect(peak).toBe(1);
    expect(active).toBe(0);
  });

  it('invokes beforeUpstreamAttempt after permit acquisition and before executor on attempt 1 and retries', async () => {
    const events: string[] = [];
    let acquires = 0;
    let releases = 0;
    const backend: RateLimitBackend = {
      acquire: async () => {
        acquires++;
        events.push(`acquire:${acquires}`);
        return { allowed: true };
      },
      release: async () => {
        releases++;
        events.push(`release:${releases}`);
      },
      getStats: async (resource: string) => makeStats(resource),
      reset: async () => {},
    };

    const broker = new ResourceBroker(backend);
    let execCount = 0;
    broker.register('llm', {
      maxRetries: 2,
      baseDelay: 5,
      maxDelay: 10,
      executor: async () => {
        execCount++;
        events.push(`exec:${execCount}`);
        if (execCount === 1) {
          throw Object.assign(new Error('upstream unavailable'), { status: 503 });
        }
        return 'ok';
      },
    });

    const res = await broker.enqueue<string>({
      resource: 'llm',
      operation: 'complete',
      args: [],
      priority: 'normal',
      requireZeroLiabilityForRetry: true,
      beforeUpstreamAttempt: async (attempt) => {
        events.push(`fence:${attempt}`);
      },
    });

    expect(res.success).toBe(true);
    expect(res.data).toBe('ok');
    expect(res.retries).toBe(1);
    expect(events).toEqual([
      'acquire:1',
      'fence:1',
      'exec:1',
      'release:1',
      'acquire:2',
      'fence:2',
      'exec:2',
      'release:2',
    ]);
  });

  it('aborts immediately without calling executor or retrying when beforeUpstreamAttempt throws', async () => {
    let releases = 0;
    const backend: RateLimitBackend = {
      acquire: async () => ({ allowed: true }),
      release: async () => { releases++; },
      getStats: async (resource: string) => makeStats(resource),
      reset: async () => {},
    };

    const executor = vi.fn(async () => 'should-not-run');
    const broker = new ResourceBroker(backend);
    broker.register('llm', {
      maxRetries: 3,
      baseDelay: 5,
      executor,
    });

    const fenceError = Object.assign(new Error('quota exceeded'), {
      code: 'KB_QUOTA_EXCEEDED',
      status: 429,
    });

    const res = await broker.enqueue<string>({
      resource: 'llm',
      operation: 'complete',
      args: [],
      priority: 'normal',
      beforeUpstreamAttempt: async () => {
        throw fenceError;
      },
    });

    expect(res.success).toBe(false);
    expect(res.error).toBe(fenceError);
    expect(res.retries).toBe(0);
    expect(executor).not.toHaveBeenCalled();
    expect(releases).toBe(1);
  });

  it('stops retrying when beforeUpstreamAttempt throws on a retry attempt', async () => {
    let releases = 0;
    const backend: RateLimitBackend = {
      acquire: async () => ({ allowed: true }),
      release: async () => { releases++; },
      getStats: async (resource: string) => makeStats(resource),
      reset: async () => {},
    };

    const executor = vi.fn(async () => {
      throw Object.assign(new Error('rate limited'), { status: 429 });
    });
    const hookAttempts: number[] = [];
    const broker = new ResourceBroker(backend);
    broker.register('llm', {
      maxRetries: 3,
      baseDelay: 5,
      maxDelay: 10,
      executor,
    });

    const retryFenceError = Object.assign(new Error('quota exhausted on retry'), {
      code: 'KB_QUOTA_EXCEEDED',
      status: 429,
    });

    const res = await broker.enqueue<string>({
      resource: 'llm',
      operation: 'complete',
      args: [],
      priority: 'normal',
      requireZeroLiabilityForRetry: true,
      beforeUpstreamAttempt: async (attempt) => {
        hookAttempts.push(attempt);
        if (attempt === 2) {
          throw retryFenceError;
        }
      },
    });

    expect(res.success).toBe(false);
    expect(res.error).toBe(retryFenceError);
    expect(res.retries).toBe(1);
    expect(hookAttempts).toEqual([1, 2]);
    expect(executor).toHaveBeenCalledTimes(1);
    expect(releases).toBe(2);
  });

  it('blocks retries under requireZeroLiabilityForRetry for unconfirmed errors and never retries KB_QUOTA_*', async () => {
    const broker = makeBroker();

    let server500Attempts = 0;
    broker.register('server-500', {
      maxRetries: 2,
      baseDelay: 5,
      maxDelay: 10,
      executor: async () => {
        server500Attempts++;
        throw Object.assign(new Error('internal error'), { status: 500 });
      },
    });

    const r500 = await broker.enqueue({
      resource: 'server-500',
      operation: 'complete',
      args: [],
      priority: 'normal',
      requireZeroLiabilityForRetry: true,
    });
    expect(r500.success).toBe(false);
    expect(server500Attempts).toBe(1);

    let postWriteAttempts = 0;
    broker.register('post-write', {
      maxRetries: 2,
      baseDelay: 5,
      maxDelay: 10,
      executor: async () => {
        postWriteAttempts++;
        throw Object.assign(new Error('stream dropped'), { status: 503, postWrite: true });
      },
    });

    const rPostWrite = await broker.enqueue({
      resource: 'post-write',
      operation: 'complete',
      args: [],
      priority: 'normal',
      requireZeroLiabilityForRetry: true,
    });
    expect(rPostWrite.success).toBe(false);
    expect(postWriteAttempts).toBe(1);

    let quotaAttempts = 0;
    broker.register('quota-err', {
      maxRetries: 3,
      baseDelay: 5,
      maxDelay: 10,
      executor: async () => {
        quotaAttempts++;
        throw Object.assign(new Error('429 quota exceeded'), { code: 'KB_QUOTA_EXCEEDED', status: 429 });
      },
    });

    const rQuota = await broker.enqueue({
      resource: 'quota-err',
      operation: 'complete',
      args: [],
      priority: 'normal',
    });
    expect(rQuota.success).toBe(false);
    expect(quotaAttempts).toBe(1);
  });
});
