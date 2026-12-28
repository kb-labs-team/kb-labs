import { createServer, type RequestListener } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createBroker } from '../broker.js';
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
});
