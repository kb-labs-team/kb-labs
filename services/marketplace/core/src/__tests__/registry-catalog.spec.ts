import { afterEach, expect, it, vi } from 'vitest';
import { MarketplaceCatalog } from '../registry-catalog.js';

afterEach(() => vi.unstubAllGlobals());

// case: S-182.1
it('uses the public Marketplace website catalog by default without forwarding internal credentials', async () => {
  const fetch = vi.fn(async () => Response.json([]));
  vi.stubGlobal('fetch', fetch);
  const catalog = new MarketplaceCatalog({ internalSecret: 'internal-test-token' });
  await expect(catalog.search('commit')).resolves.toEqual([]);
  expect(fetch).toHaveBeenCalledWith(new URL('https://api.kblabs.ru/api/v1/registry/packages?q=commit'),
    { signal: expect.any(AbortSignal), redirect: 'error' });
});

// case: S-182.1, S-182.8
it('uses the dedicated local Registry transport and propagates outages without a fallback', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const call = vi.fn(async () => ({ statusCode: 503, ok: false }));
  const catalog = new MarketplaceCatalog({
    registryUrl: 'http://localhost:5071', netOffset: 100,
    transport: { listenAddress: () => ({ port: 5171 }), call }, internalSecret: 'fixture',
  });
  await expect(catalog.search('commit')).rejects.toThrow('503');
  expect(call).toHaveBeenCalledWith('marketplace-registry', {
    path: '/api/v1/packages?q=commit', metadata: { 'x-internal-secret': 'fixture' }, signal: expect.any(AbortSignal),
  });
  expect(fetch).not.toHaveBeenCalled();
});

// case: S-182.1
it('searches the Registry source configured by the platform installer', async () => {
  const fetch = vi.fn(async () => Response.json([]));
  vi.stubGlobal('fetch', fetch);
  const catalog = new MarketplaceCatalog({ sourceRegistryUrl: 'http://127.0.0.1:4200/api/v1/marketplace-registry' });
  await expect(catalog.search('commit')).resolves.toEqual([]);
  expect(fetch).toHaveBeenCalledWith(new URL('http://127.0.0.1:4200/api/v1/marketplace-registry/api/v1/packages?q=commit'),
    { signal: expect.any(AbortSignal), redirect: 'error' });
});
