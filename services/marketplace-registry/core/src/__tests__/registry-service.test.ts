import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHash, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import type { IStorage, ICache, ILogger } from '@kb-labs/core-platform';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { InMemoryStorage } from '@kb-labs/core-platform/inmemory';
import type { RegistryEntry } from '@kb-labs/marketplace-registry-contracts';
import { RegistryService } from '../registry-service.js';
import { makeValidTarballForPublish } from './test-tarball-helper.js';

const tarCache = new Map<string, Buffer>();
function tarFor(req: Parameters<RegistryService['publish']>[1], seed = 'default'): Buffer {
  const key = `${req.primaryKind}|${req.meta.name}|${req.meta.version}|${req.meta.identity ?? ''}|${seed}`;
  let cached = tarCache.get(key);
  if (!cached) {
    cached = makeValidTarballForPublish(req, [
      { name: 'package/dist/seed.js', content: `export const seed = ${JSON.stringify(seed)};\n` },
    ]);
    tarCache.set(key, cached);
  }
  return cached;
}

// ── In-memory adapters ────────────────────────────────────────────────────────

function createMemoryStorage(): IStorage {
  const store = new Map<string, Buffer>();
  return {
    read: async (path) => store.get(path) ?? null,
    write: async (path, data) => { store.set(path, Buffer.isBuffer(data) ? data : Buffer.from(data)); },
    writeIfNotExists: async (path, data) => {
      if (store.has(path)) { return false; }
      store.set(path, Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data));
      return true;
    },
    delete: async (path) => { store.delete(path); },
    list: async (prefix) => [...store.keys()].filter(k => k.startsWith(prefix)),
    exists: async (path) => store.has(path),
  };
}

function createMemoryCache(): ICache {
  const store = new Map<string, { value: unknown; expiresAt?: number }>();
  return {
    get: async (key) => {
      const entry = store.get(key);
      if (!entry) { return null; }
      if (entry.expiresAt && Date.now() > entry.expiresAt) { store.delete(key); return null; }
      return entry.value as any;
    },
    set: async (key, value, ttl) => {
      store.set(key, { value, expiresAt: ttl ? Date.now() + ttl : undefined });
    },
    delete: async (key) => { store.delete(key); },
    clear: async () => { store.clear(); },
    setIfNotExists: async (key, value, ttl) => {
      if (store.has(key)) { return false; }
      store.set(key, { value, expiresAt: ttl ? Date.now() + ttl : undefined });
      return true;
    },
    zadd: async () => {},
    zrangebyscore: async () => [],
    zrem: async () => {},
  };
}

const noopLogger: ILogger = new NoOpLogger();

// ── Test fixtures ─────────────────────────────────────────────────────────────

const SMALL_TARBALL = tarFor({
  meta: { name: 'my-plugin', version: '1.0.0', identity: '@test/my-plugin', description: 'A test plugin', keywords: ['test'] },
  visibility: 'public',
  primaryKind: 'plugin',
}, 'small');

function makePkg(overrides?: Partial<Parameters<RegistryService['publish']>[1]['meta']>) {
  return {
    meta: {
      name: 'my-plugin',
      version: '1.0.0',
      identity: '@test/my-plugin',
      description: 'A test plugin',
      keywords: ['test'],
      ...overrides,
    },
    visibility: 'public' as const,
    primaryKind: 'plugin' as const,
  };
}

function makeService(extraOpts?: {
  signingPrivateKey?: string;
  officialNamespaces?: readonly string[];
  officialPublisherNamespaces?: readonly string[];
  cache?: ICache;
  storage?: IStorage;
}): RegistryService {
  return new RegistryService({
    storage: extraOpts?.storage ?? createMemoryStorage(),
    cache: extraOpts?.cache ?? createMemoryCache(),
    logger: noopLogger,
    baseUrl: 'http://localhost:5071',
    siteUrl: 'https://kblabs.ru',
    ...extraOpts,
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('RegistryService.publish', () => {
  // case: S-268.1
  it('returns a Gateway path-reference when the public Registry URL is a path', async () => {
    const svc = new RegistryService({
      storage: createMemoryStorage(), cache: createMemoryCache(), logger: noopLogger,
      baseUrl: '/api/v1/marketplace-registry', siteUrl: 'https://kblabs.ru',
      officialPublisherNamespaces: ['journey-namespace'],
    });
    const reqCommit = makePkg({ name: '@kb-labs/commit', identity: '@kb-labs/commit' });
    await svc.publish(tarFor(reqCommit), reqCommit,
      'journey', 'journey-namespace');

    await expect(svc.resolveIdentity('@kb-labs/commit')).resolves.toMatchObject({
      status: 'found',
      package: {
        downloadUrl: '/api/v1/marketplace-registry/api/v1/packages/journey/%40kb-labs%2Fcommit/1.0.0/tarball',
      },
    });
  });

  // case: S-268.1
  it.each([
    [
      'https://api.kblabs.ru/api/v1/registry',
      'https://api.kblabs.ru/api/v1/registry/packages/journey/%40kb-labs%2Fcommit/1.0.0/tarball',
    ],
    [
      'https://api.kblabs.ru/api/v1/registry/',
      'https://api.kblabs.ru/api/v1/registry/packages/journey/%40kb-labs%2Fcommit/1.0.0/tarball',
    ],
    [
      'https://api.kblabs.ru/api/v1/marketplace-registry',
      'https://api.kblabs.ru/api/v1/marketplace-registry/api/v1/packages/journey/%40kb-labs%2Fcommit/1.0.0/tarball',
    ],
    [
      '/api/v1/marketplace-registry',
      '/api/v1/marketplace-registry/api/v1/packages/journey/%40kb-labs%2Fcommit/1.0.0/tarball',
    ],
    [
      '/api/v1/marketplace-registry/',
      '/api/v1/marketplace-registry/api/v1/packages/journey/%40kb-labs%2Fcommit/1.0.0/tarball',
    ],
    [
      'http://localhost:5071',
      'http://localhost:5071/api/v1/packages/journey/%40kb-labs%2Fcommit/1.0.0/tarball',
    ],
    [
      'http://localhost:5071/',
      'http://localhost:5071/api/v1/packages/journey/%40kb-labs%2Fcommit/1.0.0/tarball',
    ],
    [
      'https://api.kblabs.ru/api/v1/marketplace-registry/api/v1',
      'https://api.kblabs.ru/api/v1/marketplace-registry/api/v1/packages/journey/%40kb-labs%2Fcommit/1.0.0/tarball',
    ],
    [
      'https://api.kblabs.ru/api/v1/marketplace-registry/api/v1/',
      'https://api.kblabs.ru/api/v1/marketplace-registry/api/v1/packages/journey/%40kb-labs%2Fcommit/1.0.0/tarball',
    ],
  ])('builds downloadUrl without duplicate /api/v1 for baseUrl %s', async (baseUrl, expectedDownloadUrl) => {
    const svc = new RegistryService({
      storage: createMemoryStorage(),
      cache: createMemoryCache(),
      logger: noopLogger,
      baseUrl,
      siteUrl: 'https://kblabs.ru',
      officialPublisherNamespaces: ['journey-namespace'],
    });
    const reqCommit = makePkg({ name: '@kb-labs/commit', identity: '@kb-labs/commit' });
    await svc.publish(tarFor(reqCommit), reqCommit, 'journey', 'journey-namespace');

    await expect(svc.resolveIdentity('@kb-labs/commit')).resolves.toMatchObject({
      status: 'found',
      package: {
        downloadUrl: expectedDownloadUrl,
      },
    });
  });

  it('resolves canonical identity and returns Registry ownership results', async () => {
    const svc = makeService({ officialPublisherNamespaces: ['ns-kirill'] });
    await svc.publish(tarFor(makePkg({ name: '@kb-labs/commit', identity: '@kb-labs/commit' })), makePkg({ name: '@kb-labs/commit', identity: '@kb-labs/commit' }), 'kirill', 'ns-kirill');

    await expect(svc.resolveIdentity('@kb-labs/commit')).resolves.toMatchObject({
      status: 'found',
      package: { id: '@kb-labs/commit', signatureSubject: 'kirill/@kb-labs/commit' },
    });
    await expect(svc.resolveIdentity('@kb-labs/unknown')).resolves.toEqual({ status: 'not-found-owned' });
    await expect(svc.resolveIdentity('@other/unknown')).resolves.toEqual({ status: 'not-found-unowned' });
  });

  // case: S-338.2, S-338.3, S-338.7
  it('resolves an exact version using that version’s published canonical identity', async () => {
    const svc = makeService({ officialPublisherNamespaces: ['ns-kirill'] });
    const reqOld = makePkg({ name: '@vendor/adapter-artifact', version: '1.0.0', identity: '@kb-labs/adapters-old' });
    const reqNew = makePkg({ name: '@vendor/adapter-artifact', version: '2.0.0', identity: '@kb-labs/adapters-new' });
    await svc.publish(tarFor(reqOld), reqOld, 'kirill', 'ns-kirill');
    await svc.publish(tarFor(reqNew), reqNew, 'kirill', 'ns-kirill');

    await expect(svc.resolveIdentity('@kb-labs/adapters-old', null, null, '1.0.0'))
      .resolves.toMatchObject({ status: 'found', package: {
        canonicalIdentity: '@kb-labs/adapters-old', version: '1.0.0',
      } });
    await expect(svc.resolveIdentity('@kb-labs/adapters-new', null, null, '2.0.0'))
      .resolves.toMatchObject({ status: 'found', package: {
        canonicalIdentity: '@kb-labs/adapters-new', version: '2.0.0',
      } });
    await expect(svc.resolveIdentity('@kb-labs/adapters-old', null, null, '2.0.0'))
      .resolves.toMatchObject({ status: 'not-found-owned' });
  });

  // case: S-268.21
  it('signs official private releases for an owner or share token without granting anonymous access', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const svc = makeService({
      signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      officialPublisherNamespaces: ['owner'],
    });
    const reqPrivOfficial = { ...makePkg({ name: '@kb-labs/my-plugin', identity: '@kb-labs/my-plugin' }), visibility: 'private' as const };
    await svc.publish(tarFor(reqPrivOfficial), reqPrivOfficial, 'kb-labs', 'owner');
    const entry = await svc.getEntry('kb-labs', '@kb-labs/my-plugin');
    expect(entry && svc.getVisibleEntry(entry, null)).toBeNull();
    const share = await svc.createShareToken('kb-labs', '@kb-labs/my-plugin');
    const shared = await svc.resolveShareToken(share.token);
    const ownerResult = await svc.resolveIdentity('@kb-labs/my-plugin', 'owner');
    const sharedResult = await svc.resolveIdentity('@kb-labs/my-plugin', null, shared);
    if (ownerResult.status !== 'found' || sharedResult.status !== 'found') { throw new Error('private package did not resolve'); }
    expect(sharedResult.package.signature).toEqual(ownerResult.package.signature);
    const signature = ownerResult.package.signature;
    expect(signature?.algorithm).toBe('ed25519');
    const payload = Buffer.from(JSON.stringify({ integrity: ownerResult.package.integrity, pkg: 'kb-labs/@kb-labs/my-plugin@1.0.0' }));
    expect(cryptoVerify(null, payload, publicKey, Buffer.from(signature!.value, 'base64'))).toBe(true);
  });

  it('resolves an anonymous short identity to its public package when a private package shares the name', async () => {
    const svc = makeService();
    await svc.publish(tarFor(makePkg({ name: 'widget', identity: '@public/widget' })), makePkg({ name: 'widget', identity: '@public/widget' }), 'public-author', 'ns-public');
    await svc.publish(tarFor({ ...makePkg({ name: 'widget', identity: '@private/widget' }), visibility: 'private' }), { ...makePkg({ name: 'widget', identity: '@private/widget' }),
      visibility: 'private',
    }, 'private-author', 'ns-private');

    await expect(svc.resolveIdentity('widget')).resolves.toMatchObject({
      status: 'found', package: { id: 'widget', signatureSubject: 'public-author/widget' },
    });
    await expect(svc.resolveIdentity('widget', 'ns-private')).rejects.toMatchObject({ code: 'IDENTITY_AMBIGUOUS' });
    await expect(svc.resolveIdentity('@private/widget', 'ns-private')).resolves.toMatchObject({
      status: 'found', package: { id: 'widget', signatureSubject: 'private-author/widget' },
    });
  });

  // case: S-268.20
  it('applies access before short-name ambiguity and honors a matching share token', async () => {
    const svc = makeService();
    await svc.publish(tarFor(makePkg({ name: 'widget', identity: '@public/widget' })), makePkg({ name: 'widget', identity: '@public/widget' }), 'public-author', 'ns-public');
    await svc.publish(tarFor({ ...makePkg({ name: 'widget', identity: '@private/widget' }), visibility: 'private' }), { ...makePkg({ name: 'widget', identity: '@private/widget' }), visibility: 'private',
    }, 'private-author', 'ns-private');
    await svc.publish(tarFor({ ...makePkg({ name: 'widget', identity: '@other-private/widget' }), visibility: 'private' }), { ...makePkg({ name: 'widget', identity: '@other-private/widget' }), visibility: 'private',
    }, 'other-author', 'ns-other-private');
    await svc.publish(tarFor({ ...makePkg({ name: 'gadget', identity: '@private-a/gadget' }), visibility: 'private' }), { ...makePkg({ name: 'gadget', identity: '@private-a/gadget' }), visibility: 'private',
    }, 'private-a', 'ns-private-a');
    await svc.publish(tarFor({ ...makePkg({ name: 'gadget', identity: '@private-b/gadget' }), visibility: 'private' }), { ...makePkg({ name: 'gadget', identity: '@private-b/gadget' }), visibility: 'private',
    }, 'private-b', 'ns-private-b');

    await expect(svc.resolveIdentity('widget')).resolves.toMatchObject({
      status: 'found', package: { signatureSubject: 'public-author/widget' },
    });
    await expect(svc.resolveIdentity('widget', 'ns-unrelated')).resolves.toMatchObject({
      status: 'found', package: { signatureSubject: 'public-author/widget' },
    });
    await expect(svc.resolveIdentity('widget', null)).resolves.not.toMatchObject({
      status: 'found', package: { signatureSubject: 'private-author/widget' },
    });
    await expect(svc.resolveIdentity('gadget')).resolves.toEqual({ status: 'not-found-owned' });
    await expect(svc.resolveIdentity('widget', 'ns-private')).rejects.toMatchObject({ code: 'IDENTITY_AMBIGUOUS' });

    const token = await svc.createShareToken('private-author', 'widget');
    const resolvedToken = await svc.resolveShareToken(token.token);
    await expect(svc.resolveIdentity('widget', null, resolvedToken)).resolves.toMatchObject({
      status: 'found', package: { signatureSubject: 'private-author/widget' },
    });
  });

  // case: S-268.20
  it('does not let a bare stored identity take precedence over canonical short-name matches', async () => {
    const svc = makeService();
    await svc.publish(tarFor(makePkg({ name: 'widget', identity: '@legitimate/widget' })), makePkg({ name: 'widget', identity: '@legitimate/widget' }), 'legitimate', 'ns-legitimate');
    await svc.publish(tarFor(makePkg({ name: 'widget-bare', identity: 'widget' })), makePkg({ name: 'widget-bare', identity: 'widget' }), 'bare-owner', 'ns-bare');

    await expect(svc.resolveIdentity('widget')).rejects.toMatchObject({ code: 'IDENTITY_AMBIGUOUS' });
    await expect(svc.resolveIdentity('@legitimate/widget')).resolves.toMatchObject({
      status: 'found', package: { signatureSubject: 'legitimate/widget' },
    });
  });

  // case: S-268.20
  it('filters inaccessible exact duplicates before ambiguity and uses one denied candidate when none are accessible', async () => {
    const svc = makeService();
    await svc.publish(tarFor(makePkg({ name: 'widget-public', identity: '@shared/widget' })), makePkg({ name: 'widget-public', identity: '@shared/widget' }), 'public-author', 'ns-public');
    await svc.publish(tarFor({ ...makePkg({ name: 'widget-private', identity: '@shared/widget' }), visibility: 'private' }), { ...makePkg({ name: 'widget-private', identity: '@shared/widget' }), visibility: 'private',
    }, 'private-author', 'ns-private');

    await expect(svc.resolveIdentity('@shared/widget')).resolves.toMatchObject({
      status: 'found', package: { signatureSubject: 'public-author/widget-public' },
    });
    await expect(svc.resolveIdentity('@shared/widget', 'ns-unrelated')).resolves.toMatchObject({
      status: 'found', package: { signatureSubject: 'public-author/widget-public' },
    });
    await expect(svc.resolveIdentity('@shared/widget', 'ns-private')).rejects.toMatchObject({ code: 'IDENTITY_AMBIGUOUS' });

    await svc.publish(tarFor({ ...makePkg({ name: 'private-one', identity: '@only-private/widget' }), visibility: 'private' }), { ...makePkg({ name: 'private-one', identity: '@only-private/widget' }), visibility: 'private',
    }, 'private-one', 'ns-private-one');
    await svc.publish(tarFor({ ...makePkg({ name: 'private-two', identity: '@only-private/widget' }), visibility: 'private' }), { ...makePkg({ name: 'private-two', identity: '@only-private/widget' }), visibility: 'private',
    }, 'private-two', 'ns-private-two');
    await expect(svc.resolveIdentity('@only-private/widget')).resolves.toMatchObject({
      status: 'found', package: { signatureSubject: 'private-one/private-one' },
    });
  });

  // case: S-268.21
  it('keeps visibility and metadata private per published version', async () => {
    const svc = makeService();
    await svc.publish(tarFor({ ...makePkg({ name: 'visibility-widget', version: '1.0.0', identity: '@visibility/widget', description: 'private metadata', keywords: ['private-tag'] }), visibility: 'private' }), { ...makePkg({ name: 'visibility-widget', version: '1.0.0', identity: '@visibility/widget', description: 'private metadata', keywords: ['private-tag'] }),
      visibility: 'private',
    }, 'visibility-author', 'ns-visibility');
    await svc.publish(tarFor({ ...makePkg({ name: 'visibility-widget', version: '2.0.0', identity: '@visibility/widget', description: 'public metadata', keywords: ['public-tag'] }), visibility: 'private' }), { ...makePkg({ name: 'visibility-widget', version: '2.0.0', identity: '@visibility/widget', description: 'public metadata', keywords: ['public-tag'] }),
      visibility: 'public',
    }, 'visibility-author', 'ns-visibility');
    await svc.addToAllowlist('visibility-author', 'visibility-widget', 'ns-shared');

    let entry = (await svc.getEntry('visibility-author', 'visibility-widget'))!;
    expect(entry.versions.map(version => version.visibility)).toEqual(['private', 'public']);
    expect(svc.canAccess(entry, null, null, '1.0.0')).toBe(false);
    expect(svc.canAccess(entry, null, null, '2.0.0')).toBe(true);
    await expect(svc.resolveIdentity('@visibility/widget')).resolves.toMatchObject({
      status: 'found', package: { version: '2.0.0' },
    });
    await expect(svc.resolveIdentity('@visibility/widget', null, null, '1.0.0')).resolves.toMatchObject({
      status: 'found', package: { version: '1.0.0' },
    });
    expect(svc.getVisibleEntry(entry, null, null)).toMatchObject({
      visibility: 'public', authorNamespaceId: '', allowlist: [], tags: ['public-tag'],
      meta: { description: 'public metadata', keywords: ['public-tag'] },
      versions: [{ version: '2.0.0', visibility: 'public' }],
    });
    expect(svc.getVisibleEntry(entry, null, null)?.createdAt).toBe(entry.versions[1]!.publishedAt);
    expect(svc.getVisibleEntry(entry, null, null)?.updatedAt).toBe(entry.versions[1]!.publishedAt);
    expect(svc.getVisibleEntry(entry, 'ns-visibility', null)?.allowlist).toEqual(['ns-shared']);
    await svc.incrementInstalls('visibility-author', 'visibility-widget', '1.0.0');
    await svc.incrementInstalls('visibility-author', 'visibility-widget', '2.0.0');
    await expect(svc.getStats('visibility-author', 'visibility-widget')).resolves.toEqual({ installs: 1 });
    await expect(svc.getStats('visibility-author', 'visibility-widget', 'ns-visibility')).resolves.toEqual({ installs: 2 });

    await svc.publish(tarFor({ ...makePkg({ name: 'reverse-widget', version: '1.0.0', identity: '@reverse/widget', description: 'public release', keywords: ['public-tag'] }), visibility: 'private' }), { ...makePkg({ name: 'reverse-widget', version: '1.0.0', identity: '@reverse/widget', description: 'public release', keywords: ['public-tag'] }),
      visibility: 'public',
    }, 'reverse-author', 'ns-reverse');
    await svc.publish(tarFor({ ...makePkg({ name: 'reverse-widget', version: '2.0.0', identity: '@reverse/widget', description: 'private release', keywords: ['private-tag'] }), visibility: 'private' }), { ...makePkg({ name: 'reverse-widget', version: '2.0.0', identity: '@reverse/widget', description: 'private release', keywords: ['private-tag'] }),
      visibility: 'private',
    }, 'reverse-author', 'ns-reverse');

    entry = (await svc.getEntry('reverse-author', 'reverse-widget'))!;
    expect(svc.canAccess(entry, null, null, '1.0.0')).toBe(true);
    expect(svc.canAccess(entry, null, null, '2.0.0')).toBe(false);
    await expect(svc.resolveIdentity('@reverse/widget')).resolves.toMatchObject({
      status: 'found', package: { version: '1.0.0' },
    });
    await expect(svc.resolveIdentity('@reverse/widget', null, null, '2.0.0')).resolves.toMatchObject({
      status: 'found', package: { version: '2.0.0' },
    });
    await expect(svc.resolveIdentity('@reverse/widget', 'ns-reverse')).resolves.toMatchObject({
      status: 'found', package: { version: '2.0.0' },
    });
    expect(svc.getVisibleEntry(entry, null, null)).toMatchObject({
      visibility: 'public', meta: { description: 'public release', keywords: ['public-tag'] },
      tags: ['public-tag'], versions: [{ version: '1.0.0', visibility: 'public' }],
    });
    await expect(svc.listPublicPackages()).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ handle: 'reverse-author', version: '1.0.0', description: 'public release' }),
    ]));
  });

  // case: S-268.21
  it('resolves identity against the visible version metadata, not the package latest metadata', async () => {
    const svc = makeService();
    await svc.publish(tarFor({ ...makePkg({ name: 'identity-history', version: '1.0.0', identity: '@history/old' }), visibility: 'private' }), { ...makePkg({ name: 'identity-history', version: '1.0.0', identity: '@history/old' }),
      visibility: 'public',
    }, 'history-author', 'ns-history');
    await svc.publish(tarFor({ ...makePkg({ name: 'identity-history', version: '2.0.0', identity: '@history/new' }), visibility: 'private' }), { ...makePkg({ name: 'identity-history', version: '2.0.0', identity: '@history/new' }),
      visibility: 'private',
    }, 'history-author', 'ns-history');

    await expect(svc.resolveIdentity('@history/old')).resolves.toMatchObject({
      status: 'found', package: { version: '1.0.0', signatureSubject: 'history-author/identity-history' },
    });
    await expect(svc.resolveIdentity('@history/new')).resolves.toMatchObject({
      status: 'found', package: { version: '2.0.0' },
    });
    await expect(svc.resolveIdentity('@history/new', 'ns-history')).resolves.toMatchObject({
      status: 'found', package: { version: '2.0.0' },
    });
  });

  // case: S-268.25
  it('skips legacy records without identity metadata during identity resolution', async () => {
    const storage = createMemoryStorage();
    const svc = new RegistryService({
      storage, cache: createMemoryCache(), logger: noopLogger,
      baseUrl: 'http://localhost:5071', siteUrl: 'https://kblabs.ru',
    });
    await svc.publish(tarFor(makePkg({ name: 'healthy-package', identity: '@healthy/package' })), makePkg({ name: 'healthy-package', identity: '@healthy/package' }),
      'healthy-author', 'ns-healthy');
    await storage.write('marketplace-registry/packages/legacy-author/legacy-package/meta.json', Buffer.from(JSON.stringify({
      name: 'legacy-package',
      authorHandle: 'legacy-author',
      authorNamespaceId: 'ns-legacy',
      primaryKind: 'plugin',
      visibility: 'private',
      trust: 'untrusted',
      allowlist: [],
      versions: [{ version: '1.0.0', publishedAt: '2024-01-01T00:00:00.000Z', integrity: 'sha256-legacy' }],
      deprecated: false,
      featured: false,
      badges: [],
      tags: [],
      meta: { name: 'legacy-package', version: '1.0.0' },
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2024-01-01T00:00:00.000Z',
    })));

    await expect(svc.resolveIdentity('@healthy/package')).resolves.toMatchObject({
      status: 'found', package: { id: 'healthy-package', version: '1.0.0' },
    });
    await expect(svc.resolveIdentity('@unknown/package')).resolves.toEqual({ status: 'not-found-unowned' });
  });

  // case: S-268.21
  it('snapshots legacy release metadata and kind while keeping an unknown legacy release private', async () => {
    const storage = createMemoryStorage();
    const svc = new RegistryService({
      storage, cache: createMemoryCache(), logger: noopLogger,
      baseUrl: 'http://localhost:5071', siteUrl: 'https://kblabs.ru',
    });
    const oldMeta = makePkg({ name: 'legacy-widget', version: '1.0.0', identity: '@legacy/widget', description: 'legacy private release' }).meta;
    const legacyEntry: RegistryEntry = {
      name: 'legacy-widget', authorHandle: 'legacy-author', authorNamespaceId: 'ns-legacy', primaryKind: 'adapter',
      visibility: 'private', trust: 'untrusted', allowlist: [],
      versions: [{ version: '1.0.0', publishedAt: '2024-01-01T00:00:00.000Z', integrity: 'sha256-legacy' }],
      deprecated: false, featured: false, badges: [], tags: [], meta: oldMeta,
      createdAt: '2024-01-01T00:00:00.000Z', updatedAt: '2024-01-01T00:00:00.000Z',
    };
    await storage.write('marketplace-registry/packages/legacy-author/legacy-widget/meta.json', Buffer.from(JSON.stringify(legacyEntry)));
    await storage.write('marketplace-registry/packages/legacy-author/legacy-widget/1.0.0.tgz', SMALL_TARBALL);
    await svc.publish(tarFor({ ...makePkg({ name: 'legacy-widget', version: '2.0.0', identity: '@legacy/widget', description: 'new public release' }), visibility: 'private' }), { ...makePkg({ name: 'legacy-widget', version: '2.0.0', identity: '@legacy/widget', description: 'new public release' }),
      visibility: 'public',
    }, 'legacy-author', 'ns-legacy');

    const migrated = (await svc.getEntry('legacy-author', 'legacy-widget'))!;
    expect(migrated.versions.map(version => ({ version: version.version, visibility: version.visibility, description: version.meta?.description }))).toEqual([
      { version: '1.0.0', visibility: 'private', description: 'legacy private release' },
      { version: '2.0.0', visibility: 'public', description: 'new public release' },
    ]);
    expect(migrated.versions[0]?.primaryKind).toBe('adapter');
    expect(svc.canAccess(migrated, null, null, '1.0.0')).toBe(false);
    expect(svc.canAccess(migrated, null, null, '2.0.0')).toBe(true);
  });

  // case: S-268.21
  it('fails closed for legacy visibility and aggregate stats when version history is ambiguous', async () => {
    const storage = createMemoryStorage();
    const cache = createMemoryCache();
    const svc = new RegistryService({
      storage, cache, logger: noopLogger, baseUrl: 'http://localhost:5071', siteUrl: 'https://kblabs.ru',
    });
    const legacyEntry: RegistryEntry = {
      name: 'legacy-stats', authorHandle: 'legacy-author', authorNamespaceId: 'ns-legacy', primaryKind: 'adapter',
      visibility: 'public', trust: 'untrusted', allowlist: [],
      versions: [{ version: '1.0.0', publishedAt: '2024-01-01T00:00:00.000Z', integrity: 'sha256-legacy' }],
      deprecated: false, featured: false, badges: [], tags: [],
      meta: makePkg({ name: 'legacy-stats', version: '1.0.0', identity: '@legacy/stats', description: 'public legacy release' }).meta,
      createdAt: '2024-01-01T00:00:00.000Z', updatedAt: '2024-01-01T00:00:00.000Z',
    };
    await storage.write('marketplace-registry/packages/legacy-author/legacy-stats/meta.json', Buffer.from(JSON.stringify(legacyEntry)));
    await storage.write('marketplace-registry/packages/legacy-author/legacy-stats/1.0.0.tgz', SMALL_TARBALL);
    await cache.set('registry:stats:legacy-author/legacy-stats', { installs: 7 });
    await svc.publish(tarFor({ ...makePkg({ name: 'legacy-stats', version: '2.0.0', identity: '@legacy/stats', description: 'private latest release' }), visibility: 'private' }), { ...makePkg({ name: 'legacy-stats', version: '2.0.0', identity: '@legacy/stats', description: 'private latest release' }),
      visibility: 'private', primaryKind: 'plugin',
    }, 'legacy-author', 'ns-legacy');
    await svc.incrementInstalls('legacy-author', 'legacy-stats', '2.0.0');

    const migrated = (await svc.getEntry('legacy-author', 'legacy-stats'))!;
    expect(migrated.versions.map(version => version.primaryKind)).toEqual(['adapter', 'plugin']);
    expect(migrated.versions[0]?.visibility).toBe('private');
    expect(svc.getVisibleEntry(migrated, null)).toBeNull();
    expect(svc.getVisibleEntry(migrated, 'ns-legacy')).toMatchObject({
      primaryKind: 'plugin', versions: [
        { version: '1.0.0', primaryKind: 'adapter' },
        { version: '2.0.0', primaryKind: 'plugin' },
      ],
    });
    await expect(svc.getStats('legacy-author', 'legacy-stats')).resolves.toEqual({ installs: 0 });
    await expect(svc.getStats('legacy-author', 'legacy-stats', 'ns-legacy')).resolves.toEqual({ installs: 8 });
    await expect(svc.listPublicPackages()).resolves.toEqual([]);
  });

  it('RS-01: stores tarball + meta, returns install command', async () => {
    const svc = makeService();
    const result = await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');

    expect(result.name).toBe('my-plugin');
    expect(result.version).toBe('1.0.0');
    expect(result.installCommand).toBe('kb marketplace install @test/my-plugin');
    expect(result.pageUrl).toBe('https://kblabs.ru/ru/marketplace/kirill/my-plugin');

    const entry = await svc.getEntry('kirill', 'my-plugin');
    expect(entry?.versions).toHaveLength(1);
    expect(entry?.versions[0]?.version).toBe('1.0.0');
  });

  // case: S-026.5
  it('RS-02: version already exists → throws VERSION_ALREADY_EXISTS without replacing bytes', async () => {
    const svc = makeService();
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');

    const replacement = tarFor(makePkg(), 'replacement');
    const err = await svc.publish(replacement, makePkg(), 'kirill', 'ns-kirill').catch(e => e);
    expect(err.code).toBe('VERSION_ALREADY_EXISTS');
    expect(err.message).toContain('Versions are immutable');
    const entry = await svc.getEntry('kirill', 'my-plugin');
    expect(entry?.versions).toHaveLength(1);
    expect(entry?.versions[0]?.integrity).toBe(`sha256-${createHash('sha256').update(SMALL_TARBALL).digest('base64')}`);
    const original = await svc.getTarball('kirill', 'my-plugin', '1.0.0');
    expect(original.tarball).toEqual(SMALL_TARBALL);
  });

  it('serializes concurrent publications so an immutable version wins only once', async () => {
    const svc = makeService();
    const replacement = tarFor(makePkg(), 'concurrent-replacement');
    const results = await Promise.allSettled([
      svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill'),
      svc.publish(replacement, makePkg(), 'kirill', 'ns-kirill'),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const entry = await svc.getEntry('kirill', 'my-plugin');
    expect(entry?.versions).toHaveLength(1);
    const stored = await svc.getTarball('kirill', 'my-plugin', '1.0.0');
    expect(`sha256-${createHash('sha256').update(stored.tarball).digest('base64')}`)
      .toBe(entry?.versions[0]?.integrity);
  });

  it('RS-03: tarball exceeds 50 MB → throws TARBALL_TOO_LARGE', async () => {
    const svc = makeService();
    const big = Buffer.alloc(51 * 1024 * 1024);

    const err = await svc.publish(big, makePkg(), 'kirill', 'ns-kirill').catch(e => e);
    expect(err.code).toBe('TARBALL_TOO_LARGE');
  });

  it('RS-04: official public + authorized publisher + signing key → trust=trusted, signature present', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const svc = makeService({
      signingPrivateKey: pem,
      officialPublisherNamespaces: ['ns-official'],
    });

    const officialReq = makePkg({ name: '@kb-labs/my-plugin', identity: '@kb-labs/my-plugin' });
    const officialTar = tarFor(officialReq);
    const result = await svc.publish(officialTar, officialReq, 'kb-labs', 'ns-official');
    expect(result.trust).toBe('trusted');
    expect(result.signature).toBeDefined();
    expect(result.signature?.algorithm).toBe('ed25519');
    expect(result.signature?.signer).toBe('kb-labs-platform');
    const integrity = `sha256-${createHash('sha256').update(officialTar).digest('base64')}`;
    const payload = Buffer.from(JSON.stringify({ integrity, pkg: 'kb-labs/@kb-labs/my-plugin@1.0.0' }));
    expect(cryptoVerify(null, payload, publicKey, Buffer.from(result.signature!.value, 'base64'))).toBe(true);
  });

  it('RS-05: public without signing key → trust=untrusted, no signature', async () => {
    const svc = makeService();
    const result = await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');
    expect(result.trust).toBe('untrusted');
    expect(result.signature).toBeUndefined();
  });

  it('RS-06: private package → no index rebuild, pageUrl still set', async () => {
    const svc = makeService();
    const result = await svc.publish(tarFor({ ...makePkg(), visibility: 'private' }), { ...makePkg(), visibility: 'private' },
      'kirill',
      'ns-kirill',
    );
    expect(result.visibility).toBe('private');
    expect(result.pageUrl).toBeDefined();
  });

  // case: S-268.22
  it('allows only the owning namespace to append a package version without mutating state on refusal', async () => {
    const storageValues = new Map<string, Buffer>();
    const storage: IStorage = {
      read: async (path) => storageValues.get(path) ?? null,
      write: vi.fn(async (path, data) => {
        storageValues.set(path, Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data));
      }),
      writeIfNotExists: async (path, data) => {
        if (storageValues.has(path)) { return false; }
        storageValues.set(path, Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data));
        return true;
      },
      delete: vi.fn(async (path) => { storageValues.delete(path); }),
      list: async (prefix) => [...storageValues.keys()].filter(path => path.startsWith(prefix)),
      exists: async (path) => storageValues.has(path),
    };
    const cache = createMemoryCache();
    const cacheDelete = vi.spyOn(cache, 'delete');
    const cacheSet = vi.spyOn(cache, 'set');
    const { privateKey } = generateKeyPairSync('ed25519');
    const svc = new RegistryService({
      storage, cache, logger: noopLogger,
      baseUrl: 'http://localhost:5071', siteUrl: 'https://kblabs.ru',
      signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    });

    await svc.publish(SMALL_TARBALL, makePkg(), 'shared-handle', 'ns-owner');
    const originalEntry = await svc.getEntry('shared-handle', 'my-plugin');
    const originalStorage = new Map([...storageValues].map(([path, value]) => [path, Buffer.from(value)]));
    const writesBeforeRefusal = vi.mocked(storage.write).mock.calls.length;
    const deletesBeforeRefusal = cacheDelete.mock.calls.length;
    const setsBeforeRefusal = cacheSet.mock.calls.length;

    const refusal = await svc.publish(tarFor(makePkg({ version: '1.1.0' }), 'attacker'), makePkg({ version: '1.1.0' }),
      'shared-handle', 'ns-other').catch(error => error);

    expect(refusal.code).toBe('FORBIDDEN');
    expect(vi.mocked(storage.write)).toHaveBeenCalledTimes(writesBeforeRefusal);
    expect(cacheDelete).toHaveBeenCalledTimes(deletesBeforeRefusal);
    expect(cacheSet).toHaveBeenCalledTimes(setsBeforeRefusal);
    expect([...storageValues.entries()]).toEqual([...originalStorage.entries()]);
    expect(await svc.getEntry('shared-handle', 'my-plugin')).toEqual(originalEntry);
    await expect(svc.getTarball('shared-handle', 'my-plugin', '1.0.0')).resolves.toMatchObject({
      tarball: SMALL_TARBALL,
      signature: undefined,
    });

    const ownerUpdate = await svc.publish(tarFor(makePkg({ version: '1.1.0' }), 'owner-release'), makePkg({ version: '1.1.0' }),
      'shared-handle', 'ns-owner');
    expect(ownerUpdate.version).toBe('1.1.0');
    const updatedEntry = await svc.getEntry('shared-handle', 'my-plugin');
    expect(updatedEntry?.versions.map(version => version.version)).toEqual(['1.0.0', '1.1.0']);
  });

  // case: S-268.22
  it('rejects unsafe publish identifiers before writes while preserving scoped names and exact SemVer', async () => {
    const values = new Map<string, Buffer>();
    const storage: IStorage = {
      read: async (path) => values.get(path) ?? null,
      write: vi.fn(async (path, data) => { values.set(path, Buffer.from(data)); }),
      writeIfNotExists: async (path, data) => {
        if (values.has(path)) { return false; }
        values.set(path, Buffer.from(data));
        return true;
      },
      delete: vi.fn(async (path) => { values.delete(path); }),
      list: async (prefix) => [...values.keys()].filter(path => path.startsWith(prefix)),
      exists: async (path) => values.has(path),
    };
    const cache = createMemoryCache();
    const cacheDelete = vi.spyOn(cache, 'delete');
    const cacheSet = vi.spyOn(cache, 'set');
    const svc = new RegistryService({ storage, cache, logger: noopLogger, baseUrl: 'http://localhost:5071' });

    const invalidAddresses: Array<[string, string, string]> = [
      ['../victim', 'my-plugin', '1.0.0'],
      ['victim', '../my-plugin', '1.0.0'],
      ['victim', '@scope/../my-plugin', '1.0.0'],
      ['victim', 'my-plugin', '1.0.0/../../meta'],
      ['victim', 'my-plugin', ' 1.0.0'],
      ['Victim', 'my-plugin', '1.0.0'],
      ['v', 'my-plugin', '1.0.0'],
    ];
    for (const [handle, name, version] of invalidAddresses) {
      const error = await svc.publish(tarFor(makePkg({ name, version })), makePkg({ name, version }), handle, 'ns-owner')
        .catch(reason => reason);
      expect(error.code).toBe('INVALID_MANIFEST');
    }
    expect(storage.write).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
    expect(cacheDelete).not.toHaveBeenCalled();
    expect(cacheSet).not.toHaveBeenCalled();

    await svc.publish(tarFor(makePkg({
      name: '@acme/test_widget.v2', version: '1.2.3-rc.1+build.7',
    })), makePkg({
      name: '@acme/test_widget.v2', version: '1.2.3-rc.1+build.7',
    }), 'valid-handle', 'ns-owner');
    const scoped = await svc.getEntry('valid-handle', '@acme/test_widget.v2');
    expect(scoped?.versions.map(version => version.version)).toEqual(['1.2.3-rc.1+build.7']);
  });

  // case: S-268.22
  it('stores case-distinct SemVer releases separately on case-insensitive storage', async () => {
    const values = new Map<string, Buffer>();
    const storage: IStorage = {
      read: async (path) => values.get(path.toLowerCase()) ?? null,
      write: async (path, data) => { values.set(path.toLowerCase(), Buffer.from(data)); },
      writeIfNotExists: async (path, data) => {
        const key = path.toLowerCase();
        if (values.has(key)) { return false; }
        values.set(key, Buffer.from(data));
        return true;
      },
      delete: async (path) => { values.delete(path.toLowerCase()); },
      list: async (prefix) => [...values.keys()].filter(path => path.startsWith(prefix.toLowerCase())),
      exists: async (path) => values.has(path.toLowerCase()),
    };
    const { privateKey } = generateKeyPairSync('ed25519');
    const svc = new RegistryService({
      storage, cache: createMemoryCache(), logger: noopLogger, baseUrl: 'http://localhost:5071',
      signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      officialPublisherNamespaces: ['ns-owner'],
    });
    const versionUpper = '1.0.0-Alpha+Build.7';
    const versionLower = '1.0.0-alpha+build.7';
    const alphaUpper = tarFor(makePkg({ name: '@kb-labs/my-plugin', identity: '@kb-labs/my-plugin', version: versionUpper }), 'alpha-upper');
    const alphaLower = tarFor(makePkg({ name: '@kb-labs/my-plugin', identity: '@kb-labs/my-plugin', version: versionLower }), 'alpha-lower');

    await svc.publish(alphaUpper, makePkg({ name: '@kb-labs/my-plugin', identity: '@kb-labs/my-plugin', version: versionUpper }), 'kb-labs', 'ns-owner');
    await svc.publish(alphaLower, makePkg({ name: '@kb-labs/my-plugin', identity: '@kb-labs/my-plugin', version: versionLower }), 'kb-labs', 'ns-owner');

    const entry = await svc.getEntry('kb-labs', '@kb-labs/my-plugin');
    expect(entry?.versions.map(version => version.version)).toEqual([versionUpper, versionLower]);
    expect((await svc.getTarball('kb-labs', '@kb-labs/my-plugin', versionUpper)).tarball).toEqual(alphaUpper);
    expect((await svc.getTarball('kb-labs', '@kb-labs/my-plugin', versionLower)).tarball).toEqual(alphaLower);
    expect(entry?.versions.every(version => version.signature?.value)).toBe(true);
    const signatureFiles = [...values.entries()].filter(([path]) => path.endsWith('.sig'));
    expect(signatureFiles).toHaveLength(2);
    expect(new Set(signatureFiles.map(([, bytes]) => JSON.parse(bytes.toString()).value)).size).toBe(2);
  });

  // case: S-268.22
  it('stores long valid SemVer versions under a filesystem-safe fixed-length key', async () => {
    const values = new Map<string, Buffer>();
    const storage: IStorage = {
      read: async (path) => values.get(path) ?? null,
      write: async (path, data) => {
        const component = path.slice(path.lastIndexOf('/') + 1);
        if (Buffer.byteLength(component, 'utf8') > 255) { throw new Error('Filesystem component too long'); }
        values.set(path, Buffer.from(data));
      },
      writeIfNotExists: async (path, data) => {
        const component = path.slice(path.lastIndexOf('/') + 1);
        if (Buffer.byteLength(component, 'utf8') > 255) { throw new Error('Filesystem component too long'); }
        if (values.has(path)) { return false; }
        values.set(path, Buffer.from(data));
        return true;
      },
      delete: async (path) => { values.delete(path); },
      list: async (prefix) => [...values.keys()].filter(path => path.startsWith(prefix)),
      exists: async (path) => values.has(path),
    };
    const svc = new RegistryService({ storage, cache: createMemoryCache(), logger: noopLogger,
      baseUrl: 'http://localhost:5071' });
    const version = `1.0.0+${'a'.repeat(200)}`;
    const tarball = tarFor(makePkg({ version }), 'long-semver');

    await expect(svc.publish(tarball, makePkg({ version }), 'long-version-owner', 'ns-owner'))
      .resolves.toMatchObject({ version });
    await expect(svc.getTarball('long-version-owner', 'my-plugin', version)).resolves.toMatchObject({ tarball });
    const versionPath = [...values.keys()].find(path => path.endsWith('.tgz'));
    expect(versionPath?.split('/').at(-1)).toMatch(/^v-[a-f0-9]{64}\.tgz$/);
  });

  // case: S-268.22
  it('reads tarballs stored under the previous hexadecimal version key', async () => {
    const values = new Map<string, Buffer>();
    const version = '1.2.3-rc.1+Build.7';
    const base = 'marketplace-registry/packages/legacy/legacy-plugin';
    const meta = makePkg({ name: 'legacy-plugin', version }).meta;
    const registryEntry: RegistryEntry = {
      name: 'legacy-plugin', authorHandle: 'legacy', authorNamespaceId: 'ns-legacy',
      primaryKind: 'plugin', visibility: 'private', legacyStatsVisibility: 'private', trust: 'untrusted',
      allowlist: [], versions: [{ version, publishedAt: '2024-01-01T00:00:00Z', integrity: 'sha256-legacy',
        visibility: 'private', meta, primaryKind: 'plugin' }],
      deprecated: false, featured: false, badges: [], tags: [], meta,
      createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
    };
    const tarball = Buffer.from('hex-key legacy release');
    values.set(`${base}/meta.json`, Buffer.from(JSON.stringify(registryEntry)));
    values.set(`${base}/v-${Buffer.from(version, 'utf8').toString('hex')}.tgz`, tarball);
    const storage: IStorage = {
      read: async (path) => values.get(path) ?? null,
      write: async (path, data) => { values.set(path, Buffer.from(data)); },
      delete: async (path) => { values.delete(path); },
      list: async (prefix) => [...values.keys()].filter(path => path.startsWith(prefix)),
      exists: async (path) => values.has(path),
    };
    const svc = new RegistryService({ storage, cache: createMemoryCache(), logger: noopLogger,
      baseUrl: 'http://localhost:5071' });

    await expect(svc.getTarball('legacy', 'legacy-plugin', version)).resolves.toMatchObject({ tarball });
  });

  // case: S-268.22
  it('falls back to a long raw-version tarball when its former hex path exceeds the filesystem limit', async () => {
    const values = new Map<string, Buffer>();
    const version = `1.0.0+${'a'.repeat(140)}`;
    const base = 'marketplace-registry/packages/legacy/legacy-plugin';
    const meta = makePkg({ name: 'legacy-plugin', version }).meta;
    const registryEntry: RegistryEntry = {
      name: 'legacy-plugin', authorHandle: 'legacy', authorNamespaceId: 'ns-legacy',
      primaryKind: 'plugin', visibility: 'private', legacyStatsVisibility: 'private', trust: 'untrusted',
      allowlist: [], versions: [{ version, publishedAt: '2024-01-01T00:00:00Z', integrity: 'sha256-legacy',
        visibility: 'private', meta, primaryKind: 'plugin' }],
      deprecated: false, featured: false, badges: [], tags: [], meta,
      createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
    };
    const tarball = Buffer.from('long raw-key legacy release');
    values.set(`${base}/meta.json`, Buffer.from(JSON.stringify(registryEntry)));
    values.set(`${base}/${version}.tgz`, tarball);
    const enforceComponentLimit = (path: string) => {
      const component = path.slice(path.lastIndexOf('/') + 1);
      if (Buffer.byteLength(component, 'utf8') > 255) {
        throw Object.assign(new Error('File name too long'), { code: 'ENAMETOOLONG' });
      }
    };
    const storage: IStorage = {
      read: async (path) => { enforceComponentLimit(path); return values.get(path) ?? null; },
      write: async (path, data) => { enforceComponentLimit(path); values.set(path, Buffer.from(data)); },
      delete: async (path) => { values.delete(path); },
      list: async (prefix) => [...values.keys()].filter(path => path.startsWith(prefix)),
      exists: async (path) => values.has(path),
    };
    const svc = new RegistryService({ storage, cache: createMemoryCache(), logger: noopLogger,
      baseUrl: 'http://localhost:5071' });

    await expect(svc.getTarball('legacy', 'legacy-plugin', version)).resolves.toMatchObject({ tarball });
  });

  // case: S-268.22
  it('rejects appends to a non-canonical legacy author handle', async () => {
    const values = new Map<string, Buffer>();
    const legacyName = 'Legacy.Plugin_Name';
    const legacyHandle = 'Legacy.Author';
    const legacyMeta = { ...makePkg({ name: legacyName }).meta, version: '1.0.0' };
    const legacyEntry: RegistryEntry = {
      name: legacyName, authorHandle: legacyHandle, authorNamespaceId: 'ns-legacy',
      primaryKind: 'plugin', visibility: 'private', legacyStatsVisibility: 'private', trust: 'untrusted',
      allowlist: [], versions: [{ version: '1.0.0', publishedAt: '2024-01-01T00:00:00Z',
        integrity: 'sha256-legacy', visibility: 'private', meta: legacyMeta, primaryKind: 'plugin' }],
      deprecated: false, featured: false, badges: [], tags: [], meta: legacyMeta,
      createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
    };
    const base = `marketplace-registry/packages/${legacyHandle}/${legacyName}`;
    values.set(`${base}/meta.json`, Buffer.from(JSON.stringify(legacyEntry)));
    values.set(`${base}/1.0.0.tgz`, SMALL_TARBALL);
    const storage: IStorage = {
      read: async (path) => values.get(path) ?? null,
      write: async (path, data) => { values.set(path, Buffer.from(data)); },
      delete: async (path) => { values.delete(path); },
      list: async (prefix) => [...values.keys()].filter(path => path.startsWith(prefix)),
      exists: async (path) => values.has(path),
    };
    const svc = new RegistryService({ storage, cache: createMemoryCache(), logger: noopLogger,
      baseUrl: 'http://localhost:5071' });

    await expect(
      svc.publish(tarFor(makePkg({ name: legacyName, version: '1.1.0' })), makePkg({ name: legacyName, version: '1.1.0' }), legacyHandle, 'ns-legacy'),
    ).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });
    expect((await svc.getEntry(legacyHandle, legacyName))?.versions.map(version => version.version))
      .toEqual(['1.0.0']);
  });

  // case: S-268.22
  it('serializes concurrent case aliases of a canonical package on case-insensitive storage', async () => {
    const values = new Map<string, Buffer>();
    const pkgName = 'Canonical.Plugin_Name';
    const canonicalHandle = 'canonical-author';
    const initialMeta = { ...makePkg({ name: pkgName }).meta, version: '1.0.0' };
    const initialEntry: RegistryEntry = {
      name: pkgName, authorHandle: canonicalHandle, authorNamespaceId: 'ns-canonical',
      primaryKind: 'plugin', visibility: 'private', legacyStatsVisibility: 'private', trust: 'untrusted',
      allowlist: [], versions: [{ version: '1.0.0', publishedAt: '2024-01-01T00:00:00Z',
        integrity: 'sha256-init', visibility: 'private', meta: initialMeta, primaryKind: 'plugin' }],
      deprecated: false, featured: false, badges: [], tags: [], meta: initialMeta,
      createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z',
    };
    const base = `marketplace-registry/packages/${canonicalHandle}/${pkgName}`;
    values.set(`${base.toLowerCase()}/meta.json`, Buffer.from(JSON.stringify(initialEntry)));
    values.set(`${base.toLowerCase()}/v-312e302e30.tgz`, SMALL_TARBALL);
    const storage: IStorage = {
      read: async (path) => values.get(path.toLowerCase()) ?? null,
      write: async (path, data) => { values.set(path.toLowerCase(), Buffer.from(data)); },
      writeIfNotExists: async (path, data) => {
        const key = path.toLowerCase();
        if (values.has(key)) { return false; }
        values.set(key, Buffer.from(data));
        return true;
      },
      delete: async (path) => { values.delete(path.toLowerCase()); },
      list: async (prefix) => [...values.keys()].filter(path => path.startsWith(prefix.toLowerCase())),
      exists: async (path) => values.has(path.toLowerCase()),
    };
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const svc = new RegistryService({ storage, cache: createMemoryCache(), logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      officialNamespaces: ['canonical-author'],
      officialPublisherNamespaces: ['ns-canonical'],
    });

    await svc.getEntry(canonicalHandle, pkgName);
    await svc.getEntry(canonicalHandle, pkgName.toLowerCase());

    await Promise.all([
      svc.publish(tarFor(makePkg({ name: pkgName, version: '1.1.0' }), 'upper-alias'), makePkg({ name: pkgName, version: '1.1.0' }),
        canonicalHandle, 'ns-canonical'),
      svc.publish(tarFor(makePkg({ name: pkgName.toLowerCase(), version: '1.2.0' }), 'lower-alias'), makePkg({ name: pkgName.toLowerCase(), version: '1.2.0' }),
        canonicalHandle, 'ns-canonical'),
    ]);

    const storedEntry = JSON.parse(values.get(`${base.toLowerCase()}/meta.json`)!.toString()) as RegistryEntry;
    const entry = await svc.getEntry(canonicalHandle, pkgName);
    expect(storedEntry.versions.map(version => version.version)).toEqual(['1.0.0', '1.1.0', '1.2.0']);
    expect(entry?.versions.map(version => version.version)).toEqual(['1.0.0', '1.1.0', '1.2.0']);
    expect((await svc.getEntry(canonicalHandle, pkgName.toLowerCase()))?.versions.map(version => version.version))
      .toEqual(['1.0.0', '1.1.0', '1.2.0']);
    expect((await svc.getTarball(canonicalHandle, pkgName, '1.1.0')).tarball).toEqual(tarFor(makePkg({ name: pkgName, version: '1.1.0' }), 'upper-alias'));
    expect((await svc.getTarball(canonicalHandle, pkgName.toLowerCase(), '1.2.0')).tarball)
      .toEqual(tarFor(makePkg({ name: pkgName.toLowerCase(), version: '1.2.0' }), 'lower-alias'));

    const resolved = await svc.resolveIdentity(initialMeta.identity, 'ns-canonical', null, '1.2.0');
    if (resolved.status !== 'found') { throw new Error('Canonical alias release did not resolve'); }
    const { integrity, version, signatureSubject, signature } = resolved.package;
    if (!integrity || !version || !signatureSubject || !signature) {
      throw new Error('Resolved canonical alias release is missing signature data');
    }
    const payload = Buffer.from(JSON.stringify({ integrity, pkg: `${signatureSubject}@${version}` }));
    expect(cryptoVerify(null, payload, publicKey, Buffer.from(signature.value, 'base64'))).toBe(true);
  });

  // case: S-268.22
  it('serializes simultaneous first publication so only one namespace owns the package', async () => {
    const svc = makeService();
    const results = await Promise.allSettled([
      svc.publish(SMALL_TARBALL, makePkg(), 'first-owner', 'ns-first'),
      svc.publish(tarFor(makePkg(), 'second-ns'), makePkg(), 'first-owner', 'ns-second'),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason.code).toBe('FORBIDDEN');
    const entry = await svc.getEntry('first-owner', 'my-plugin');
    expect(['ns-first', 'ns-second']).toContain(entry?.authorNamespaceId);
    expect(entry?.versions).toHaveLength(1);
  });

  it('RS-07: second version publishes, entry has two versions', async () => {
    const svc = makeService();
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');
    await svc.publish(tarFor(makePkg({ version: '1.1.0' })), makePkg({ version: '1.1.0' }), 'kirill', 'ns-kirill');

    const entry = await svc.getEntry('kirill', 'my-plugin');
    expect(entry?.versions).toHaveLength(2);
  });
});

describe('RegistryService.yank', () => {
  it('RS-10: yank marks version, yanked=true on version entry', async () => {
    const svc = makeService();
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');
    await svc.yank('kirill', 'my-plugin', '1.0.0', 'security issue');

    const entry = await svc.getEntry('kirill', 'my-plugin');
    const v = entry?.versions.find(v => v.version === '1.0.0');
    expect(v?.yanked).toBe(true);
    expect(v?.yankReason).toBe('security issue');
  });

  it('RS-11: yank unknown version → throws VERSION_NOT_FOUND', async () => {
    const svc = makeService();
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');

    const err = await svc.yank('kirill', 'my-plugin', '9.9.9').catch(e => e);
    expect(err.code).toBe('VERSION_NOT_FOUND');
  });

  it('RS-12: getTarball for yanked version → throws VERSION_YANKED', async () => {
    const svc = makeService();
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');
    await svc.yank('kirill', 'my-plugin', '1.0.0');

    const err = await svc.getTarball('kirill', 'my-plugin', '1.0.0').catch(e => e);
    expect(err.code).toBe('VERSION_YANKED');
  });

  it('RS-13: resolveIdentity for exact yanked version throws VERSION_YANKED for authorized callers and hides private yanked versions', async () => {
    const svc = makeService();
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');
    await svc.yank('kirill', 'my-plugin', '1.0.0', 'security');
    const pubErr = await svc.resolveIdentity('@test/my-plugin', null, null, '1.0.0').catch(e => e);
    expect(pubErr.code).toBe('VERSION_YANKED');

    const privateSvc = makeService();
    await privateSvc.publish(
      SMALL_TARBALL,
      { ...makePkg(), visibility: 'private' as const },
      'kirill',
      'ns-kirill',
    );
    await privateSvc.yank('kirill', 'my-plugin', '1.0.0', 'security');
    const ownerErr = await privateSvc.resolveIdentity('@test/my-plugin', 'ns-kirill', null, '1.0.0').catch(e => e);
    expect(ownerErr.code).toBe('VERSION_YANKED');
    const outsiderRes = await privateSvc.resolveIdentity('@test/my-plugin', 'ns-other', null, '1.0.0');
    expect(outsiderRes.status).toBe('not-found-owned');
  });
});

describe('RegistryService.deprecate', () => {
  it('RS-20: marks package as deprecated with message', async () => {
    const svc = makeService();
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');
    await svc.deprecate('kirill', 'my-plugin', 'use v2 instead');

    const entry = await svc.getEntry('kirill', 'my-plugin');
    expect(entry?.deprecated).toBe(true);
    expect(entry?.deprecateMessage).toBe('use v2 instead');
  });

  it('RS-21: deprecated package excluded from public index', async () => {
    const svc = makeService();
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');
    await svc.deprecate('kirill', 'my-plugin');

    const index = await svc.listPublicPackages();
    expect(index.find(p => p.name === 'my-plugin')).toBeUndefined();
  });

  it('RS-22: deprecate non-existent package → throws PACKAGE_NOT_FOUND', async () => {
    const svc = makeService();
    const err = await svc.deprecate('kirill', 'ghost').catch(e => e);
    expect(err.code).toBe('PACKAGE_NOT_FOUND');
  });
});

describe('RegistryService.getTarball', () => {
  it('RS-30: returns correct tarball bytes', async () => {
    const svc = makeService();
    const tarball = tarFor(makePkg(), 'fake-tarball-data');
    await svc.publish(tarball, makePkg(), 'kirill', 'ns-kirill');

    const { tarball: got } = await svc.getTarball('kirill', 'my-plugin', '1.0.0');
    expect(got).toEqual(tarball);
  });

  it('RS-31: unknown package → PACKAGE_NOT_FOUND via requireEntry', async () => {
    const svc = makeService();
    const err = await svc.getTarball('kirill', 'ghost', '1.0.0').catch(e => e);
    expect(err.code).toBe('PACKAGE_NOT_FOUND');
  });

  // case: S-340.2
  it('rechecks private package access against the current Registry entry before reading tarball bytes', async () => {
    const storage = createMemoryStorage();
    const cache = createMemoryCache();
    const svc = makeService({ storage, cache });
    await svc.publish(tarFor({ ...makePkg(), visibility: 'private' }), { ...makePkg(), visibility: 'private' }, 'kirill', 'owner-namespace');
    await svc.addToAllowlist('kirill', 'my-plugin', 'recipient-namespace');
    const tarballRead = vi.spyOn(storage, 'read');
    const metadataPath = 'marketplace-registry/packages/kirill/my-plugin/meta.json';
    const stored = JSON.parse((await storage.read(metadataPath))!.toString()) as RegistryEntry;
    stored.allowlist = [];
    await storage.write(metadataPath, Buffer.from(JSON.stringify(stored)));
    await cache.clear();
    tarballRead.mockClear();

    await expect(svc.getTarball('kirill', 'my-plugin', '1.0.0', { namespaceId: 'recipient-namespace' }))
      .rejects.toMatchObject({ code: 'VERSION_NOT_FOUND' });

    expect(tarballRead.mock.calls.some(([storagePath]) => storagePath.endsWith('.tgz'))).toBe(false);
  });
});

describe('RegistryService.canAccess', () => {
  let entry: RegistryEntry;

  beforeEach(() => {
    entry = {
      name: 'my-plugin',
      authorHandle: 'kirill',
      authorNamespaceId: 'ns-kirill',
      primaryKind: 'plugin',
      visibility: 'private',
      trust: 'untrusted',
      allowlist: ['ns-bob'],
      versions: [],
      deprecated: false,
      featured: false,
      badges: [],
      tags: [],
      meta: { name: 'my-plugin', version: '1.0.0', identity: '@kirill/my-plugin' },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  });

  it('RS-40: public package → always accessible', () => {
    const svc = makeService();
    expect(svc.canAccess({ ...entry, visibility: 'public' }, null)).toBe(true);
    expect(svc.canAccess({ ...entry, visibility: 'public' }, 'ns-stranger')).toBe(true);
  });

  it('RS-41: private + author → accessible', () => {
    const svc = makeService();
    expect(svc.canAccess(entry, 'ns-kirill')).toBe(true);
  });

  it('RS-42: private + allowlisted user → accessible', () => {
    const svc = makeService();
    expect(svc.canAccess(entry, 'ns-bob')).toBe(true);
  });

  it('RS-43: private + unknown user → denied', () => {
    const svc = makeService();
    expect(svc.canAccess(entry, 'ns-stranger')).toBe(false);
  });

  it('RS-44: private + no auth → denied', () => {
    const svc = makeService();
    expect(svc.canAccess(entry, null)).toBe(false);
  });

  it('RS-45: private + valid share token → accessible without account', () => {
    const svc = makeService();
    const token = { pkg: 'kirill/my-plugin' };
    expect(svc.canAccess(entry, null, token)).toBe(true);
  });

  it('RS-46: private + share token for wrong package → denied', () => {
    const svc = makeService();
    const token = { pkg: 'kirill/other-plugin' };
    expect(svc.canAccess(entry, null, token)).toBe(false);
  });
});

describe('RegistryService.shareToken', () => {
  // case: S-252.2
  it('stores share-token credentials by digest and continues to resolve legacy cache entries', async () => {
    const cache = createMemoryCache();
    const setSpy = vi.spyOn(cache, 'set');
    const svc = makeService({ cache });
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');
    setSpy.mockClear();

    const { token } = await svc.createShareToken('kirill', 'my-plugin', 60_000);
    const digest = createHash('sha256').update(token).digest('hex');
    expect(setSpy).toHaveBeenCalledWith(`registry:sharetoken:sha256:${digest}`, expect.any(Object), 60_000);
    expect(JSON.stringify(setSpy.mock.calls)).not.toContain(token);

    const previouslyIssuedToken = `kbrt_${'b'.repeat(32)}`;
    await cache.set(`registry:sharetoken:${previouslyIssuedToken}`, {
      pkg: 'kirill/my-plugin',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }, 60_000);
    await expect(svc.resolveShareToken(previouslyIssuedToken)).resolves.toMatchObject({ pkg: 'kirill/my-plugin' });
    expect(await cache.get(`registry:sharetoken:sha256:${createHash('sha256').update(previouslyIssuedToken).digest('hex')}`))
      .toBeNull();
  });

  it('keeps parallel legacy-token resolutions successful when another lookup is delayed', async () => {
    const cache = createMemoryCache();
    const svc = makeService({ cache });
    const token = `kbrt_${'c'.repeat(32)}`;
    const digestKey = `registry:sharetoken:sha256:${createHash('sha256').update(token).digest('hex')}`;
    const legacyKey = `registry:sharetoken:${token}`;
    await cache.set(legacyKey, {
      pkg: 'kirill/my-plugin', expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }, 60_000);

    const realGet = cache.get.bind(cache);
    let releaseFirstDigestRead!: () => void;
    let signalFirstDigestRead!: () => void;
    const firstDigestRead = new Promise<void>((resolve) => { signalFirstDigestRead = resolve; });
    const allowFirstDigestRead = new Promise<void>((resolve) => { releaseFirstDigestRead = resolve; });
    let digestReads = 0;
    vi.spyOn(cache, 'get').mockImplementation(async (key) => {
      if (key === digestKey && digestReads++ === 0) {
        signalFirstDigestRead();
        await allowFirstDigestRead;
        return null;
      }
      return realGet(key);
    });

    const delayed = svc.resolveShareToken(token);
    await firstDigestRead;
    const firstResult = await svc.resolveShareToken(token);
    releaseFirstDigestRead();

    expect(firstResult).toMatchObject({ pkg: 'kirill/my-plugin' });
    await expect(delayed).resolves.toMatchObject({ pkg: 'kirill/my-plugin' });
  });

  it('does not resurrect a legacy token after a concurrent revoke', async () => {
    const cache = createMemoryCache();
    const svc = makeService({ cache });
    const token = `kbrt_${'d'.repeat(32)}`;
    const digestKey = `registry:sharetoken:sha256:${createHash('sha256').update(token).digest('hex')}`;
    const legacyKey = `registry:sharetoken:${token}`;
    await cache.set(legacyKey, {
      pkg: 'kirill/my-plugin', expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }, 60_000);

    const realGet = cache.get.bind(cache);
    let releaseLegacyRead!: () => void;
    let signalLegacyRead!: () => void;
    const legacyReadStarted = new Promise<void>((resolve) => { signalLegacyRead = resolve; });
    const allowLegacyRead = new Promise<void>((resolve) => { releaseLegacyRead = resolve; });
    vi.spyOn(cache, 'get').mockImplementation(async (key) => {
      const value = await realGet(key);
      if (key === legacyKey) {
        signalLegacyRead();
        await allowLegacyRead;
      }
      return value;
    });

    const inFlight = svc.resolveShareToken(token);
    await legacyReadStarted;
    await cache.delete(legacyKey);
    releaseLegacyRead();

    await expect(inFlight).resolves.toMatchObject({ pkg: 'kirill/my-plugin' });
    await expect(svc.resolveShareToken(token)).resolves.toBeNull();
    expect(await realGet(digestKey)).toBeNull();
  });

  it('rejects malformed and digest-namespace inputs before consulting the cache', async () => {
    const cache = createMemoryCache();
    const svc = makeService({ cache });
    const cacheGet = vi.spyOn(cache, 'get');
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const digestNamespaceToken = `sha256:${'e'.repeat(64)}`;
    const malformedTokens = [
      'kbrt_unknown',
      'kbrt_ABCDEF0123456789abcdef0123456789',
      'sha256:short-digest',
      digestNamespaceToken,
      `registry:sharetoken:${digestNamespaceToken}`,
    ];

    for (const token of malformedTokens) {
      await cache.set(`registry:sharetoken:${token}`, { pkg: 'kirill/my-plugin', expiresAt }, 60_000);
      await expect(svc.resolveShareToken(token)).resolves.toBeNull();
    }

    expect(cacheGet).not.toHaveBeenCalled();
  });

  // case: S-340.1
  it('RS-50: createShareToken + resolveShareToken round trip', async () => {
    const svc = makeService();
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');

    const { token, pkg, expiresAt } = await svc.createShareToken('kirill', 'my-plugin', 60_000);
    expect(token).toMatch(/^kbrt_[A-Za-z0-9_-]{43}$/);
    expect(pkg).toBe('kirill/my-plugin');
    expect(expiresAt).toBeTruthy();

    const resolved = await svc.resolveShareToken(token);
    expect(resolved?.pkg).toBe('kirill/my-plugin');
  });

  it('RS-51: unknown token → resolves to null', async () => {
    const svc = makeService();
    const result = await svc.resolveShareToken('kbrt_unknown');
    expect(result).toBeNull();
  });
});

describe('RegistryService.stats', () => {
  it('RS-60: initial stats are zero', async () => {
    const svc = makeService();
    const stats = await svc.getStats('kirill', 'my-plugin');
    expect(stats.installs).toBe(0);
  });

  it('RS-61: incrementInstalls increments counter', async () => {
    const svc = makeService();
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');
    await svc.incrementInstalls('kirill', 'my-plugin');
    await svc.incrementInstalls('kirill', 'my-plugin');

    const stats = await svc.getStats('kirill', 'my-plugin');
    expect(stats.installs).toBe(2);
  });
});

describe('RegistryService.listPublicPackages', () => {
  it('RS-70: empty registry returns empty array', async () => {
    const svc = makeService();
    const list = await svc.listPublicPackages();
    expect(list).toEqual([]);
  });

  it('RS-71: public packages appear in index, private do not', async () => {
    const svc = makeService();
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');
    await svc.publish(tarFor({ ...makePkg({ name: 'private-plugin' }), visibility: 'private' }), { ...makePkg({ name: 'private-plugin' }), visibility: 'private' }, 'kirill', 'ns-kirill');

    const list = await svc.listPublicPackages();
    expect(list.find(p => p.name === 'my-plugin')).toMatchObject({ identity: '@test/my-plugin' });
    expect(list.find(p => p.name === 'private-plugin')).toBeUndefined();
    await expect(svc.searchPackages('@test/my-plugin')).resolves.toEqual([
      expect.objectContaining({ name: 'my-plugin', identity: '@test/my-plugin' }),
    ]);
  });

  it('ignores and invalidates the legacy warm catalog index cache key', async () => {
    const cache = createMemoryCache();
    const svc = new RegistryService({
      storage: createMemoryStorage(), cache, logger: noopLogger,
      baseUrl: 'http://localhost:5071', siteUrl: 'https://kblabs.ru',
    });
    await cache.set('registry:search:__index', [{
      handle: 'private-author', name: 'hidden', fullName: 'private-author/hidden', version: '9.9.9',
      description: 'legacy cached private metadata', primaryKind: 'plugin', installs: 123,
    }]);

    await expect(svc.listPublicPackages()).resolves.toEqual([]);
    expect(await cache.get('registry:search:__index')).toEqual(expect.arrayContaining([
      expect.objectContaining({ description: 'legacy cached private metadata' }),
    ]));

    await svc.publish(tarFor(makePkg({ name: 'public-widget', description: 'safe catalog metadata' })), makePkg({ name: 'public-widget', description: 'safe catalog metadata' }), 'public-author', 'ns-public');

    expect(await cache.get('registry:search:__index')).toBeNull();
    await expect(svc.listPublicPackages()).resolves.toEqual([
      expect.objectContaining({ name: 'public-widget', description: 'safe catalog metadata' }),
    ]);
  });

  it('RS-72: featured packages appear first', async () => {
    const svc = makeService();
    await svc.publish(SMALL_TARBALL, makePkg(), 'kirill', 'ns-kirill');
    await svc.publish(tarFor(makePkg({ name: 'featured-plugin' })), makePkg({ name: 'featured-plugin' }), 'alice', 'ns-alice');
    await svc.setFeatured('alice', 'featured-plugin', true);

    const list = await svc.listPublicPackages();
    expect(list[0]?.name).toBe('featured-plugin');
  });

  it('does not serve a stale filtered search result after package metadata changes', async () => {
    const svc = makeService();
    await svc.publish(tarFor(makePkg({ description: 'before update' })), makePkg({ description: 'before update' }), 'kirill', 'ns-kirill');
    await expect(svc.searchPackages('my-plugin')).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ description: 'before update' }),
    ]));

    await svc.updateMeta('kirill', 'my-plugin', { description: 'after update' });

    await expect(svc.searchPackages('my-plugin')).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ description: 'after update' }),
    ]));
  });
});

describe('S-380.4 — Registry handle ownership, metadata allowlist, address validation, bounded search & resolve cache', () => {
  // case: S-380.4
  it('binds an authorHandle to its first publishing namespace and blocks squatting', async () => {
    const svc = makeService();
    await svc.publish(tarFor(makePkg({ name: 'pkg-a', identity: '@acme/pkg-a' })), makePkg({ name: 'pkg-a', identity: '@acme/pkg-a' }), 'acme', 'ns-1');

    // Same namespace can publish another package under the same handle.
    await expect(
      svc.publish(tarFor(makePkg({ name: 'pkg-b', identity: '@acme/pkg-b' })), makePkg({ name: 'pkg-b', identity: '@acme/pkg-b' }), 'acme', 'ns-1'),
    ).resolves.toMatchObject({ handle: 'acme', name: 'pkg-b' });

    // Different namespace cannot squat a new package under 'acme'.
    await expect(
      svc.publish(tarFor(makePkg({ name: 'pkg-c', identity: '@acme/pkg-c' })), makePkg({ name: 'pkg-c', identity: '@acme/pkg-c' }), 'acme', 'ns-2'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  // case: S-380.4
  it('rejects immutable manifest fields in updateMeta while allowing descriptive fields', async () => {
    const svc = makeService();
    await svc.publish(tarFor(makePkg({ name: 'pkg-a', identity: '@acme/pkg-a' })), makePkg({ name: 'pkg-a', identity: '@acme/pkg-a' }), 'acme', 'ns-1');

    for (const forbidden of [
      { identity: '@evil/hijack' },
      { version: '9.9.9' },
      { name: 'other-name' },
    ]) {
      await expect(svc.updateMeta('acme', 'pkg-a', forbidden)).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });
    }

    await expect(
      svc.updateMeta('acme', 'pkg-a', { description: 'updated desc', keywords: ['safe'], homepage: 'https://example.com' }),
    ).resolves.toBeUndefined();
    const entry = await svc.getEntry('acme', 'pkg-a');
    expect(entry?.meta.description).toBe('updated desc');
    expect(entry?.meta.identity).toBe('@acme/pkg-a');
    expect(entry?.meta.version).toBe('1.0.0');
  });

  // case: S-380.4
  it('validates address segments before touching storage on read and mutation methods', async () => {
    const base = createMemoryStorage();
    const readSpy = vi.spyOn(base, 'read');
    const writeSpy = vi.spyOn(base, 'write');
    const svc = makeService({ storage: base });

    await expect(svc.getEntry('../etc', 'passwd')).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });
    await expect(svc.getTarball('acme', '../passwd', '1.0.0')).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });
    await expect(svc.updateMeta('../x', 'y', { description: 'bad' })).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });
    await expect(svc.yank('acme', 'pkg', '../1.0.0')).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });
    await expect(svc.deprecate('../x', 'pkg')).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });
    await expect(svc.addToAllowlist('acme', '../pkg', 'ns-2')).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });
    await expect(svc.createShareToken('../x', 'pkg')).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });
    await expect(svc.setFeatured('acme', '../pkg', true)).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });
    expect(readSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
  });

  // case: S-380.4
  it('filters cached public catalog in memory without writing per-query cache keys', async () => {
    const cache = createMemoryCache();
    const setSpy = vi.spyOn(cache, 'set');
    const svc = makeService({ cache });
    await svc.publish(tarFor(makePkg({ name: 'search-me', description: 'unique keyword' })), makePkg({ name: 'search-me', description: 'unique keyword' }), 'acme', 'ns-1');
    setSpy.mockClear();

    const first = await svc.searchPackages('unique');
    expect(first).toHaveLength(1);
    const queryKeys = setSpy.mock.calls.map(([k]) => String(k)).filter(k => k.includes(':query:'));
    expect(queryKeys).toEqual([]);
  });

  // case: S-380.4
  it('caches resolveIdentity entries and invalidates on public and private mutations', async () => {
    const storage = createMemoryStorage();
    const listSpy = vi.spyOn(storage, 'list');
    const svc = makeService({ storage });
    await svc.publish(tarFor({ ...makePkg({ name: 'priv-a', identity: '@acme/priv-a' }), visibility: 'private' }), { ...makePkg({ name: 'priv-a', identity: '@acme/priv-a' }), visibility: 'private' }, 'acme', 'ns-1');
    listSpy.mockClear();

    expect((await svc.resolveIdentity('@acme/priv-a', 'ns-1')).status).toBe('found');
    expect((await svc.resolveIdentity('@acme/priv-a', 'ns-1')).status).toBe('found');
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Private allowlist mutation must invalidate cached resolve entries.
    await svc.addToAllowlist('acme', 'priv-a', 'ns-2');
    expect((await svc.resolveIdentity('@acme/priv-a', 'ns-2')).status).toBe('found');
    expect(listSpy).toHaveBeenCalledTimes(2);
  });

  // case: S-380.4
  it('validates metadata field types and bounds on publish and updateMeta', async () => {
    const svc = makeService();
    await expect(
      svc.publish(tarFor({ ...makePkg({ name: 'bad-desc' }), visibility: 'private' }), { ...makePkg({ name: 'bad-desc' }), meta: { ...makePkg({ name: 'bad-desc' }).meta, description: 'x'.repeat(2001) } }, 'acme', 'ns-1'),
    ).rejects.toMatchObject({ code: 'INVALID_METADATA' });
    await expect(
      svc.publish(tarFor({ ...makePkg({ name: 'bad-readme' }), visibility: 'private' }), { ...makePkg({ name: 'bad-readme' }), meta: { ...makePkg({ name: 'bad-readme' }).meta, readme: 'r'.repeat(256_001) } }, 'acme', 'ns-1'),
    ).rejects.toMatchObject({ code: 'INVALID_METADATA' });
    await expect(
      svc.publish(tarFor({ ...makePkg({ name: 'bad-kw' }), visibility: 'private' }), { ...makePkg({ name: 'bad-kw' }), meta: { ...makePkg({ name: 'bad-kw' }).meta, keywords: Array.from({ length: 33 }, (_, i) => `k${i}`) } }, 'acme', 'ns-1'),
    ).rejects.toMatchObject({ code: 'INVALID_METADATA' });
    await expect(
      svc.publish(tarFor({ ...makePkg({ name: 'bad-vis' }), visibility: 'private' }), { ...makePkg({ name: 'bad-vis' }), visibility: 'internal' as 'public' }, 'acme', 'ns-1'),
    ).rejects.toMatchObject({ code: 'INVALID_METADATA' });

    await svc.publish(tarFor(makePkg({ name: 'good-pkg', identity: '@acme/good-pkg' })), makePkg({ name: 'good-pkg', identity: '@acme/good-pkg' }), 'acme', 'ns-1');
    await expect(svc.updateMeta('acme', 'good-pkg', { description: 123 as unknown as string })).rejects.toMatchObject({ code: 'INVALID_METADATA' });
    await expect(svc.updateMeta('acme', 'good-pkg', { keywords: ['a'.repeat(65)] })).rejects.toMatchObject({ code: 'INVALID_METADATA' });
  });

  // case: S-380.4
  it('serializes concurrent handle ownership across different packages and folds handle case', async () => {
    const svc = makeService();
    const results = await Promise.allSettled([
      svc.publish(tarFor(makePkg({ name: 'pkg-a', identity: '@team/pkg-a' })), makePkg({ name: 'pkg-a', identity: '@team/pkg-a' }), 'team', 'ns-1'),
      svc.publish(tarFor(makePkg({ name: 'pkg-b', identity: '@team/pkg-b' })), makePkg({ name: 'pkg-b', identity: '@team/pkg-b' }), 'team', 'ns-2'),
    ]);
    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'FORBIDDEN' });

    // Non-canonical handle is rejected unconditionally
    await expect(
      svc.publish(tarFor(makePkg({ name: 'pkg-a', identity: '@team/pkg-a' })), makePkg({ name: 'pkg-a', identity: '@team/pkg-a' }), 'Team', 'ns-1'),
    ).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });

    // resolveIdentity folds handle case consistently
    await expect(svc.resolveIdentity('TEAM/missing')).resolves.toEqual({ status: 'not-found-owned' });
  });
});

describe('RegistryService official-only signing and channels', () => {
  it('signs authorized official publisher uploads for reserved identities with Ed25519', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const svc = makeService({
      signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      officialPublisherNamespaces: ['ns-official'],
    });

    const adapterReq = makePkg({ name: '@kb-labs/official-adapter', identity: '@kb-labs/official-adapter', version: '2.0.0' });
    const adapterTar = tarFor(adapterReq);
    const result = await svc.publish(adapterTar, adapterReq, 'kb-labs', 'ns-official');
    expect(result.trust).toBe('trusted');
    expect(result.signature?.algorithm).toBe('ed25519');
    const integrity = `sha256-${createHash('sha256').update(adapterTar).digest('base64')}`;
    const payload = Buffer.from(JSON.stringify({ integrity, pkg: 'kb-labs/@kb-labs/official-adapter@2.0.0' }));
    expect(cryptoVerify(null, payload, publicKey, Buffer.from(result.signature!.value, 'base64'))).toBe(true);
  });

  it('accepts third-party uploads unsigned with exact SHA-256 integrity even when signing key is configured', async () => {
    const storage = createMemoryStorage();
    const { privateKey } = generateKeyPairSync('ed25519');
    const svc = makeService({
      storage,
      signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      officialPublisherNamespaces: ['ns-official'],
    });

    const payload = tarFor(makePkg({ name: 'community-plugin', identity: '@community/community-plugin', version: '1.0.0' }), 'third-party');
    const expectedIntegrity = `sha256-${createHash('sha256').update(payload).digest('base64')}`;

    const thirdParty = await svc.publish(
      payload,
      makePkg({ name: 'community-plugin', identity: '@community/community-plugin', version: '1.0.0' }),
      'community',
      'ns-community',
    );
    expect(thirdParty.trust).toBe('untrusted');
    expect(thirdParty.signature).toBeUndefined();

    const sigFiles = (await storage.list('marketplace-registry/')).filter(p => p.endsWith('.sig'));
    expect(sigFiles).toHaveLength(0);

    const entry = await svc.getEntry('community', 'community-plugin');
    expect(entry?.versions[0]?.integrity).toBe(expectedIntegrity);
    expect(entry?.versions[0]?.signature).toBeUndefined();

    const resolved = await svc.resolveIdentity('@community/community-plugin');
    expect(resolved).toMatchObject({
      status: 'found',
      package: { integrity: expectedIntegrity },
    });
    if (resolved.status === 'found') {
      expect(resolved.package.signature).toBeUndefined();
    }

    // Even an official publisher uploading a non-official identity stays unsigned.
    const officialNonReserved = await svc.publish(
      tarFor(makePkg({ name: 'personal-tool', identity: '@personal/personal-tool', version: '1.0.0' }), 'personal-tool'),
      makePkg({ name: 'personal-tool', identity: '@personal/personal-tool', version: '1.0.0' }),
      'personal',
      'ns-official',
    );
    expect(officialNonReserved.trust).toBe('untrusted');
    expect(officialNonReserved.signature).toBeUndefined();
  });

  it('rejects unauthorized publishers targeting reserved official namespaces with 403 and hint', async () => {
    const storage = createMemoryStorage();
    const { privateKey } = generateKeyPairSync('ed25519');
    const svc = makeService({
      storage,
      signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      officialPublisherNamespaces: ['ns-official'],
    });

    const attempts: Array<{ handle: string; name: string; identity: string }> = [
      { handle: 'kb-labs', name: 'spoofed', identity: '@attacker/spoofed' },
      { handle: 'attacker', name: '@kb-labs/spoofed', identity: '@attacker/spoofed' },
      { handle: 'attacker', name: 'spoofed', identity: '@kb-labs/spoofed' },
      { handle: 'attacker', name: 'spoofed', identity: 'KB-LABS/spoofed' },
    ];

    for (const attempt of attempts) {
      const error = await svc.publish(tarFor(makePkg({ name: attempt.name, identity: attempt.identity })), makePkg({ name: attempt.name, identity: attempt.identity }),
        attempt.handle,
        'ns-attacker',
      ).catch(err => err);
      expect(error).toMatchObject({
        code: 'OFFICIAL_NAMESPACE_FORBIDDEN',
        statusCode: 403,
      });
      expect(typeof error.hint).toBe('string');
      expect(error.hint.trim().length).toBeGreaterThan(0);
    }

    expect(await storage.list('marketplace-registry/')).toEqual([]);

    // Custom officialNamespaces configuration is enforced as well.
    const customSvc = makeService({
      officialNamespaces: ['@acme', 'acme'],
      officialPublisherNamespaces: ['ns-acme-ci'],
    });
    const customError = await customSvc.publish(tarFor(makePkg({ name: 'widget', identity: '@acme/widget' })), makePkg({ name: 'widget', identity: '@acme/widget' }),
      'outsider',
      'ns-outsider',
    ).catch(err => err);
    expect(customError).toMatchObject({ code: 'OFFICIAL_NAMESPACE_FORBIDDEN', statusCode: 403 });
    expect(customError.hint).toBeTruthy();
  });

  it('rejects duplicate immutable (identity, version) without mutating stored bytes', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const svc = makeService({
      signingPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      officialPublisherNamespaces: ['ns-official'],
    });
    const original = tarFor(makePkg({ name: '@kb-labs/immutable', identity: '@kb-labs/immutable', version: '1.0.0' }), 'orig-official');
    await svc.publish(
      original,
      makePkg({ name: '@kb-labs/immutable', identity: '@kb-labs/immutable', version: '1.0.0' }),
      'kb-labs',
      'ns-official',
    );
    const err = await svc.publish(
      tarFor(makePkg({ name: '@kb-labs/immutable', identity: '@kb-labs/immutable', version: '1.0.0' }), 'mutated-official'),
      makePkg({ name: '@kb-labs/immutable', identity: '@kb-labs/immutable', version: '1.0.0' }),
      'kb-labs',
      'ns-official',
    ).catch(e => e);
    expect(err.code).toBe('VERSION_ALREADY_EXISTS');
    expect((await svc.getTarball('kb-labs', '@kb-labs/immutable', '1.0.0')).tarball).toEqual(original);
  });

  it('isolates canary and candidate publications from default stable resolution and catalog index', async () => {
    const svc = makeService();

    // Canary-only package is not exposed on default stable resolution or catalog.
    await svc.publish(
      tarFor({ ...makePkg({ name: 'beta-pkg', identity: '@acme/beta-pkg', version: '0.1.0-canary.1' }), channel: 'canary' }, 'canary-only'),
      { ...makePkg({ name: 'beta-pkg', identity: '@acme/beta-pkg', version: '0.1.0-canary.1' }), channel: 'canary' },
      'acme',
      'ns-acme',
    );
    await expect(svc.resolveIdentity('@acme/beta-pkg')).resolves.toEqual({ status: 'not-found-owned' });
    await expect(svc.resolveIdentity('@acme/beta-pkg', null, null, undefined, 'canary')).resolves.toMatchObject({
      status: 'found',
      package: { version: '0.1.0-canary.1' },
    });
    expect(await svc.listPublicPackages()).toEqual([]);

    // Package with stable 1.0.0 followed by canary 1.1.0-canary.1 keeps default stable at 1.0.0.
    await svc.publish(
      tarFor({ ...makePkg({ name: 'app-pkg', identity: '@acme/app-pkg', version: '1.0.0', description: 'stable desc' }), channel: 'stable' }, 'stable-1'),
      { ...makePkg({ name: 'app-pkg', identity: '@acme/app-pkg', version: '1.0.0', description: 'stable desc' }), channel: 'stable' },
      'acme',
      'ns-acme',
    );
    await svc.publish(
      tarFor({ ...makePkg({ name: 'app-pkg', identity: '@acme/app-pkg', version: '1.1.0-canary.1', description: 'canary desc' }), channel: 'canary' }, 'canary-1'),
      { ...makePkg({ name: 'app-pkg', identity: '@acme/app-pkg', version: '1.1.0-canary.1', description: 'canary desc' }), channel: 'canary' },
      'acme',
      'ns-acme',
    );
    await svc.publish(
      tarFor({ ...makePkg({ name: 'app-pkg', identity: '@acme/app-pkg', version: '1.1.0', description: 'candidate desc' }), channel: 'candidate' }, 'candidate-1'),
      { ...makePkg({ name: 'app-pkg', identity: '@acme/app-pkg', version: '1.1.0', description: 'candidate desc' }), channel: 'candidate' },
      'acme',
      'ns-acme',
    );

    await expect(svc.resolveIdentity('@acme/app-pkg')).resolves.toMatchObject({
      status: 'found',
      package: { version: '1.0.0' },
    });
    await expect(svc.resolveIdentity('@acme/app-pkg', null, null, undefined, 'canary')).resolves.toMatchObject({
      status: 'found',
      package: { version: '1.1.0-canary.1' },
    });
    await expect(svc.resolveIdentity('@acme/app-pkg', null, null, undefined, 'candidate')).resolves.toMatchObject({
      status: 'found',
      package: { version: '1.1.0' },
    });
    await expect(svc.resolveIdentity('@acme/app-pkg', null, null, '1.1.0-canary.1')).resolves.toMatchObject({
      status: 'found',
      package: { version: '1.1.0-canary.1' },
    });

    const catalog = await svc.listPublicPackages();
    expect(catalog).toHaveLength(1);
    expect(catalog[0]).toMatchObject({ name: 'app-pkg', version: '1.0.0', description: 'stable desc' });
  });

  it('promotes channels cleanly with expectedRevision checks and blocks prerelease promotions to stable', async () => {
    const svc = makeService({ storage: new InMemoryStorage() });
    await svc.publish(
      tarFor({ ...makePkg({ name: 'promotable', identity: '@acme/promotable', version: '1.0.0' }), channel: 'stable' }, 'prom-s1'),
      { ...makePkg({ name: 'promotable', identity: '@acme/promotable', version: '1.0.0' }), channel: 'stable' },
      'acme',
      'ns-acme',
    );
    await svc.publish(
      tarFor({ ...makePkg({ name: 'promotable', identity: '@acme/promotable', version: '1.1.0-canary.1' }), channel: 'canary' }, 'prom-c1'),
      { ...makePkg({ name: 'promotable', identity: '@acme/promotable', version: '1.1.0-canary.1' }), channel: 'canary' },
      'acme',
      'ns-acme',
    );
    await svc.publish(
      tarFor({ ...makePkg({ name: 'promotable', identity: '@acme/promotable', version: '1.1.0' }), channel: 'candidate' }, 'prom-cand1'),
      { ...makePkg({ name: 'promotable', identity: '@acme/promotable', version: '1.1.0' }), channel: 'candidate' },
      'acme',
      'ns-acme',
    );

    // Prerelease cannot be promoted to stable.
    const preErr = await svc.promoteChannel('acme', 'promotable', 'stable', { version: '1.1.0-canary.1' }).catch(e => e);
    expect(preErr).toMatchObject({ code: 'INVALID_CHANNEL', statusCode: 422 });

    // Stale expectedRevision fails with 409 CHANNEL_REVISION_CONFLICT.
    const conflictErr = await svc.promoteChannel(
      'acme', 'promotable', 'stable', { version: '1.1.0', expectedRevision: 99 }, 'ns-acme',
    ).catch(e => e);
    expect(conflictErr).toMatchObject({ code: 'CHANNEL_REVISION_CONFLICT', statusCode: 409 });
    expect(conflictErr.hint).toBeTruthy();

    // Valid promotion updates stable pointer, revision, default resolution, and catalog.
    const promoted = await svc.promoteChannel(
      'acme', 'promotable', 'stable', { version: '1.1.0', expectedRevision: 1 }, 'ns-acme',
    );
    expect(promoted).toMatchObject({
      handle: 'acme',
      name: 'promotable',
      channel: 'stable',
      version: '1.1.0',
      previousVersion: '1.0.0',
      revision: 2,
    });
    expect(await svc.getChannel('acme', 'promotable', 'stable')).toMatchObject({
      channel: 'stable',
      version: '1.1.0',
      revision: 2,
      updatedBy: 'ns-acme',
    });
    await expect(svc.resolveIdentity('@acme/promotable')).resolves.toMatchObject({
      status: 'found',
      package: { version: '1.1.0' },
    });
    expect((await svc.listPublicPackages())[0]).toMatchObject({ name: 'promotable', version: '1.1.0' });

    // Rollback to previous non-prerelease version succeeds.
    const rolledBack = await svc.promoteChannel(
      'acme', 'promotable', 'stable', { version: '1.0.0', expectedRevision: 2 }, 'ns-acme',
    );
    expect(rolledBack).toMatchObject({ version: '1.0.0', previousVersion: '1.1.0', revision: 3 });
    await expect(svc.resolveIdentity('@acme/promotable')).resolves.toMatchObject({
      status: 'found',
      package: { version: '1.0.0' },
    });
  });
});
