import { createServer, type RequestListener } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createBroker } from '../broker.js';
import { StateBrokerCacheAdapter } from '../index.js';
import { manifest } from '../manifest.js';

describe('StateBroker hardening', () => {
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  async function listen(handler: RequestListener) {
    const server = createServer(handler);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected TCP listener');
    }
    const close = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    servers.push({ close });
    return { url: `http://127.0.0.1:${addr.port}`, close };
  }

  it('declares networkRequired: true and version 2.123.0 in manifest', () => {
    expect(manifest.networkRequired).toBe(true);
    expect(manifest.version).toBe('2.123.0');
  });

  it('times out hung HttpBroker requests', async () => {
    const { url } = await listen((_req, _res) => {
      // Intentionally hang without sending a response.
    });
    const broker = createBroker({ url, timeoutMs: 100 });
    await expect(broker.get('hung-key')).rejects.toThrow(/timeout|abort/i);
  });

  it('maps HTTP 204 responses to null in read()', async () => {
    const { url } = await listen((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    const broker = createBroker({ url, timeoutMs: 1000 });
    await expect(broker.get('empty')).resolves.toBeNull();
    await expect(broker.get('kb:registry:sharetoken:legacy-token')).resolves.toBeNull();
  });

  it('expires TTL entries, enforces maxEntries cap, and clones values in MemoryBroker', async () => {
    const broker = createBroker({ maxEntries: 2 });

    const original = { nested: { count: 1 } };
    await broker.set('k1', original, 50);
    original.nested.count = 999;

    const firstRead = await broker.get<{ nested: { count: number } }>('k1');
    expect(firstRead).toEqual({ nested: { count: 1 } });
    firstRead!.nested.count = 777;
    expect(await broker.get<{ nested: { count: number } }>('k1')).toEqual({
      nested: { count: 1 },
    });

    await new Promise((resolve) => { setTimeout(resolve, 70); });
    expect(await broker.get('k1')).toBeNull();

    await broker.set('a', { v: 1 });
    await broker.set('b', { v: 2 });
    await broker.set('c', { v: 3 }); // evicts oldest ('a')

    expect(await broker.get('a')).toBeNull();
    expect(await broker.get('b')).toEqual({ v: 2 });
    expect(await broker.get('c')).toEqual({ v: 3 });
  });

  // case: S-280.15
  it('makes MemoryBroker.setIfNotExists atomic across concurrent same-process callers', async () => {
    const broker = createBroker({});
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, idx) => broker.setIfNotExists('race-key', { winner: idx })),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const winningIdx = results.findIndex(Boolean);
    expect(await broker.get('race-key')).toEqual({ winner: winningIdx });
  });

  // case: S-280.15
  it('sends ttl: null from HttpBroker when ICache omits ttl', async () => {
    const captured: Array<{ method?: string; url?: string; body: Record<string, unknown> }> = [];
    const { url } = await listen((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        captured.push({
          method: req.method,
          url: req.url,
          body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
        });
        res.writeHead(204);
        res.end();
      });
    });

    const adapter = new StateBrokerCacheAdapter({
      namespace: 'kb:',
      hostServiceEnvironment: { KB_STATE_DAEMON_URL: url },
    });

    await adapter.set('no-ttl-set', { ok: true });
    await adapter.setIfNotExists('no-ttl-nx', { nx: true });
    await adapter.set('explicit-ttl', { ok: true }, 12_345);
    await adapter.set('registry:sharetoken:legacy-secret', { ok: true });
    await adapter.setIfNotExists('registry:sharetoken:legacy-secret-nx', { nx: true });

    expect(captured).toHaveLength(5);
    expect(captured[0]!.body).toEqual({ value: { ok: true }, ttl: null });
    expect(captured[1]!.body).toEqual({ value: { nx: true }, ttl: null });
    expect(captured[2]!.body).toEqual({ value: { ok: true }, ttl: 12_345 });
    expect(captured[3]!.body.ttl).toBeNull();
    expect(captured[4]!.body.ttl).toBeNull();
  });
});
