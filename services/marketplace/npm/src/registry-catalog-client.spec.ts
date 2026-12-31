import { afterEach, describe, expect, it, vi } from 'vitest';
import { RegistryCatalogClient } from './registry-catalog-client.js';

describe('RegistryCatalogClient', () => {
  afterEach(() => vi.unstubAllGlobals());

  // case: S-338.1
  it('reads public catalog summaries without Registry install credentials and preserves catalog fields', async () => {
    const packages = [{
      handle: 'adapter-author',
      name: 'cache',
      fullName: 'adapter-author/cache',
      identity: '@kb-labs/adapters-cache',
      version: '1.2.0',
      primaryKind: 'adapter',
      featured: true,
      badges: ['official'],
      trust: 'trusted',
      installs: 42,
    }];
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(packages), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RegistryCatalogClient('https://api.example.test/api/v1/registry');

    await expect(client.listPackages('adapter cache')).resolves.toEqual(packages);

    expect(String(fetchMock.mock.calls[0]?.[0]))
      .toBe('https://api.example.test/api/v1/registry/packages?q=adapter+cache');
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: { Accept: 'application/json' },
      redirect: 'manual',
    });
    expect(fetchMock.mock.calls[0]?.[1]?.headers).not.toHaveProperty('Authorization');
  });

  // case: S-338.2
  it('reads public package detail and keeps scoped names within one encoded path segment', async () => {
    const detail = {
      authorHandle: 'adapter-author',
      name: '@vendor/cache',
      primaryKind: 'adapter',
      authorNamespaceId: 'private-namespace-must-not-leak',
      allowlist: ['private-namespace-must-not-leak'],
      visibility: 'public',
      meta: {
        name: '@vendor/cache',
        identity: '@kb-labs/adapters-cache',
        version: '1.2.0',
        readme: '# Cache adapter',
        permissions: ['cache:read'],
      },
      versions: [{ version: '1.2.0', publishedAt: '2026-01-01T00:00:00Z', integrity: 'sha256-test', primaryKind: 'adapter', meta: {
        name: '@vendor/cache', identity: '@kb-labs/adapters-cache', version: '1.2.0',
        readme: '# Cache adapter', permissions: ['cache:read'],
      } }],
    };
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(detail), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RegistryCatalogClient('http://127.0.0.1:4000/api/v1/marketplace-registry');

    await expect(client.getPackage('adapter-author', '@vendor/cache')).resolves.toEqual({
      handle: 'adapter-author',
      authorHandle: 'adapter-author',
      name: '@vendor/cache',
      primaryKind: 'adapter',
      meta: detail.meta,
      versions: detail.versions,
    });
    expect(String(fetchMock.mock.calls[0]?.[0]))
      .toBe('http://127.0.0.1:4000/api/v1/marketplace-registry/api/v1/packages/adapter-author/%40vendor%2Fcache');
  });

  // case: S-338.2
  it('does not expose a private package returned as forbidden by the Registry', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RegistryCatalogClient('https://registry.example.test');

    await expect(client.getPackage('private-author', 'plugin')).resolves.toBeNull();
  });

  // case: S-338.1
  it('refuses redirects instead of following a catalog request to another origin', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('', {
      status: 302,
      headers: { Location: 'https://attacker.example/collect' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RegistryCatalogClient('https://registry.example.test');

    await expect(client.listPackages()).rejects.toMatchObject({ code: 'TRANSPORT_FAILED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
  });

  // case: S-342.1
  it('joins packages endpoint cleanly for both root-hosted and /api/v1/registry-prefixed base URLs', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const prefixed = new RegistryCatalogClient('https://api.kblabs.ru/api/v1/registry');
    const prefixedSlash = new RegistryCatalogClient('https://api.kblabs.ru/api/v1/registry/');
    const rootHosted = new RegistryCatalogClient('https://registry.example.test');

    await expect(prefixed.listPackages()).resolves.toEqual([]);
    await expect(prefixedSlash.listPackages()).resolves.toEqual([]);
    await expect(rootHosted.listPackages()).resolves.toEqual([]);

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://api.kblabs.ru/api/v1/registry/packages');
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe('https://api.kblabs.ru/api/v1/registry/packages');
    expect(String(fetchMock.mock.calls[2]?.[0])).toBe('https://registry.example.test/api/v1/packages');
  });

  // case: S-432.7
  it('derives canonical identity when Registry catalog summaries omit identity', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify([
      {
        handle: 'kb-labs',
        name: '@kb-labs/agents',
        fullName: 'kb-labs/@kb-labs/agents',
        version: '2.121.0',
        primaryKind: 'plugin',
      },
      {
        handle: 'acme',
        name: 'widget',
        fullName: 'acme/widget',
        version: '1.0.0',
        primaryKind: 'adapter',
      },
    ]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RegistryCatalogClient('https://api.example.test/api/v1/registry');

    const summaries = await client.listPackages();
    expect(summaries[0]?.identity).toBe('@kb-labs/agents');
    expect(summaries[1]?.identity).toBe('acme/widget');
  });

  // case: S-432.3
  it('normalizes compatibility metadata to the shared Studio contract and ignores malformed values', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify([
        {
          handle: 'kb-labs',
          name: '@kb-labs/future',
          fullName: 'kb-labs/@kb-labs/future',
          identity: '@kb-labs/future',
          version: '3.0.0',
          primaryKind: 'plugin',
          compatibility: {
            platformRange: '>=3.0.0',
            sdkRange: '>=2.0.0',
            compatible: false,
            reason: 'Requires Platform 3.x API',
          },
        },
        {
          handle: 'kb-labs',
          name: '@kb-labs/legacy-compat',
          fullName: 'kb-labs/@kb-labs/legacy-compat',
          identity: '@kb-labs/legacy-compat',
          version: '2.0.0',
          primaryKind: 'plugin',
          compatibility: {
            minPlatformVersion: '2.5.0',
            maxPlatformVersion: '2.9.9',
            reason: 'Legacy bounds',
          },
        },
        {
          handle: 'kb-labs',
          name: '@kb-labs/bad-compat',
          fullName: 'kb-labs/@kb-labs/bad-compat',
          identity: '@kb-labs/bad-compat',
          version: '1.0.0',
          primaryKind: 'plugin',
          compatibility: { platform: 123, empty: 'ignored' },
        },
      ]), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        authorHandle: 'kb-labs',
        name: '@kb-labs/future',
        primaryKind: 'plugin',
        meta: {
          name: '@kb-labs/future',
          identity: '@kb-labs/future',
          version: '3.0.0',
          compatibility: {
            platform: '>=3.0.0',
            maxPlatformVersion: '4.0.0',
          },
        },
        versions: [{
          version: '3.0.0',
          publishedAt: '2026-01-01T00:00:00Z',
          integrity: 'sha256-future',
          primaryKind: 'plugin',
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RegistryCatalogClient('https://api.example.test/api/v1/registry');

    const summaries = await client.listPackages();
    expect(summaries[0]?.compatibility).toEqual({
      platformRange: '>=3.0.0',
      sdkRange: '>=2.0.0',
      compatible: false,
      reason: 'Requires Platform 3.x API',
    });
    expect(summaries[1]?.compatibility).toEqual({
      platformRange: '>=2.5.0 <=2.9.9',
      reason: 'Legacy bounds',
    });
    expect(summaries[2]).not.toHaveProperty('compatibility');

    const pkg = await client.getPackage('kb-labs', '@kb-labs/future');
    expect(pkg?.meta.compatibility).toEqual({
      platformRange: '>=3.0.0',
    });
  });
});
