import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { create as createTarball } from 'tar';
import { RegistryPackageSource } from './registry-source.js';
import { writeCachedArtifact } from './artifact-cache.js';

async function makePackageArchive(content: string): Promise<{ root: string; archive: Buffer }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-rehydrate-fixture-'));
  const packageDir = path.join(root, 'package');
  await fs.mkdir(packageDir);
  await fs.writeFile(path.join(packageDir, 'index.js'), content);
  const archivePath = path.join(root, 'package.tgz');
  await createTarball({ gzip: true, cwd: root, file: archivePath }, ['package']);
  return { root, archive: await fs.readFile(archivePath) };
}

describe('RegistryPackageSource', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('preserves the registry entity kind when resolving a package', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      status: 'found',
      package: { id: '@kb-labs/test', packageName: '@kb-labs/test', version: '1.0.0', integrity: 'sha512-fixture', primaryKind: 'plugin', signatureSubject: 'author/test', signature: { algorithm: 'ed25519', value: 'AQ==', signer: 'test', signedAt: '2026-01-01T00:00:00Z', verifiedChecks: ['integrity'] }, downloadUrl: 'https://registry.test/test.tgz' },
    }), { status: 200 })));

    const resolved = await new RegistryPackageSource({ registryUrl: 'https://registry.test', signingPublicKey: 'test-key' })
      .resolveIdentity('@kb-labs/test');

    expect(resolved).toMatchObject({ status: 'found', package: { id: '@kb-labs/test', version: '1.0.0', primaryKind: 'plugin' } });
  });

  it('verifies exact Registry archive SHA and integrity pins without installing files', async () => {
    const tarball = Buffer.from('registry adapter archive');
    const sha256 = createHash('sha256').update(tarball).digest('hex');
    const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
    const fetchMock = vi.fn(async () => new Response(tarball, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const source = new RegistryPackageSource({ registryUrl: 'https://user:token@registry.test/path/?token=hidden#fragment', signingPublicKey: 'key' });
    const pkg = {
      id: '@vendor/adapter', version: '1.0.0', integrity, primaryKind: 'adapter' as const,
      source: 'marketplace' as const, downloadUrl: 'https://registry.test/path/archive.tgz',
    };

    expect(source.sourceUrl).toBe('https://registry.test/path');
    await expect(source.verifyArtifact(pkg, sha256)).resolves.toBeUndefined();
    await expect(source.verifyArtifact(pkg, 'f'.repeat(64))).rejects.toMatchObject({
      code: 'INTEGRITY_MISMATCH',
      hint: expect.stringMatching(/\S/),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rehydrates a legacy cache hit digest only from archive bytes matching Registry integrity', async () => {
    const fixture = await makePackageArchive('export const answer = 42;\n');
    try {
      const sha256 = createHash('sha256').update(fixture.archive).digest('hex');
      const integrity = `sha512-${createHash('sha512').update(fixture.archive).digest('base64')}`;
      vi.stubGlobal('fetch', vi.fn(async () => new Response(fixture.archive, { status: 200 })));
      const source = new RegistryPackageSource({ registryUrl: 'https://registry.test', signingPublicKey: 'key', artifactCacheRoot: fixture.root });
      const pkg = { id: '@vendor/plugin', version: '1.0.0', integrity, primaryKind: 'plugin' as const,
        source: 'marketplace' as const, downloadUrl: 'https://registry.test/plugin.tgz' };
      const installedRoot = path.join(fixture.root, 'installed');
      await fs.mkdir(installedRoot);
      await fs.writeFile(path.join(installedRoot, 'index.js'), 'export const answer = 42;\n');

      await expect(source.rehydrateArtifactSha256(pkg, installedRoot)).resolves.toBe(sha256);
      await expect(source.verifyArtifact(pkg, sha256, { offline: true })).resolves.toBeUndefined();
      const sharedSource = source.withShareToken('share-fixture');
      await expect(sharedSource.verifyArtifact(pkg, sha256, { offline: true })).resolves.toBeUndefined();
    } finally { await fs.rm(fixture.root, { recursive: true, force: true }); }
  });

  it('verifies an offline preserved Registry archive from cache without a download URL', async () => {
    const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-registry-archive-cache-'));
    try {
      const tarball = Buffer.from('cached signed Registry adapter archive');
      const sha256 = createHash('sha256').update(tarball).digest('hex');
      const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      await writeCachedArtifact(cacheRoot, sha256, tarball);
      const source = new RegistryPackageSource({ registryUrl: 'https://registry.test', signingPublicKey: 'key', artifactCacheRoot: cacheRoot });
      await expect(source.verifyArtifact({
        id: '@vendor/adapter', version: '1.0.0', integrity, primaryKind: 'adapter', source: 'marketplace',
      }, sha256, { offline: true })).resolves.toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  // case: S-409.8
  it('resolves an explicit canary selector using the Registry channel', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ status: 'not-found-unowned' })));
    vi.stubGlobal('fetch', fetchMock);
    await new RegistryPackageSource({ registryUrl: 'https://registry.test', signingPublicKey: 'key' })
      .resolveIdentity('@kb-labs/agents@canary');
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.searchParams.get('identity')).toBe('@kb-labs/agents');
    expect(url.searchParams.get('channel')).toBe('canary');
    expect(url.searchParams.has('version')).toBe(false);
  });

  it('passes an exact requested version and preserves canonical Registry identity', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      status: 'found',
      package: {
        id: '@vendor/adapter-artifact', canonicalIdentity: '@kb-labs/adapters-cache',
        version: '1.2.0', integrity: 'sha256-fixture', primaryKind: 'adapter',
        signatureSubject: 'adapter-author/@vendor/adapter-artifact',
        downloadUrl: 'https://registry.test/test.tgz',
      },
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const source = new RegistryPackageSource({ registryUrl: 'https://registry.test/', signingPublicKey: 'test-key' });

    await expect(source.resolveIdentity('@kb-labs/adapters-cache@1.2.0')).resolves.toMatchObject({
      status: 'found', package: {
        id: '@vendor/adapter-artifact', canonicalIdentity: '@kb-labs/adapters-cache', version: '1.2.0',
        downloadUrl: 'https://registry.test/api/v1/packages/adapter-author/%40vendor%2Fadapter-artifact/1.2.0/tarball',
      },
    });
    expect(source.registrySourceUrl).toBe('https://registry.test');
    const requested = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(requested.pathname).toBe('/api/v1/resolve');
    expect(requested.searchParams.get('identity')).toBe('@kb-labs/adapters-cache');
    expect(requested.searchParams.get('version')).toBe('1.2.0');
  });

  it('provides share-token headers only for artifacts on its configured Registry origin', () => {
    const source = new RegistryPackageSource({ registryUrl: 'https://registry.test/api/v1/marketplace-registry', signingPublicKey: 'test-key' });
    const shareToken = `kbrt_${randomBytes(16).toString('hex')}`;
    const sharedSource = source.withShareToken(shareToken);

    expect(sharedSource.getArtifactRequestHeaders(
      'https://registry.test/api/v1/marketplace-registry/api/v1/packages/author/plugin/1.0.0/tarball',
    )).toEqual({ 'X-Share-Token': shareToken });
    expect(() => sharedSource.getArtifactRequestHeaders('https://attacker.test/plugin.tgz')).toThrow(
      'Registry tarball URL must use the configured source origin',
    );
  });

  // case: S-268.1
  it('resolves Registry path-reference tarball URLs before handing packages to the extension store', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      status: 'found',
      package: {
        id: '@kb-labs/commit', version: '2.120.2', integrity: 'sha512-fixture', primaryKind: 'plugin',
        downloadUrl: '/api/v1/marketplace-registry/api/v1/packages/journey/%40kb-labs%2Fcommit/2.120.2/tarball',
      },
    }), { status: 200 })));

    const resolved = await new RegistryPackageSource({
      registryUrl: 'http://127.0.0.1:4317/api/v1/marketplace-registry', signingPublicKey: 'test-key',
    }).resolveIdentity('@kb-labs/commit');

    expect(resolved).toMatchObject({
      status: 'found',
      package: {
        downloadUrl: 'http://127.0.0.1:4317/api/v1/marketplace-registry/api/v1/packages/journey/%40kb-labs%2Fcommit/2.120.2/tarball',
      },
    });
  });

  it('rejects a cross-origin Registry tarball URL during resolution', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      status: 'found',
      package: {
        id: '@kb-labs/commit', version: '2.120.2', integrity: 'sha512-fixture', primaryKind: 'plugin',
        downloadUrl: 'https://attacker.test/commit.tgz',
      },
    }), { status: 200 })));

    await expect(new RegistryPackageSource({
      registryUrl: 'https://registry.test/api/v1/marketplace-registry', signingPublicKey: 'test-key',
    }).resolveIdentity('@kb-labs/commit')).rejects.toMatchObject({
      code: 'RESOLUTION_FAILED',
      message: 'Registry tarball URL must use the configured source origin',
    });
  });

  // case: S-268.21
  it('sends an explicit Marketplace version pin to Registry resolution', async () => {
    let requestedUrl = '';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify({
        status: 'found', package: { id: '@kb-labs/test', version: '1.0.0', integrity: 'sha256-fixture', primaryKind: 'plugin' },
      }), { status: 200 });
    }));

    await new RegistryPackageSource({ registryUrl: 'https://registry.test', signingPublicKey: 'test-key' })
      .resolveIdentity('@kb-labs/test@1.0.0');

    expect(requestedUrl).toBe('https://registry.test/api/v1/resolve?identity=%40kb-labs%2Ftest&version=1.0.0');
  });

  it('forwards the requested or configured release channel during Registry resolution', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({
        status: 'found', package: { id: '@kb-labs/test', version: '1.0.0-canary.1', integrity: 'sha256-fixture', primaryKind: 'plugin' },
      }), { status: 200 });
    }));

    const source = new RegistryPackageSource({
      registryUrl: 'https://registry.test',
      signingPublicKey: 'test-key',
      channel: 'candidate',
    });
    await source.resolveIdentity('@kb-labs/test');
    await source.resolveIdentity('@kb-labs/test', { channel: 'canary' });

    expect(requestedUrls).toEqual([
      'https://registry.test/api/v1/resolve?identity=%40kb-labs%2Ftest&channel=candidate',
      'https://registry.test/api/v1/resolve?identity=%40kb-labs%2Ftest&channel=canary',
    ]);
  });

  it('classifies Registry authentication and transport failures without returning not-found', async () => {
    const source = new RegistryPackageSource({ registryUrl: 'https://registry.test', signingPublicKey: 'test-key' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })));
    await expect(source.resolveIdentity('@kb-labs/private'))
      .rejects.toMatchObject({ code: 'AUTH_FAILED' });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    await expect(source.resolveIdentity('@kb-labs/private'))
      .rejects.toMatchObject({ code: 'TRANSPORT_FAILED' });

    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network unavailable'); }));
    await expect(source.resolveIdentity('@kb-labs/private'))
      .rejects.toMatchObject({ code: 'TRANSPORT_FAILED' });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: 'Forbidden', code: 'VERSION_YANKED', message: 'Version 1.0.0 has been yanked' }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    )));
    await expect(source.resolveIdentity('@alice/demo@1.0.0'))
      .rejects.toMatchObject({ code: 'VERSION_YANKED' });
  });

  // case: S-268.1
  it('refuses redirects without forwarding Registry credentials', async () => {
    const request = vi.fn(async (_input: string | URL | Request, init?: RequestInit) =>
      new Response('', { status: 302, headers: { Location: 'https://attacker.test/collect' } }));
    vi.stubGlobal('fetch', request);
    const source = new RegistryPackageSource({
      registryUrl: 'https://registry.test', signingPublicKey: 'test-key', shareToken: 'share-sentinel',
    });

    await expect(source.resolveIdentity('@kb-labs/private')).rejects.toMatchObject({
      code: 'TRANSPORT_FAILED', message: 'Registry redirects are not followed for authenticated requests',
    });
    expect(request).toHaveBeenCalledTimes(1);
    const firstRequest = request.mock.calls[0];
    expect(firstRequest).toBeDefined();
    if (!firstRequest) {
      throw new Error('Expected authenticated registry request to be captured');
    }
    expect(firstRequest[1]).toMatchObject({
      redirect: 'manual', headers: { 'X-Share-Token': 'share-sentinel' },
    });
    expect(JSON.stringify(request.mock.calls)).not.toContain('attacker.test');
  });

  it('checks tarball integrity before extracting any package bytes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-registry-verification-'));
    const bytes = Buffer.from('tampered archive');
    const expectedIntegrity = `sha256-${createHash('sha256').update('sealed archive').digest('base64')}`;
    const packageRoot = path.join(root, 'node_modules', 'author', 'plugin');
    const source = new RegistryPackageSource({ registryUrl: 'https://registry.test', signingPublicKey: 'configured-public-key' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(bytes, { status: 200 })));

    try {
      await expect(source.install({
        id: 'author/plugin', version: '1.0.0', integrity: expectedIntegrity, source: 'marketplace',
        primaryKind: 'plugin', downloadUrl: 'https://registry.test/plugin.tgz',
      }, root)).rejects.toMatchObject({ name: 'RegistryPackageError', code: 'INTEGRITY_MISMATCH' });
      await expect(fs.access(packageRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-268.1
  it('resolves Registry path references against its source and rejects cross-origin absolute URLs', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-registry-gateway-tarball-'));
    let requestedUrl = '';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return new Response('tampered bytes', { status: 200 });
    }));
    const source = new RegistryPackageSource({
      registryUrl: 'http://127.0.0.1:4317/api/v1/marketplace-registry',
      signingPublicKey: 'test-key',
    });

    try {
      await expect(source.install({
        id: 'author/plugin', version: '1.0.0', integrity: 'sha256-not-the-tarball', source: 'marketplace',
        primaryKind: 'plugin', downloadUrl: '/api/v1/marketplace-registry/api/v1/packages/author/plugin/1.0.0/tarball',
      }, root)).rejects.toMatchObject({ code: 'INTEGRITY_MISMATCH' });
      expect(requestedUrl).toBe(
        'http://127.0.0.1:4317/api/v1/marketplace-registry/api/v1/packages/author/plugin/1.0.0/tarball',
      );

      await expect(source.install({
        id: 'author/plugin', version: '1.0.0', integrity: 'sha256-not-the-tarball', source: 'marketplace',
        primaryKind: 'plugin', downloadUrl: 'http://marketplace-tamper:8081/api/v1/packages/author/plugin/1.0.0/tarball',
      }, root)).rejects.toMatchObject({ code: 'RESOLUTION_FAILED' });
      expect(requestedUrl).toBe(
        'http://127.0.0.1:4317/api/v1/marketplace-registry/api/v1/packages/author/plugin/1.0.0/tarball',
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-220.11
  it('restores an existing package when registry archive extraction fails', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-registry-rollback-'));
    const packageRoot = path.join(root, 'node_modules', 'author', 'broken-adapter');
    const originalManifest = JSON.stringify({ name: 'author/broken-adapter', version: '0.9.0' });
    try {
      await fs.mkdir(packageRoot, { recursive: true });
      await fs.writeFile(path.join(packageRoot, 'package.json'), originalManifest);
      vi.stubGlobal('fetch', vi.fn(async () => new Response('not a tar archive', { status: 200 })));

      const source = new RegistryPackageSource({ registryUrl: 'https://registry.test', signingPublicKey: 'test-key' });
      await expect(source.install({
        id: 'author/broken-adapter',
        version: '1.0.0',
        integrity: '',
        source: 'marketplace',
        primaryKind: 'adapter',
        downloadUrl: 'https://registry.test/broken-adapter.tgz',
      }, root)).rejects.toThrow();

      expect(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8')).toBe(originalManifest);
      expect(await fs.readdir(packageRoot)).toEqual(['package.json']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('restores an existing package when verified-root registration fails after extraction', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-registry-anchor-rollback-'));
    const packageRoot = path.join(root, 'node_modules', 'author', 'adapter');
    const originalManifest = JSON.stringify({ name: 'author/adapter', version: '0.9.0' });
    const archiveRoot = path.join(root, 'archive');
    const archivePath = path.join(root, 'adapter.tgz');
    let rootResolutionSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await fs.mkdir(packageRoot, { recursive: true });
      await fs.writeFile(path.join(packageRoot, 'package.json'), originalManifest);
      await fs.mkdir(path.join(archiveRoot, 'package'), { recursive: true });
      await fs.writeFile(path.join(archiveRoot, 'package', 'package.json'), JSON.stringify({ name: 'author/adapter', version: '1.0.0' }));
      await createTarball({ cwd: archiveRoot, gzip: true, file: archivePath }, ['package']);
      const archive = await fs.readFile(archivePath);
      const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
      vi.stubGlobal('fetch', vi.fn(async () => new Response(archive, { status: 200 })));
      const source = new RegistryPackageSource({ registryUrl: 'https://registry.test', signingPublicKey: 'test-key' });
      rootResolutionSpy = vi.spyOn(source as unknown as { resolveVerifiedPackageRoot: (root: string, packageRoot: string) => Promise<string> },
        'resolveVerifiedPackageRoot').mockRejectedValueOnce(new Error('forced realpath failure'));

      await expect(source.install({
        id: 'author/adapter', version: '1.0.0', integrity, source: 'marketplace', primaryKind: 'adapter',
        downloadUrl: 'https://registry.test/adapter.tgz',
      }, root)).rejects.toThrow('forced realpath failure');

      expect(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8')).toBe(originalManifest);
      expect(await fs.readdir(packageRoot)).toEqual(['package.json']);
    } finally {
      rootResolutionSpy?.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
