import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBroker } from '../broker.js';
import { StateBrokerCacheAdapter } from '../index.js';

describe('HttpBroker secret authentication header (S-381.1)', () => {
  const previousSecret = process.env.KB_STATE_DAEMON_SECRET;

  afterEach(() => {
    vi.unstubAllGlobals();
    if (previousSecret === undefined) {
      delete process.env.KB_STATE_DAEMON_SECRET;
    } else {
      process.env.KB_STATE_DAEMON_SECRET = previousSecret;
    }
  });

  it('sends x-state-secret on every HTTP broker operation when configured explicitly', async () => {
    const captured: Array<{ url: string; method: string; headers: Headers }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      captured.push({ url, method, headers });
      if (url.endsWith('/range?min=0&max=10')) {
        return Response.json(['m1']);
      }
      if (method === 'GET' || url.endsWith('/state/lookup')) {
        return Response.json({ ok: true });
      }
      return new Response(null, { status: 204 });
    }));

    const secret = 'broker-explicit-secret';
    const broker = createBroker({ url: 'http://localhost:7777', secret });

    await broker.get('k1');
    await broker.set('k1', { ok: true }, 1000);
    await broker.delete('k1');
    await broker.clear('k*');
    await broker.setIfNotExists('k2', { ok: true }, 1000);
    await broker.zadd('zs', 1, 'm1');
    await broker.zrangebyscore('zs', 0, 10);
    await broker.zrem('zs', 'm1');
    await broker.get('registry:sharetoken:kbrt_legacy-secret-check');

    expect(captured).toHaveLength(9);
    for (const call of captured) {
      expect(call.headers.get('x-state-secret')).toBe(secret);
    }
  });

  it('defaults secret from KB_STATE_DAEMON_SECRET and omits header when unset', async () => {
    const capturedHeaders: Headers[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      capturedHeaders.push(new Headers(init?.headers));
      return new Response(null, { status: 404 });
    }));

    process.env.KB_STATE_DAEMON_SECRET = 'broker-env-secret';
    const envBroker = createBroker({ url: 'http://localhost:7777' });
    await envBroker.get('k1');
    expect(capturedHeaders[0]?.get('x-state-secret')).toBe('broker-env-secret');

    delete process.env.KB_STATE_DAEMON_SECRET;
    const anonBroker = createBroker({ url: 'http://localhost:7777' });
    await anonBroker.get('k1');
    expect(capturedHeaders[1]?.has('x-state-secret')).toBe(false);
  });

  it('forwards hostServiceEnvironment.KB_STATE_DAEMON_SECRET from StateBrokerCacheAdapter', async () => {
    const capturedHeaders: Headers[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      capturedHeaders.push(new Headers(init?.headers));
      return new Response(null, { status: 404 });
    }));

    delete process.env.KB_STATE_DAEMON_SECRET;
    const adapter = new StateBrokerCacheAdapter({
      hostServiceEnvironment: {
        KB_STATE_DAEMON_URL: 'http://127.0.0.1:41002',
        KB_STATE_DAEMON_SECRET: 'host-ephemeral-secret',
      },
    });
    await adapter.get('k1');
    expect(capturedHeaders[0]?.get('x-state-secret')).toBe('host-ephemeral-secret');
  });
});
