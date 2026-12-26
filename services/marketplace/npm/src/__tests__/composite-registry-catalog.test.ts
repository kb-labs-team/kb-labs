import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompositeRegistryCatalog, RegistryCatalogClient } from '../registry-catalog-client.js';

describe('CompositeRegistryCatalog', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('merges multiple registries in priority order and tolerates partial outage', async () => {
    const primary = new RegistryCatalogClient('https://primary.example/api/v1/registry');
    const secondary = new RegistryCatalogClient('https://secondary.example/api/v1/registry');
    const broken = new RegistryCatalogClient('https://broken.example/api/v1/registry');

    vi.spyOn(primary, 'listPackages').mockResolvedValue([
      {
        handle: 'acme',
        name: 'shared',
        fullName: '@acme/shared',
        identity: '@acme/shared',
        version: '2.0.0',
        primaryKind: 'plugin',
      },
    ]);
    vi.spyOn(secondary, 'listPackages').mockResolvedValue([
      {
        handle: 'acme',
        name: 'shared',
        fullName: '@acme/shared',
        identity: '@acme/shared',
        version: '1.0.0',
        primaryKind: 'plugin',
      },
      {
        handle: 'corp',
        name: 'audit',
        fullName: '@corp/audit',
        identity: '@corp/audit',
        version: '0.5.0',
        primaryKind: 'plugin',
      },
    ]);
    vi.spyOn(broken, 'listPackages').mockRejectedValue(new Error('network down'));

    const catalog = new CompositeRegistryCatalog([primary, secondary, broken]);
    expect(catalog.registryUrl).toBe('https://primary.example/api/v1/registry');
    expect(catalog.registryUrls).toHaveLength(3);

    const list = await catalog.listPackages();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ identity: '@acme/shared', version: '2.0.0' });
    expect(list[1]).toMatchObject({ identity: '@corp/audit', version: '0.5.0' });
  });

  it('throws only when all registries fail', async () => {
    const a = new RegistryCatalogClient('https://a.example');
    const b = new RegistryCatalogClient('https://b.example');
    vi.spyOn(a, 'listPackages').mockRejectedValue(new Error('a down'));
    vi.spyOn(b, 'listPackages').mockRejectedValue(new Error('b down'));

    const catalog = new CompositeRegistryCatalog([a, b]);
    await expect(catalog.listPackages()).rejects.toThrow('a down');
  });

  it('propagates transport errors from a higher-priority registry instead of falling back', async () => {
    const first = new RegistryCatalogClient('https://first.example');
    const second = new RegistryCatalogClient('https://second.example');
    vi.spyOn(first, 'getPackage').mockRejectedValue(new Error('timeout'));
    const secondSpy = vi.spyOn(second, 'getPackage');

    const catalog = new CompositeRegistryCatalog([first, second]);
    await expect(catalog.getPackage('corp', 'audit')).rejects.toThrow('timeout');
    expect(secondSpy).not.toHaveBeenCalled();
  });

  it('falls back on explicit 404/null and rejects authToken over plain HTTP', async () => {
    const first = new RegistryCatalogClient('https://first.example');
    const second = new RegistryCatalogClient('https://second.example');
    vi.spyOn(first, 'getPackage').mockResolvedValue(null);
    vi.spyOn(second, 'getPackage').mockResolvedValue({
      handle: 'corp',
      authorHandle: 'corp',
      name: 'audit',
      primaryKind: 'plugin',
      meta: { name: 'audit', identity: '@corp/audit', version: '1.0.0' },
      versions: [{ version: '1.0.0', publishedAt: '2026-01-01T00:00:00.000Z', integrity: 'sha256-x', primaryKind: 'plugin' }],
    });

    const catalog = new CompositeRegistryCatalog([first, second]);
    const pkg = await catalog.getPackage('corp', 'audit');
    expect(pkg?.meta.identity).toBe('@corp/audit');

    expect(() => new RegistryCatalogClient('http://insecure.example', { authToken: 'secret' })).toThrow('HTTPS');
  });
});
