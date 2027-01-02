import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { create as createTarball } from 'tar';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer as createHttpServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMap, isScalar, parseDocument } from 'yaml';
import { depPathToFilename } from '@pnpm/deps.path';
import { assertSealedPlatformOverrides, mergeMinimumReleaseAgeExclude, NpmPackageSource, resolveFallbackPnpmCandidates, verifyInstalledRuntimeDependencyEdges } from './npm-source.js';
import { RegistryPackageSource } from './registry-source.js';
import type { PackageMetadataError, PlatformArtifactPinsError } from './npm-source.js';

// case: S-409.8
it('resolves canary from the npm dist tag instead of latest', async () => {
  const metadata = { 'dist-tags': { latest: '1.0.0', canary: '2.0.0-canary.1' }, versions: {
    '1.0.0': { kb: { manifest: './dist/manifest.js' }, dist: { integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}`, tarball: 'https://npm.test/old.tgz' } },
    '2.0.0-canary.1': { kb: { manifest: './dist/manifest.js' }, dist: { integrity: `sha512-${Buffer.alloc(64, 2).toString('base64')}`, tarball: 'https://npm.test/new.tgz' } },
  } };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(metadata))));
  try {
    const result = await new NpmPackageSource({ registryUrl: 'https://npm.test' }).resolve('@kb-labs/agents@canary');
    expect(result.version).toBe('2.0.0-canary.1');
  } finally { vi.unstubAllGlobals(); }
});

async function makePackageArchive(content: string): Promise<{ root: string; archive: Buffer }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-rehydrate-fixture-'));
  const packageDir = path.join(root, 'package');
  await fs.mkdir(packageDir);
  await fs.writeFile(path.join(packageDir, 'index.js'), content);
  const archivePath = path.join(root, 'package.tgz');
  await createTarball({ gzip: true, cwd: root, file: archivePath }, ['package']);
  return { root, archive: await fs.readFile(archivePath) };
}

interface RegistryPackage {
  version: string;
  tarball: Buffer;
  integrity: string;
  dependencies: Record<string, string>;
  peerDependencies?: Record<string, string>;
  includeIntegrity: boolean;
}

function getCorepackHome(): string {
  if (process.env.COREPACK_HOME) {
    return process.env.COREPACK_HOME;
  }
  const cacheRoot = process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache');
  return path.join(cacheRoot, 'node', 'corepack');
}
const hostCorepackHome = getCorepackHome();

async function createLocalRegistry(root: string): Promise<{
  url: string;
  publish: (name: string, options?: { dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; includeIntegrity?: boolean; integrity?: string; version?: string; exports?: Record<string, unknown>; esmOnly?: boolean }) => Promise<void>;
  close: () => Promise<void>;
}> {
  const packages = new Map<string, Map<string, RegistryPackage>>();
  const server = createHttpServer((request, response) => {
    const requestPath = decodeURIComponent(new URL(request.url ?? '/', `http://${request.headers.host}`).pathname.slice(1));
    const tarballRequest = /^(.*)\/-\/[^/]+$/.exec(requestPath);
    const packageName = tarballRequest?.[1] ?? requestPath;
    const fixtures = packages.get(packageName);
    if (!fixtures || fixtures.size === 0) {
      response.writeHead(404).end('not found');
      return;
    }
    if (tarballRequest) {
      const version = /-(\d+\.\d+\.\d+)\.tgz$/.exec(requestPath)?.[1];
      const fixture = version ? fixtures.get(version) : undefined;
      if (!fixture) { response.writeHead(404).end('not found'); return; }
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(fixture.tarball);
      return;
    }
    const versions: Record<string, unknown> = {};
    const time: Record<string, string> = {};
    for (const fixture of fixtures.values()) {
      versions[fixture.version] = {
        name: packageName, version: fixture.version, kb: { adapter: {} }, dependencies: fixture.dependencies, ...(fixture.peerDependencies ? { peerDependencies: fixture.peerDependencies } : {}),
        dist: {
          tarball: `${registryUrl}/${encodeURIComponent(packageName)}/-/${packageName.split('/').at(-1)}-${fixture.version}.tgz`,
          ...(fixture.includeIntegrity ? { integrity: fixture.integrity } : {}),
        },
      };
      time[fixture.version] = new Date().toISOString();
    }
    const latest = [...fixtures.keys()].at(-1)!;
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      name: packageName,
      'dist-tags': { latest }, time, versions,
    }));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') { throw new Error('local npm registry did not bind'); }
  const registryUrl = `http://127.0.0.1:${address.port}`;

  return {
    url: registryUrl,
    async publish(name, options = {}) {
      const version = options.version ?? '1.0.0';
      const packageRoot = path.join(root, 'publish', `${name.replaceAll('/', '__')}-${version}`, 'package');
      await fs.mkdir(packageRoot, { recursive: true });
      await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
        name,
        version,
        type: 'module',
        dependencies: options.dependencies ?? {},
        peerDependencies: options.peerDependencies ?? {},
        ...(options.exports ? { exports: options.exports } : {}),
        kb: { adapter: { manifest: './manifest.mjs' } },
      }));
      if (options.esmOnly) {
        await fs.writeFile(path.join(packageRoot, 'index.mjs'), 'export const fixture = true;');
      } else {
        await fs.writeFile(path.join(packageRoot, 'index.js'), 'module.exports = {};');
      }
      await fs.writeFile(path.join(packageRoot, 'manifest.mjs'), `export const manifest = ${JSON.stringify({
        schema: 'kb.adapter/1', manifestVersion: version, id: name, name, version,
        type: 'extension', implements: 'IAdapterFixture', networkRequired: false,
      })};`);
      const archivePath = path.join(root, 'publish', `${name.replaceAll('/', '__')}-${version}.tgz`);
      execFileSync('tar', ['-czf', archivePath, '-C', path.dirname(packageRoot), 'package']);
      const tarball = await fs.readFile(archivePath);
      const integrity = `sha512-${crypto.createHash('sha512').update(tarball).digest('base64')}`;
      const fixture: RegistryPackage = {
        version,
        tarball,
        integrity: options.integrity ?? integrity,
        dependencies: options.dependencies ?? {},
        peerDependencies: options.peerDependencies ?? {},
        includeIntegrity: options.includeIntegrity ?? true,
      };
      const packageVersions = packages.get(name) ?? new Map<string, RegistryPackage>();
      packageVersions.set(version, fixture);
      packages.set(name, packageVersions);
    },
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) { reject(error); }
        else { resolve(); }
      });
    }),
  };
}

describe('NpmPackageSource', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('exposes the configured registry for extension-store dependencies', () => {
    const source = new NpmPackageSource({ registryUrl: 'https://user:token@npm.fixture.example/path/?token=secret#fragment' });

    expect(source.dependencyRegistryUrl).toBe('https://npm.fixture.example/path');
    expect(source.sourceUrl).toBe('https://npm.fixture.example/path');
  });

  it('verifies the exact npm tarball digest before package-manager mutation', async () => {
    const tarball = Buffer.from('npm adapter archive');
    const digest = crypto.createHash('sha256').update(tarball).digest('hex');
    const integrity = `sha256-${crypto.createHash('sha256').update(tarball).digest('base64')}`;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(tarball, { status: 200 })));
    const source = new NpmPackageSource({ registryUrl: 'https://registry.test/' });
    const pkg = {
      id: '@kb-labs/adapters-fs', version: '2.120.1', integrity, primaryKind: 'adapter' as const,
      source: 'marketplace' as const, downloadUrl: 'https://registry.test/adapters-fs.tgz',
    };

    await expect(source.verifyArtifact(pkg, digest)).resolves.toBeUndefined();
    await expect(source.verifyArtifact(pkg, 'f'.repeat(64))).rejects.toMatchObject({ code: 'INTEGRITY_MISMATCH' });
  });

  it('rehydrates a legacy cache hit digest only from archive bytes matching source integrity', async () => {
    const fixture = await makePackageArchive('export const answer = 42;\n');
    try {
      const digest = crypto.createHash('sha256').update(fixture.archive).digest('hex');
      const integrity = `sha512-${crypto.createHash('sha512').update(fixture.archive).digest('base64')}`;
      vi.stubGlobal('fetch', vi.fn(async () => new Response(fixture.archive, { status: 200 })));
      const source = new NpmPackageSource({ registryUrl: 'https://registry.test/', artifactCacheRoot: fixture.root });
      const pkg = { id: '@kb-labs/plugin', version: '1.0.0', integrity, primaryKind: 'plugin' as const,
        source: 'marketplace' as const, downloadUrl: 'https://registry.test/plugin.tgz' };
      const installedRoot = path.join(fixture.root, 'installed');
      await fs.mkdir(installedRoot);
      await fs.writeFile(path.join(installedRoot, 'index.js'), 'export const answer = 42;\n');

      await expect(source.rehydrateArtifactSha256(pkg, installedRoot)).resolves.toBe(digest);
      await expect(source.verifyArtifact(pkg, digest, { offline: true })).resolves.toBeUndefined();
      const mismatchedRoot = path.join(fixture.root, 'mismatched');
      await fs.mkdir(mismatchedRoot);
      await fs.writeFile(path.join(mismatchedRoot, 'index.js'), 'export const answer = 7;\n');
      await expect(source.rehydrateArtifactSha256(pkg, mismatchedRoot)).rejects.toThrow('could not be compared');
    } finally { await fs.rm(fixture.root, { recursive: true, force: true }); }
  });

  it('verifies an offline preserved pin from the exact archive cache without a registry URL', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-offline-artifact-'));
    try {
      const archive = Buffer.from('cached Marketplace archive bytes');
      const sha256 = crypto.createHash('sha256').update(archive).digest('hex');
      const integrity = `sha512-${crypto.createHash('sha512').update(archive).digest('base64')}`;
      await fs.mkdir(path.join(root, 'sha256'), { recursive: true });
      await fs.writeFile(path.join(root, 'sha256', `${sha256}.tgz`), archive);
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const source = new NpmPackageSource({ registryUrl: 'https://registry.test/', artifactCacheRoot: root });
      const pkg = { id: '@kb-labs/adapters-fs', version: '2.120.1', integrity, source: 'marketplace' as const };

      await expect(source.verifyArtifact(pkg, sha256, { offline: true })).resolves.toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-375.7
  it('rejects a runtime pin from a different platform generation before staging', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-foreign-runtime-generation-'));
    try {
      const source = new NpmPackageSource({ registryUrl: 'https://registry.test' });
      const platformPackage = '@kb-labs/platform-core';
      const helperPackage = '@kb-labs/platform-helper';
      const foreignGenerationEdge = {
        from: platformPackage, package: helperPackage, range: '^2.0.0', version: '2.0.0',
        sha256: 'a'.repeat(64), integrity: 'sha512-foreign-generation',
        dependencyType: 'dependency' as const, owner: 'platform' as const,
      };

      await expect(source.verifyBootstrapStage(
        root,
        [{ package: platformPackage, version: '2.120.1', sha256: 'b'.repeat(64) }],
        [foreignGenerationEdge],
        [{ package: helperPackage, version: '2.0.1', sha256: 'c'.repeat(64), integrity: 'sha512-selected-generation' }],
        path.join(root, '.kb', 'v2', 'cache'),
      )).rejects.toThrow(`Conflicting sealed identity for ${helperPackage}`);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-375.7
  it('materializes a verified runtime closure archive in the Marketplace-owned override namespace', async () => {
    const { root, home } = await createInstallRoot();
    const registry = await createLocalRegistry(root);
    try {
      const packageId = '@kb-labs/shared-contracts';
      const adapterId = '@kb-labs/adapters-fs';
      const platformPackage = '@kb-labs/platform-core';
      const platformRuntimePackage = '@kb-labs/platform-helper';
      const platformRuntimeCacheRoot = path.join(root, 'state', 'cache');
      await registry.publish(packageId);
      await registry.publish(packageId, { version: '1.1.0' });
      await registry.publish(platformRuntimePackage, { version: '2.0.1' });
      await registry.publish(platformPackage, {
        version: '2.120.1', dependencies: { [packageId]: '^1.0.0', [platformRuntimePackage]: '2.0.1' },
        exports: { '.': { import: './index.mjs' } }, esmOnly: true,
      });
      await registry.publish(adapterId, {
        dependencies: { [platformPackage]: '2.120.1' }, peerDependencies: { [packageId]: '^1.0.0' },
      });
      const userPackage = '@kb-labs/user-addon';
      const localUserPackage = path.join(root, 'plugins', 'user-addon');
      await fs.mkdir(localUserPackage, { recursive: true });
      await fs.writeFile(path.join(localUserPackage, 'package.json'), JSON.stringify({ name: userPackage, version: '1.0.0' }));
      const packageJsonPath = path.join(root, 'package.json');
      const initialPackageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as Record<string, unknown>;
      initialPackageJson.dependencies = { [userPackage]: 'file:plugins/user-addon' };
      await fs.writeFile(packageJsonPath, `${JSON.stringify(initialPackageJson, null, 2)}\n`);
      const source = new NpmPackageSource({ registryUrl: registry.url, artifactCacheRoot: path.join(home, 'artifact-cache') });
      const pin = await (async () => {
        const response = await fetch(`${registry.url}/${encodeURIComponent(packageId)}`);
        const metadata = await response.json() as { versions: Record<string, { dist: { integrity: string } }> };
        const integrityPin = metadata.versions['1.0.0']!.dist.integrity;
        const tarballPath = path.join(root, 'publish', `${packageId.replaceAll('/', '__')}-1.0.0.tgz`);
        const tarball = await fs.readFile(tarballPath);
        return { sha256: crypto.createHash('sha256').update(tarball).digest('hex'), integrity: integrityPin };
      })();
      const marketplacePeer = {
        from: '@kb-labs/adapters-fs', package: packageId, range: '^1.0.0', version: '1.0.0',
        sha256: pin.sha256, integrity: pin.integrity, dependencyType: 'peer' as const,
        owner: 'marketplace' as const, source: { kind: 'npm' as const, url: registry.url },
      };
      const platformTarball = path.join(root, 'publish', `${platformPackage.replaceAll('/', '__')}-2.120.1.tgz`);
      const platformBytes = await fs.readFile(platformTarball);
      const platformSHA = crypto.createHash('sha256').update(platformBytes).digest('hex');
      const platformArchiveDir = path.join(platformRuntimeCacheRoot, 'packages');
      await fs.mkdir(platformArchiveDir, { recursive: true });
      const platformArchive = path.join(platformArchiveDir, `${platformSHA}.tgz`);
      await fs.writeFile(platformArchive, platformBytes);
      const platformRuntimeTarball = path.join(root, 'publish', `${platformRuntimePackage.replaceAll('/', '__')}-2.0.1.tgz`);
      const platformRuntimeBytes = await fs.readFile(platformRuntimeTarball);
      const platformRuntimeSHA = crypto.createHash('sha256').update(platformRuntimeBytes).digest('hex');
      const platformRuntimeIntegrity = `sha512-${crypto.createHash('sha512').update(platformRuntimeBytes).digest('base64')}`;
      await fs.writeFile(path.join(platformArchiveDir, `${platformRuntimeSHA}.tgz`), platformRuntimeBytes);
      (initialPackageJson.dependencies as Record<string, string>)[platformPackage] = `file:${platformArchive}`;
      await fs.writeFile(packageJsonPath, `${JSON.stringify(initialPackageJson, null, 2)}\n`);
      const runtimeDependencies = [
        marketplacePeer,
        {
          from: adapterId, package: platformPackage, range: '2.120.1', version: '2.120.1',
          sha256: platformSHA, integrity: `sha512-${crypto.createHash('sha512').update(platformBytes).digest('base64')}`,
          dependencyType: 'dependency' as const, owner: 'platform' as const,
        },
        {
          from: platformPackage, package: platformRuntimePackage, range: '2.0.1', version: '2.0.1',
          sha256: platformRuntimeSHA, integrity: platformRuntimeIntegrity,
          dependencyType: 'dependency' as const, owner: 'platform' as const,
        },
        {
          from: platformPackage, package: packageId, range: '^1.0.0', version: '1.0.0',
          sha256: pin.sha256, integrity: pin.integrity, dependencyType: 'dependency' as const,
          owner: 'marketplace' as const, source: { kind: 'npm' as const, url: registry.url },
        },
      ];
      const cacheDir = path.join(root, 'runtime-cache');
      await source.prepareRuntimeDependency(marketplacePeer, root, {
        offline: false,
        pnpm: { node: process.execPath, script: path.join(root, 'pnpm.cjs'), corepackHome: path.join(root, 'corepack'), offline: false, cacheDir, storeDir: path.join(root, 'store') },
        platformRuntimeCacheRoot,
      });
      const archive = path.join(platformRuntimeCacheRoot, 'marketplace', 'packages', `${pin.sha256}.tgz`);
      expect(crypto.createHash('sha256').update(await fs.readFile(archive)).digest('hex')).toBe(pin.sha256);
      const workspace = await fs.readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8');
      expect(workspace).toContain(`file:${await fs.realpath(platformRuntimeCacheRoot)}/marketplace/packages/${pin.sha256}.tgz`);
      expect(workspace).toContain(`${packageId}@1.0.0`);
      const preparedPackageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as Record<string, unknown>;
      expect(preparedPackageJson.kbCreateMarketplaceRuntimeProviders).toEqual({
        [packageId]: `file:${await fs.realpath(platformRuntimeCacheRoot)}/marketplace/packages/${pin.sha256}.tgz`,
      });
      expect(preparedPackageJson.kbCreateMarketplaceRuntimeOverrides).toEqual({
        [packageId]: `file:${await fs.realpath(platformRuntimeCacheRoot)}/marketplace/packages/${pin.sha256}.tgz`,
      });
      const unownedExactPackageJson = JSON.parse(JSON.stringify(preparedPackageJson)) as Record<string, unknown>;
      delete unownedExactPackageJson.kbCreateMarketplaceRuntimeOverrides;
      await fs.writeFile(packageJsonPath, `${JSON.stringify(unownedExactPackageJson, null, 2)}\n`);
      const canonicalRuntimeCache = await fs.realpath(platformRuntimeCacheRoot);
      const absoluteAlias = `file:${canonicalRuntimeCache}/marketplace/packages/../packages/${pin.sha256}.tgz`;
      const aliasWorkspaceDocument = parseDocument(workspace);
      const aliasOverrides = aliasWorkspaceDocument.get('overrides', true);
      if (!isMap(aliasOverrides)) { throw new Error('test workspace overrides are malformed'); }
      aliasOverrides.set(packageId, absoluteAlias);
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), aliasWorkspaceDocument.toString());
      await source.prepareRuntimeDependency(marketplacePeer, root, {
        offline: false,
        pnpm: { node: process.execPath, script: path.join(root, 'pnpm.cjs'), corepackHome: path.join(root, 'corepack'), offline: false, cacheDir, storeDir: path.join(root, 'store') },
        platformRuntimeCacheRoot,
      });
      const unclaimedPackageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as Record<string, unknown>;
      expect(unclaimedPackageJson.kbCreateMarketplaceRuntimeOverrides).toBeUndefined();
      const preservedAliasDocument = parseDocument(await fs.readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8'));
      const preservedAliasOverrides = preservedAliasDocument.get('overrides', true);
      if (!isMap(preservedAliasOverrides)) { throw new Error('test workspace overrides are malformed'); }
      const preservedAlias = preservedAliasOverrides.get(packageId, true);
      expect(isScalar(preservedAlias) ? preservedAlias.value : preservedAlias).toBe(absoluteAlias);

      await fs.rm(path.join(root, '.kb', 'v2', 'cache'), { recursive: true, force: true });
      const unprojectedWorkspaceDocument = parseDocument(workspace);
      const unprojectedOverrides = unprojectedWorkspaceDocument.get('overrides', true);
      if (!isMap(unprojectedOverrides)) { throw new Error('test workspace overrides are malformed'); }
      unprojectedOverrides.set(packageId, `file:.kb/v2/cache/marketplace/packages/${pin.sha256}.tgz`);
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), unprojectedWorkspaceDocument.toString());
      await expect(source.prepareRuntimeDependency(marketplacePeer, root, {
        offline: false,
        pnpm: { node: process.execPath, script: path.join(root, 'pnpm.cjs'), corepackHome: path.join(root, 'corepack'), offline: false, cacheDir, storeDir: path.join(root, 'store') },
        platformRuntimeCacheRoot,
      })).rejects.toMatchObject({ name: 'PackageInstallError', code: 'INTEGRITY_MISMATCH' });
      await fs.writeFile(packageJsonPath, `${JSON.stringify(preparedPackageJson, null, 2)}\n`);
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), workspace);

      for (const section of ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies']) {
        const collisionPackageJson = JSON.parse(JSON.stringify(preparedPackageJson)) as Record<string, unknown>;
        const collisionSpec = section === 'dependencies' ? '^9.9.9' : `file:/tmp/user/.kb/v2/cache/marketplace/packages/${pin.sha256}.tgz`;
        const sectionEntries = section === 'dependencies' ? collisionPackageJson.dependencies : (collisionPackageJson[section] ?? {});
        (sectionEntries as Record<string, string>)[packageId] = collisionSpec;
        collisionPackageJson[section] = sectionEntries;
        await fs.writeFile(packageJsonPath, `${JSON.stringify(collisionPackageJson, null, 2)}\n`);
        await expect(source.prepareRuntimeDependency(marketplacePeer, root, {
          offline: false,
          pnpm: { node: process.execPath, script: path.join(root, 'pnpm.cjs'), corepackHome: path.join(root, 'corepack'), offline: false, cacheDir, storeDir: path.join(root, 'store') },
          platformRuntimeCacheRoot,
        })).rejects.toThrow(`conflicts with an existing package.json ${section} entry`);
        const afterConflict = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as Record<string, Record<string, string>>;
        const afterConflictSection = afterConflict[section];
        if (!afterConflictSection) { throw new Error(`expected package.json ${section} to remain present`); }
        expect(afterConflictSection[packageId]).toBe(collisionSpec);
        await fs.writeFile(packageJsonPath, `${JSON.stringify(preparedPackageJson, null, 2)}\n`);
      }
      const unsafeWorkspaceDocument = parseDocument(await fs.readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8'));
      const unsafeOverrides = unsafeWorkspaceDocument.get('overrides', true);
      if (!isMap(unsafeOverrides)) { throw new Error('test workspace overrides are malformed'); }
      unsafeOverrides.set(packageId, `file:/tmp/user/.kb/v2/cache/marketplace/packages/${pin.sha256}.tgz`);
      const unsafeWorkspace = unsafeWorkspaceDocument.toString();
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), unsafeWorkspace);
      await expect(source.prepareRuntimeDependency(marketplacePeer, root, {
        offline: false,
        pnpm: { node: process.execPath, script: path.join(root, 'pnpm.cjs'), corepackHome: path.join(root, 'corepack'), offline: false, cacheDir, storeDir: path.join(root, 'store') },
        platformRuntimeCacheRoot,
      })).rejects.toMatchObject({
        code: 'INTEGRITY_MISMATCH',
        message: `The existing pnpm override for ${packageId} is not the exact working Marketplace archive pin.`,
      });
      expect(await fs.readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8')).toBe(unsafeWorkspace);
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), workspace);
      for (const nonScalarOverride of [[], { nested: true }]) {
        const malformedWorkspaceDocument = parseDocument(await fs.readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8'));
        const malformedOverrides = malformedWorkspaceDocument.get('overrides', true);
        if (!isMap(malformedOverrides)) { throw new Error('test workspace overrides are malformed'); }
        malformedOverrides.set(packageId, nonScalarOverride);
        await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), malformedWorkspaceDocument.toString());
        await expect(source.prepareRuntimeDependency(marketplacePeer, root, {
          offline: false,
          pnpm: { node: process.execPath, script: path.join(root, 'pnpm.cjs'), corepackHome: path.join(root, 'corepack'), offline: false, cacheDir, storeDir: path.join(root, 'store') },
          platformRuntimeCacheRoot,
        })).rejects.toThrow('non-string existing pin');
        await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), workspace);
      }

      const noProviderPackageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as Record<string, unknown>;
      delete (noProviderPackageJson.dependencies as Record<string, unknown>)[packageId];
      delete noProviderPackageJson.kbCreateMarketplaceRuntimeProviders;
      await fs.writeFile(packageJsonPath, `${JSON.stringify(noProviderPackageJson, null, 2)}\n`);
      await source.prepareRuntimeDependency({ ...marketplacePeer, dependencyType: 'dependency' }, root, {
        offline: false,
        pnpm: { node: process.execPath, script: path.join(root, 'pnpm.cjs'), corepackHome: path.join(root, 'corepack'), offline: false, cacheDir, storeDir: path.join(root, 'store') },
        platformRuntimeCacheRoot,
        materializeProvider: false,
      });
      const dependencyOnlyPackageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as { dependencies: Record<string, string>; kbCreateMarketplaceRuntimeProviders?: Record<string, string> };
      expect(dependencyOnlyPackageJson.dependencies[packageId]).toBeUndefined();
      expect(dependencyOnlyPackageJson.kbCreateMarketplaceRuntimeProviders).toBeUndefined();
      await source.prepareRuntimeDependency(marketplacePeer, root, {
        offline: false,
        pnpm: { node: process.execPath, script: path.join(root, 'pnpm.cjs'), corepackHome: path.join(root, 'corepack'), offline: false, cacheDir, storeDir: path.join(root, 'store') },
        platformRuntimeCacheRoot,
      });

      const canonicalCache = await fs.realpath(platformRuntimeCacheRoot);
      const workspaceDocument = parseDocument(await fs.readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8'));
      const workspaceOverrides = workspaceDocument.get('overrides', true);
      if (!isMap(workspaceOverrides)) { throw new Error('test workspace overrides are malformed'); }
      workspaceOverrides.set(platformPackage, `file:${canonicalCache}/packages/${platformSHA}.tgz`);
      workspaceOverrides.set(platformRuntimePackage, `file:${canonicalCache}/packages/${platformRuntimeSHA}.tgz`);
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), workspaceDocument.toString());
      const corepackHome = hostCorepackHome;
      await isolatePnpmEnvironment(home, registry.url, path.join(home, 'pnpm-store'));
      const adapter = await source.resolve(`${adapterId}@1.0.0`);
      const adapterArchive = await fs.readFile(path.join(root, 'publish', `${adapterId.replaceAll('/', '__')}-1.0.0.tgz`));
      const adapterSHA = crypto.createHash('sha256').update(adapterArchive).digest('hex');
      await source.verifyArtifact(adapter, adapterSHA);
      const pnpmScript = path.join(corepackHome, 'v1', 'pnpm', '11.4.0', 'bin', 'pnpm.cjs');
      try { await source.install(adapter, root, { bootstrap: {
        sha256: adapterSHA,
        platformRuntimeCacheRoot,
        pnpm: { node: process.execPath, script: pnpmScript, corepackHome, offline: false, cacheDir: home, storeDir: path.join(home, 'pnpm-store') },
        sealedArtifacts: [{ package: platformPackage, version: '2.120.1', sha256: platformSHA }],
        platformRuntimeArtifacts: [{ package: platformRuntimePackage, version: '2.0.1', sha256: platformRuntimeSHA, integrity: platformRuntimeIntegrity }],
        runtimeDependencies,
      } }); } catch (error) {
        const diagnostics = (error as { packageManagerDiagnostics?: unknown }).packageManagerDiagnostics;
        throw new Error(`pnpm bootstrap fixture failed: ${JSON.stringify(diagnostics)}`);
      }
      const agePolicy = parseDocument(await fs.readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8'));
      expect(agePolicy.get('minimumReleaseAge', true)?.toString()).toBe('10080');
      const exactExclusions = (agePolicy.get('minimumReleaseAgeExclude', true) as { items?: Array<{ value?: unknown }> } | undefined)?.items
        ?.map(item => item.value).filter((value): value is string => typeof value === 'string') ?? [];
      expect(exactExclusions).toContain(`${adapterId}@1.0.0`);
      expect(exactExclusions).toContain(`${packageId}@1.0.0`);
      expect(exactExclusions).not.toContain(adapterId);
      expect(exactExclusions).not.toContain(packageId);
      const sealedArtifacts = [{ package: platformPackage, version: '2.120.1', sha256: platformSHA }];
      await source.verifyBootstrapStage(root, sealedArtifacts, runtimeDependencies, [{ package: platformRuntimePackage, version: '2.0.1', sha256: platformRuntimeSHA, integrity: platformRuntimeIntegrity }], platformRuntimeCacheRoot);
      // The core selects the first configured source as the stage verifier.
      // With Registry first and this exact pin resolved through npm fallback,
      // the shared verifier must accept the npm-materialized pnpm graph.
      await new RegistryPackageSource({ registryUrl: 'https://registry.test', signingPublicKey: 'fixture-key' })
        .verifyBootstrapStage(root, sealedArtifacts, runtimeDependencies,
          [{ package: platformRuntimePackage, version: '2.0.1', sha256: platformRuntimeSHA, integrity: platformRuntimeIntegrity }], platformRuntimeCacheRoot);

      const installedPackageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as { dependencies?: Record<string, string> };
      expect(installedPackageJson.dependencies?.[userPackage]).toBe('file:plugins/user-addon');
      expect(installedPackageJson.dependencies?.[packageId]).toBe(`file:${path.join(platformRuntimeCacheRoot, 'marketplace', 'packages', `${pin.sha256}.tgz`)}`);
      const virtualStore = path.join(root, 'node_modules', '.pnpm');
      const entries = await fs.readdir(virtualStore);
      const packageRoots = entries.filter(entry => entry.includes('shared-contracts'))
        .map(entry => path.join(virtualStore, entry, 'node_modules', ...packageId.split('/'), 'package.json'));
      const installedVersions = await Promise.all(packageRoots.map(async packagePath => {
        const installed = JSON.parse(await fs.readFile(packagePath, 'utf8')) as { name?: string; version?: string };
        return installed.name === packageId ? installed.version : undefined;
      }));
      expect(installedVersions, `pnpm virtual store entries: ${entries.join(', ')}`).toContain('1.0.0');
      const lock = await fs.readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8');
      expect(lock).toContain(packageId);
      expect(lock).toContain('file:');
      expect(lock).toContain(platformRuntimePackage);

      const foreignArchive = path.join(root, 'foreign-install', '.kb', 'v2', 'cache', 'marketplace', 'packages', `${pin.sha256}.tgz`);
      await fs.mkdir(path.dirname(foreignArchive), { recursive: true });
      await fs.copyFile(archive, foreignArchive);
      const foreignLock = parseDocument(lock);
      const foreignRecords = foreignLock.get('packages', true);
      if (!isMap(foreignRecords)) { throw new Error('test pnpm lock packages are malformed'); }
      foreignRecords.set(`${packageId}@1.0.0(foreign-cache-root)`, {
        version: '1.0.0', resolution: { tarball: `file:${foreignArchive}` },
      });
      await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), foreignLock.toString());
      await expect(source.verifyBootstrapStage(root, sealedArtifacts, runtimeDependencies,
        [{ package: platformRuntimePackage, version: '2.0.1', sha256: platformRuntimeSHA, integrity: platformRuntimeIntegrity }], platformRuntimeCacheRoot))
        .rejects.toThrow('missing or conflicting archive identity');
      await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), lock);

      // Reproduce the resulting pnpm graph shape: a real resolved parent edge
      // targets a second same-name/same-version instance, while the lock also
      // retains the expected sealed archive row. The verifier must reject the
      // conflicting lock identity rather than accept either row independently.
      const competingRoot = path.join(virtualStore, '@kb-labs+shared-contracts@1.0.0_scoped', 'node_modules', ...packageId.split('/'));
      await fs.mkdir(competingRoot, { recursive: true });
      await fs.writeFile(path.join(competingRoot, 'package.json'), JSON.stringify({ name: packageId, version: '1.0.0', main: 'index.js' }));
      await fs.writeFile(path.join(competingRoot, 'index.js'), 'module.exports = {};');
      const adapterEntry = entries.find(entry => entry.startsWith('@kb-labs+adapters-fs@1.0.0'));
      if (!adapterEntry) { throw new Error('test adapter virtual store entry is missing'); }
      const adapterRoot = path.join(virtualStore, adapterEntry, 'node_modules', ...adapterId.split('/'));
      const resolveFromAdapter = createRequire(path.join(adapterRoot, 'package.json'));
      let actualProviderLink: string | undefined;
      for (const searchPath of resolveFromAdapter.resolve.paths(packageId) ?? []) {
        const candidate = path.join(searchPath, ...packageId.split('/'));
        if ((await fs.lstat(candidate).catch(() => undefined))?.isSymbolicLink()) {
          actualProviderLink = candidate;
          break;
        }
      }
      if (!actualProviderLink) { throw new Error('test could not locate the actual Node peer provider link'); }
      await fs.rm(actualProviderLink, { force: true });
      await fs.symlink(competingRoot, actualProviderLink, 'dir');
      const conflictingLock = parseDocument(await fs.readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8'));
      const packageRecords = conflictingLock.get('packages', true);
      if (!isMap(packageRecords)) { throw new Error('test pnpm lock packages are malformed'); }
      packageRecords.set(`${packageId}@1.0.0(scoped-conflict)`, {
        resolution: { tarball: `file:.kb/v2/cache/marketplace/packages/${'f'.repeat(64)}.tgz` },
      });
      await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), conflictingLock.toString());
      await expect(source.verifyBootstrapStage(root, sealedArtifacts, runtimeDependencies, [{ package: platformRuntimePackage, version: '2.0.1', sha256: platformRuntimeSHA, integrity: platformRuntimeIntegrity }], platformRuntimeCacheRoot))
        .rejects.toThrow('does not match the exact parent lock snapshot');
    } finally {
      await registry.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('verifies runtime edges for a flat RegistryPackageSource package layout', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-registry-flat-runtime-'));
    try {
      const owner = '@kb-labs/registry-adapter';
      const platformPackage = '@kb-labs/platform-core';
      const marketplaceHelper = '@kb-labs/marketplace-helper';
      const platformVersion = '2.120.1';
      const helperVersion = '2.0.1';
      const platformArchive = Buffer.from('exact sealed platform archive');
      const platformSHA = crypto.createHash('sha256').update(platformArchive).digest('hex');
      const platformReference = `file:.kb/v2/cache/packages/${platformSHA}.tgz`;
      const helperArchive = Buffer.from('exact Marketplace helper archive');
      const helperSHA = crypto.createHash('sha256').update(helperArchive).digest('hex');
      const helperIntegrity = `sha512-${crypto.createHash('sha512').update(helperArchive).digest('base64')}`;
      const platformRoot = path.join(root, 'node_modules', '.pnpm', depPathToFilename(`${platformPackage}@${platformReference}`, 120), 'node_modules', ...platformPackage.split('/'));
      await fs.mkdir(platformRoot, { recursive: true });
      await fs.writeFile(path.join(platformRoot, 'package.json'), JSON.stringify({
        name: platformPackage, version: platformVersion, dependencies: { [marketplaceHelper]: helperVersion },
      }));
      const ownerArchiveRoot = path.join(root, 'registry-package', 'package');
      const ownerArchivePath = path.join(root, 'registry-owner.tgz');
      await fs.mkdir(ownerArchiveRoot, { recursive: true });
      await fs.writeFile(path.join(ownerArchiveRoot, 'package.json'), JSON.stringify({
        name: owner, version: '1.0.0', dependencies: { [platformPackage]: platformVersion },
      }));
      execFileSync('tar', ['-czf', ownerArchivePath, '-C', path.dirname(ownerArchiveRoot), 'package']);
      const ownerArchive = await fs.readFile(ownerArchivePath);
      const ownerIntegrity = `sha512-${crypto.createHash('sha512').update(ownerArchive).digest('base64')}`;
      vi.stubGlobal('fetch', vi.fn(async () => new Response(ownerArchive, { status: 200 })));
      const registrySource = new RegistryPackageSource({ registryUrl: 'https://registry.test', signingPublicKey: 'fixture-key' });
      await registrySource.install({
        id: owner, version: '1.0.0', integrity: ownerIntegrity, primaryKind: 'adapter', source: 'marketplace',
        downloadUrl: 'https://registry.test/registry-owner.tgz',
      }, root);
      const platformLink = path.join(root, 'node_modules', ...platformPackage.split('/'));
      await fs.mkdir(path.dirname(platformLink), { recursive: true });
      await fs.symlink(platformRoot, platformLink, 'dir');
      // RegistryPackageSource extracts roots directly under node_modules and
      // does not materialize transitive dependency packages. Keep the helper's
      // exact cache/lock pins, but omit its package root to prove fail-closed.
      const platformCache = path.join(root, '.kb', 'v2', 'cache', 'packages');
      const marketplaceCache = path.join(root, '.kb', 'v2', 'cache', 'marketplace', 'packages');
      await fs.mkdir(platformCache, { recursive: true });
      await fs.mkdir(marketplaceCache, { recursive: true });
      await fs.writeFile(path.join(platformCache, `${platformSHA}.tgz`), platformArchive);
      await fs.writeFile(path.join(marketplaceCache, `${helperSHA}.tgz`), helperArchive);
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        name: 'platform-stage', dependencies: { [marketplaceHelper]: `file:.kb/v2/cache/marketplace/packages/${helperSHA}.tgz` },
      }));
      const platformCacheReal = await fs.realpath(path.join(root, '.kb', 'v2', 'cache'));
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), [
        'overrides:',
        `  '${platformPackage}': file:${path.join(platformCacheReal, 'packages', `${platformSHA}.tgz`)}`,
        '',
      ].join('\n'));
      await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), [
        "lockfileVersion: '9.0'", 'importers:', '  .:', '    dependencies:', `      '${platformPackage}':`,
        `        specifier: '${platformVersion}'`, `        version: '${platformReference}'`, 'packages:',
        `  '${platformPackage}@${platformReference}':`,
        `    version: '${platformVersion}'`,
        '    resolution:',
        `      tarball: ${platformReference}`,
        `  '${marketplaceHelper}@https://registry.test/marketplace-helper.tgz':`,
        `    version: '${helperVersion}'`,
        '    resolution:',
        '      tarball: https://registry.test/marketplace-helper.tgz',
        `      integrity: ${helperIntegrity}`,
        'snapshots:', `  '${platformPackage}@${platformReference}':`, '    dependencies:',
        `      '${marketplaceHelper}': 'https://registry.test/marketplace-helper.tgz'`,
        '',
      ].join('\n'));
      const runtimeDependencies = [
        { from: owner, package: platformPackage, range: platformVersion, version: platformVersion,
          sha256: platformSHA, integrity: `sha512-${crypto.createHash('sha512').update(platformArchive).digest('base64')}`,
          dependencyType: 'dependency' as const, owner: 'platform' as const },
        { from: platformPackage, package: marketplaceHelper, range: helperVersion, version: helperVersion,
          sha256: helperSHA, integrity: helperIntegrity, dependencyType: 'dependency' as const,
          owner: 'marketplace' as const, source: { kind: 'npm' as const, url: 'https://registry.test' } },
      ];
      await expect(registrySource.verifyBootstrapStage(root,
        [{ package: platformPackage, version: platformVersion, sha256: platformSHA }], runtimeDependencies,
      )).rejects.toThrow(`Staged pnpm graph is missing ${marketplaceHelper}@${helperVersion}`);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-375.7
  it('uses the live direct pnpm owner and rejects an unpinned live edge when stale owners remain', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-live-pnpm-owner-'));
    try {
      const owner = '@fixture/sealed-owner';
      const target = '@fixture/sealed-runtime-with-a-deliberately-long-package-name-for-virtual-store-hashing';
      const ordinaryTarget = '@fixture/ordinary-lock-record';
      const unresolvedOptionalPeer = '@fixture/unresolved-optional-peer';
      const resolvedOptionalPeer = '@fixture/resolved-optional-peer';
      const version = '1.2.3';
      const ordinaryVersion = '2.4.0';
      const ownerReference = '1.0.0(peer-helper@1.0.0)';
      const competingOwnerReference = '1.0.0(peer-helper@2.0.0)';
      const archive = Buffer.from('exact sealed runtime archive');
      const sha256 = crypto.createHash('sha256').update(archive).digest('hex');
      const targetReference = `file:.kb/v2/cache/packages/${sha256}.tgz`;
      const targetSnapshotReference = `${targetReference}(peer-helper@1.0.0)(second-peer@2.0.0)`;
      const competingPeerReference = `${targetReference}(peer-helper@2.0.0)(second-peer@2.0.0)`;
      const integrity = `sha512-${crypto.createHash('sha512').update(archive).digest('base64')}`;
      const ordinaryArchive = Buffer.from('ordinary v9 lock record archive');
      const ordinarySHA = crypto.createHash('sha256').update(ordinaryArchive).digest('hex');
      const ordinaryIntegrity = `sha512-${crypto.createHash('sha512').update(ordinaryArchive).digest('base64')}`;
      const modules = path.join(root, 'node_modules');
      const virtualStore = path.join(modules, '.pnpm');
      const ownerRoot = path.join(virtualStore, depPathToFilename(`${owner}@${ownerReference}`, 120), 'node_modules', ...owner.split('/'));
      const staleOwnerRoot = path.join(virtualStore, `${owner.replace('/', '+')}@1.0.0_stale`, 'node_modules', ...owner.split('/'));
      const competingOwnerRoot = path.join(virtualStore, depPathToFilename(`${owner}@${competingOwnerReference}`, 120), 'node_modules', ...owner.split('/'));
      await fs.mkdir(ownerRoot, { recursive: true });
      await fs.mkdir(staleOwnerRoot, { recursive: true });
      await fs.mkdir(competingOwnerRoot, { recursive: true });
      const ownerManifest = {
        name: owner, version: '1.0.0', dependencies: { [target]: version, [ordinaryTarget]: ordinaryVersion },
        peerDependencies: { [unresolvedOptionalPeer]: '*', [resolvedOptionalPeer]: '1.0.0' },
        peerDependenciesMeta: { [unresolvedOptionalPeer]: { optional: true }, [resolvedOptionalPeer]: { optional: true } },
      };
      await fs.writeFile(path.join(ownerRoot, 'package.json'), JSON.stringify(ownerManifest));
      await fs.writeFile(path.join(staleOwnerRoot, 'package.json'), JSON.stringify(ownerManifest));
      await fs.writeFile(path.join(competingOwnerRoot, 'package.json'), JSON.stringify(ownerManifest));
      await fs.mkdir(modules, { recursive: true });
      await fs.mkdir(path.dirname(path.join(modules, ...owner.split('/'))), { recursive: true });
      await fs.symlink(ownerRoot, path.join(modules, owner), 'dir');
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'stage', dependencies: { [owner]: '1.0.0' } }));
      await fs.writeFile(path.join(modules, '.modules.yaml'), 'virtualStoreDirMaxLength: 120\n');
      const cacheRoot = path.join(root, '.kb', 'v2', 'cache');
      const archiveRelative = `packages/${sha256}.tgz`;
      const targetRoot = path.join(virtualStore, depPathToFilename(`${target}@${targetSnapshotReference}`, 120), 'node_modules', ...target.split('/'));
      await fs.mkdir(targetRoot, { recursive: true });
      await fs.writeFile(path.join(targetRoot, 'package.json'), JSON.stringify({ name: target, version }));
      const competingPeerRoot = path.join(virtualStore, depPathToFilename(`${target}@${competingPeerReference}`, 120), 'node_modules', ...target.split('/'));
      await fs.mkdir(competingPeerRoot, { recursive: true });
      await fs.writeFile(path.join(competingPeerRoot, 'package.json'), JSON.stringify({ name: target, version }));
      const ordinarySnapshotReference = `${ordinaryVersion}(peer-helper@1.0.0)`;
      const ordinaryRoot = path.join(virtualStore, depPathToFilename(`${ordinaryTarget}@${ordinarySnapshotReference}`, 120), 'node_modules', ...ordinaryTarget.split('/'));
      await fs.mkdir(ordinaryRoot, { recursive: true });
      await fs.writeFile(path.join(ordinaryRoot, 'package.json'), JSON.stringify({ name: ordinaryTarget, version: ordinaryVersion }));
      const resolvedOptionalPeerRoot = path.join(virtualStore, depPathToFilename(`${resolvedOptionalPeer}@1.0.0`, 120), 'node_modules', ...resolvedOptionalPeer.split('/'));
      await fs.mkdir(resolvedOptionalPeerRoot, { recursive: true });
      await fs.writeFile(path.join(resolvedOptionalPeerRoot, 'package.json'), JSON.stringify({ name: resolvedOptionalPeer, version: '1.0.0' }));
      // pnpm links a package's dependencies beside the package directory in
      // the locator's node_modules, not under owner/node_modules.
      const ownerSiblingTarget = path.join(path.dirname(ownerRoot), target.split('/').at(-1)!);
      const ownerSiblingOrdinary = path.join(path.dirname(ownerRoot), ordinaryTarget.split('/').at(-1)!);
      const ownerSiblingOptionalPeer = path.join(path.dirname(ownerRoot), resolvedOptionalPeer.split('/').at(-1)!);
      await fs.mkdir(path.dirname(ownerSiblingTarget), { recursive: true });
      await fs.symlink(targetRoot, ownerSiblingTarget, 'dir');
      await fs.symlink(ordinaryRoot, ownerSiblingOrdinary, 'dir');
      await fs.symlink(resolvedOptionalPeerRoot, ownerSiblingOptionalPeer, 'dir');
      const wrapper = 'stage-wrapper';
      await fs.mkdir(path.join(cacheRoot, 'packages'), { recursive: true });
      await fs.writeFile(path.join(cacheRoot, archiveRelative), archive);
      await fs.writeFile(path.join(cacheRoot, 'packages', `${ordinarySHA}.tgz`), ordinaryArchive);
      const renderLock = (anchor: string, anchorVersion: string): string => [
        "lockfileVersion: '9.0'", 'importers:', '  .:', '    dependencies:', `      '${anchor}':`, `        specifier: '${anchorVersion}'`, `        version: '${anchorVersion}'`,
        'packages:', `  '${owner}@1.0.0':`, "    version: '1.0.0'", `  '${wrapper}@1.0.0':`, "    version: '1.0.0'",
        `  '${target}@${targetReference}':`, `    version: '${version}'`, '    resolution:',
        `      tarball: ${targetReference}`, `      integrity: ${integrity}`,
        `  '${ordinaryTarget}@${ordinaryVersion}':`, '    resolution:',
        `      tarball: https://registry.test/${ordinaryTarget}.tgz`, `      integrity: ${ordinaryIntegrity}`,
        `  '${resolvedOptionalPeer}@1.0.0':`, "    version: '1.0.0'",
        'snapshots:', `  '${owner}@${ownerReference}':`, '    dependencies:', `      '${target}': '${targetSnapshotReference}'`,
        `      '${ordinaryTarget}': '${ordinarySnapshotReference}'`, '    optionalDependencies:', `      '${resolvedOptionalPeer}': '1.0.0'`,
        `  '${wrapper}@1.0.0':`, '    dependencies:',
        `      '${owner}': '${ownerReference}'`, '    optionalDependencies:', `      '${resolvedOptionalPeer}': '1.0.0'`,
        `  '${owner}@${competingOwnerReference}':`, '    dependencies:',
        `      '${target}': '${targetSnapshotReference}'`, `      '${ordinaryTarget}': '${ordinarySnapshotReference}'`,
        `  '${target}@${targetSnapshotReference}':`, '',
        `  '${target}@${competingPeerReference}':`, '', `  '${ordinaryTarget}@${ordinarySnapshotReference}':`, '',
        `  '${resolvedOptionalPeer}@1.0.0':`, '',
      ].join('\n');
      const sealedGraphLock = renderLock(owner, ownerReference);
      await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), sealedGraphLock);
      const dependency = { from: owner, package: target, range: version, version, sha256, integrity,
        dependencyType: 'dependency' as const, owner: 'platform' as const };
      const ordinaryDependency = { from: owner, package: ordinaryTarget, range: ordinaryVersion,
        version: ordinaryVersion, sha256: ordinarySHA, integrity: ordinaryIntegrity,
        dependencyType: 'dependency' as const, owner: 'platform' as const };
      await verifyInstalledRuntimeDependencyEdges(root, [dependency, ordinaryDependency]);

      // A reachable registry tarball without SRI is not bound to the exact
      // archive identity, even when the package version and runtime graph match.
      const unpinnedLock = parseDocument(sealedGraphLock);
      const packageRecords = unpinnedLock.get('packages', true);
      if (!isMap(packageRecords)) { throw new Error('test pnpm package records are malformed'); }
      const ordinaryRecord = packageRecords.get(`${ordinaryTarget}@${ordinaryVersion}`);
      const ordinaryResolution = isMap(ordinaryRecord) ? ordinaryRecord.get('resolution', true) : undefined;
      if (!isMap(ordinaryRecord) || !isMap(ordinaryResolution)) {
        throw new Error('test ordinary registry package record is malformed');
      }
      ordinaryResolution.delete('integrity');
      await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), unpinnedLock.toString());
      await expect(verifyInstalledRuntimeDependencyEdges(root, [dependency, ordinaryDependency]))
        .rejects.toThrow(`missing or conflicting archive identity for ${ordinaryTarget}@${ordinaryVersion}`);
      await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), sealedGraphLock);

      // An importer-selected pnpm package must resolve through its exact
      // virtual-store locator; a matching copied flat directory is not enough.
      const ownerLink = path.join(modules, owner);
      await fs.rm(ownerLink);
      await fs.cp(ownerRoot, ownerLink, { recursive: true });
      await expect(verifyInstalledRuntimeDependencyEdges(root, [dependency]))
        .rejects.toThrow('does not have a reachable runtime owner');
      await fs.rm(ownerLink, { recursive: true, force: true });
      await fs.symlink(ownerRoot, ownerLink, 'dir');

      // The importer must reject a stale same-version owner locator that is
      // not the package selected by the lock reference.
      await fs.rm(ownerLink);
      await fs.symlink(staleOwnerRoot, path.join(modules, owner), 'dir');
      await expect(verifyInstalledRuntimeDependencyEdges(root, [dependency]))
        .rejects.toThrow('does not have a reachable runtime owner');
      await fs.rm(path.join(modules, owner));
      await fs.symlink(ownerRoot, path.join(modules, owner), 'dir');

      // An indirect owner remains discoverable through the live package graph
      // when the staged root does not expose it directly.
      const wrapperRoot = path.join(virtualStore, `${wrapper}@1.0.0`, 'node_modules', wrapper);
      await fs.mkdir(path.join(wrapperRoot, 'node_modules'), { recursive: true });
      await fs.writeFile(path.join(wrapperRoot, 'package.json'), JSON.stringify({
        name: wrapper, version: '1.0.0', dependencies: { [owner]: '1.0.0' },
        peerDependencies: { [unresolvedOptionalPeer]: '*', [resolvedOptionalPeer]: '1.0.0' },
        peerDependenciesMeta: { [unresolvedOptionalPeer]: { optional: true }, [resolvedOptionalPeer]: { optional: true } },
      }));
      await fs.mkdir(path.dirname(path.join(wrapperRoot, 'node_modules', ...owner.split('/'))), { recursive: true });
      await fs.symlink(ownerRoot, path.join(wrapperRoot, 'node_modules', owner), 'dir');
      await fs.symlink(resolvedOptionalPeerRoot, path.join(path.dirname(wrapperRoot), resolvedOptionalPeer.split('/').at(-1)!), 'dir');
      await fs.rm(path.join(modules, owner));
      await fs.symlink(wrapperRoot, path.join(modules, wrapper), 'dir');
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'stage', dependencies: { [wrapper]: '1.0.0' } }));
      await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), renderLock(wrapper, '1.0.0'));
      await verifyInstalledRuntimeDependencyEdges(root, [dependency, ordinaryDependency]);

      // The wrapper's snapshot requires owner peer A, so a live owner peer B
      // link must fail even though both owner snapshots are locked.
      const wrapperOwnerLink = path.join(wrapperRoot, 'node_modules', ...owner.split('/'));
      await fs.rm(wrapperOwnerLink);
      await fs.symlink(competingOwnerRoot, wrapperOwnerLink, 'dir');
      await expect(verifyInstalledRuntimeDependencyEdges(root, [dependency]))
        .rejects.toThrow('does not match the exact parent lock snapshot');
      await fs.rm(wrapperOwnerLink);
      await fs.symlink(ownerRoot, wrapperOwnerLink, 'dir');

      // Both peer snapshots exist and satisfy the same package version pin,
      // but the active owner snapshot selects only peer A.
      await fs.rm(ownerSiblingTarget);
      await fs.symlink(competingPeerRoot, ownerSiblingTarget, 'dir');
      const rootTargetLink = path.join(modules, ...target.split('/'));
      await fs.mkdir(path.dirname(rootTargetLink), { recursive: true });
      await fs.symlink(targetRoot, rootTargetLink, 'dir');
      await expect(verifyInstalledRuntimeDependencyEdges(root, [dependency]))
        .rejects.toThrow('does not match the exact parent lock snapshot');

      const wrongRoot = path.join(virtualStore, depPathToFilename(`${target}@9.0.0`, 120), 'node_modules', ...target.split('/'));
      await fs.mkdir(wrongRoot, { recursive: true });
      await fs.writeFile(path.join(wrongRoot, 'package.json'), JSON.stringify({ name: target, version: '9.0.0' }));
      await fs.rm(ownerSiblingTarget);
      await fs.symlink(wrongRoot, ownerSiblingTarget, 'dir');
      // A valid root-level copy must not mask the invalid package selected by
      // the live owner's nearer sibling link.
      await expect(verifyInstalledRuntimeDependencyEdges(root, [dependency]))
        .rejects.toThrow('does not match its parent lock snapshot version');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('indexes the staged graph once when validating many sealed runtime edges', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-runtime-graph-scale-'));
    const virtualStore = path.join(root, 'node_modules', '.pnpm');
    const cache = path.join(root, '.kb', 'v2', 'cache', 'packages');
    const count = 64;
    const importer: string[] = [];
    const packages: string[] = [];
    const snapshots: string[] = [];
    const dependencies: Array<{
      from: string; package: string; range: string; version: string; sha256: string; integrity: string;
      dependencyType: 'dependency'; owner: 'platform';
    }> = [];
    try {
      await fs.mkdir(cache, { recursive: true });
      await fs.mkdir(path.join(root, 'node_modules'), { recursive: true });
      for (let index = 0; index < count; index += 1) {
        const owner = `fixture-owner-${index}`;
        const target = `fixture-runtime-${index}`;
        const reference = '1.0.0';
        const bytes = Buffer.from(`sealed archive ${index}`);
        const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        const integrity = `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`;
        const targetReference = `file:.kb/v2/cache/packages/${sha256}.tgz`;
        const ownerRoot = path.join(virtualStore, depPathToFilename(`${owner}@${reference}`, 120), 'node_modules', owner);
        const targetRoot = path.join(virtualStore, depPathToFilename(`${target}@${targetReference}`, 120), 'node_modules', target);
        await fs.mkdir(ownerRoot, { recursive: true });
        await fs.mkdir(targetRoot, { recursive: true });
        await fs.writeFile(path.join(ownerRoot, 'package.json'), JSON.stringify({
          name: owner, version: reference, dependencies: { [target]: reference },
        }));
        await fs.writeFile(path.join(targetRoot, 'package.json'), JSON.stringify({ name: target, version: reference }));
        await fs.mkdir(path.dirname(path.join(root, 'node_modules', owner)), { recursive: true });
        await fs.symlink(ownerRoot, path.join(root, 'node_modules', owner), 'dir');
        await fs.mkdir(path.dirname(path.join(path.dirname(ownerRoot), target)), { recursive: true });
        await fs.symlink(targetRoot, path.join(path.dirname(ownerRoot), target), 'dir');
        await fs.writeFile(path.join(cache, `${sha256}.tgz`), bytes);
        importer.push(`      '${owner}':`, `        specifier: '${reference}'`, `        version: '${reference}'`);
        packages.push(`  '${owner}@${reference}':`, `    version: '${reference}'`,
          `  '${target}@${targetReference}':`, `    version: '${reference}'`, '    resolution:',
          `      tarball: ${targetReference}`, `      integrity: ${integrity}`);
        snapshots.push(`  '${owner}@${reference}':`, '    dependencies:', `      '${target}': '${targetReference}'`,
          `  '${target}@${targetReference}':`);
        dependencies.push({ from: owner, package: target, range: reference, version: reference, sha256, integrity,
          dependencyType: 'dependency', owner: 'platform' });
      }
      // Unreachable payloads make per-edge full-store scans quadratic even
      // though they should not enter the active graph.
      for (let index = 0; index < count * 2; index += 1) {
        const name = `fixture-decoy-${index}`;
        const packageRoot = path.join(virtualStore, `${name}@1.0.0`, 'node_modules', name);
        await fs.mkdir(packageRoot, { recursive: true });
        await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
      }
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'stage' }));
      await fs.writeFile(path.join(path.dirname(virtualStore), '.modules.yaml'), 'virtualStoreDirMaxLength: 120\n');
      await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), [
        "lockfileVersion: '9.0'", 'importers:', '  .:', '    dependencies:', ...importer,
        'packages:', ...packages, 'snapshots:', ...snapshots, '',
      ].join('\n'));
      const startedAt = performance.now();
      await verifyInstalledRuntimeDependencyEdges(root, dependencies);
      expect(performance.now() - startedAt).toBeLessThan(5_000);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the verified SRI when pnpm lock records an offline file archive without registry integrity', async () => {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-offline-file-install-'));
    const registry = await createLocalRegistry(fixtureRoot);
    const { root: temporaryRoot, home } = await createInstallRoot();
    const root = await fs.realpath(temporaryRoot);
    const artifactCacheRoot = path.join(home, 'store', 'artifacts');
    const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-sealed-cache-'));
    const packageId = '@kb-labs/offline-file-adapter';
    let registryClosed = false;
    try {
      await registry.publish(packageId);
      const source = new NpmPackageSource({ registryUrl: registry.url, artifactCacheRoot });
      const resolved = await source.resolve(`${packageId}@1.0.0`);
      const archive = await fs.readFile(path.join(fixtureRoot, 'publish', `${packageId.replaceAll('/', '__')}-1.0.0.tgz`));
      const sha256 = crypto.createHash('sha256').update(archive).digest('hex');
      await source.verifyArtifact(resolved, sha256);

      const offlinePackage = { ...resolved, downloadUrl: undefined };
      const sealedArchive = Buffer.from('local sealed platform artifact');
      const sealedSHA256 = crypto.createHash('sha256').update(sealedArchive).digest('hex');
      const sealedDir = path.join(cacheRoot, 'packages');
      await fs.mkdir(sealedDir, { recursive: true });
      await fs.writeFile(path.join(sealedDir, `${sealedSHA256}.tgz`), sealedArchive);
      await fs.mkdir(path.join(root, '.kb', 'v2'), { recursive: true });
      await fs.symlink(cacheRoot, path.join(root, '.kb', 'v2', 'cache'), 'dir');
      const canonicalArchive = path.join(await fs.realpath(cacheRoot), 'packages', `${sealedSHA256}.tgz`);
      await fs.appendFile(path.join(root, 'pnpm-workspace.yaml'), `  "@kb-labs/platform-core": file:${canonicalArchive}\n`);

      const corepackHome = getCorepackHome();
      const pnpmScript = path.join(corepackHome, 'v1', 'pnpm', '11.4.0', 'bin', 'pnpm.cjs');
      const wrapper = path.join(home, 'pnpm-capture.cjs');
      const invocation = path.join(home, 'pnpm-invocation.json');
      const failAdd = path.join(home, 'fail-pnpm-add');
      await fs.writeFile(wrapper, [
        "const fs = require('node:fs');",
        "const { spawnSync } = require('node:child_process');",
        `fs.writeFileSync(${JSON.stringify(invocation)}, JSON.stringify(process.argv.slice(2)));`,
        `const args = fs.existsSync(${JSON.stringify(failAdd)}) && process.argv[2] === 'add' ? ['add', './missing.tgz', '--offline', ...process.argv.slice(3).filter(arg => arg.startsWith('--reporter='))] : process.argv.slice(2);`,
        `const result = spawnSync(process.execPath, [${JSON.stringify(pnpmScript)}, ...args], { stdio: 'inherit' });`,
        'process.exit(result.status ?? 1);',
      ].join('\n'));
      const storeDir = path.join(home, 'pnpm-store');
      await isolatePnpmEnvironment(home, registry.url, storeDir);
      await registry.close();
      registryClosed = true;

      const installOptions = { bootstrap: {
        sha256,
        platformRuntimeCacheRoot: path.join(root, '.kb', 'v2', 'cache'),
        sealedArtifacts: [{ package: '@kb-labs/platform-core', version: '2.120.1', sha256: sealedSHA256 }],
        platformRuntimeArtifacts: [],
        pnpm: {
          node: process.execPath,
          script: wrapper,
          corepackHome,
          offline: true,
          cacheDir: path.join(home, 'pnpm-cache'),
          storeDir,
        },
      } };
      await fs.writeFile(failAdd, '');
      let failure: unknown;
      try { await source.install(offlinePackage, root, installOptions); } catch (error) { failure = error; }
      expect(failure).toMatchObject({
        packageManagerStage: 'pnpm-add', packageManagerErrno: 'ENOENT',
        packageManagerSyscall: 'open', packageManagerPathCategory: 'project',
        details: { packageManagerDiagnostic: expect.stringMatching(/^PNPM_OBSERVED_ERRNO_ENOENT(?:\n(?:PNPM_ENOENT_(?:STDERR|STDOUT)_(?:NDJSON_ERROR|NDJSON_STACK|PLAINTEXT|PLAIN_[A-Z_]+)|PNPM_ENOENT_STDERR_CWD))?$/) },
      });
      expect(JSON.stringify(failure)).not.toContain(root);
      await fs.unlink(failAdd);
      const installed = await source.install(offlinePackage, root, installOptions);

      expect(installed.artifactSha256).toBe(sha256);
      expect(JSON.parse(await fs.readFile(invocation, 'utf8'))).toEqual(expect.arrayContaining(['add', '--reporter=ndjson']));
      expect(installed.integrity).toBe(resolved.integrity);
      expect(await fs.readFile(path.join(installed.packageRoot, 'package.json'), 'utf8')).toContain(packageId);
    } finally {
      if (!registryClosed) { await registry.close(); }
      await fs.rm(fixtureRoot, { recursive: true, force: true });
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  it('validates explicit sealed pins from the staged plan without consulting a missing receipt', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-staged-pins-'));
    const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-staged-cache-'));
    try {
      await fs.mkdir(path.join(root, '.kb', 'v2'), { recursive: true });
      await fs.symlink(cacheRoot, path.join(root, '.kb', 'v2', 'cache'), 'dir');
      const archive = Buffer.from('sealed archive bytes');
      const digest = crypto.createHash('sha256').update(archive).digest('hex');
      await fs.mkdir(path.join(cacheRoot, 'packages'), { recursive: true });
      await fs.writeFile(path.join(cacheRoot, 'packages', `${digest}.tgz`), archive);
      const canonicalCacheRoot = await fs.realpath(cacheRoot);
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), `overrides:\n  "@kb-labs/platform-core": file:${path.join(canonicalCacheRoot, 'packages', `${digest}.tgz`)}\n`);

      await expect(assertSealedPlatformOverrides(root, '@kb-labs/adapters-fs', '2.120.1', [
        { package: '@kb-labs/platform-core', version: '2.120.1', sha256: digest },
      ])).resolves.toBeUndefined();
      // Relative file: override pointing to the exact same canonical sealed archive also passes.
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), `overrides:\n  "@kb-labs/platform-core": file:.kb/v2/cache/packages/${digest}.tgz\n`);
      await expect(assertSealedPlatformOverrides(root, '@kb-labs/adapters-fs', '2.120.1', [
        { package: '@kb-labs/platform-core', version: '2.120.1', sha256: digest },
      ])).resolves.toBeUndefined();
      // URL query/fragment suffix is rejected.
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), `overrides:\n  "@kb-labs/platform-core": file:.kb/v2/cache/packages/${digest}.tgz?x=1\n`);
      await expect(assertSealedPlatformOverrides(root, '@kb-labs/adapters-fs', '2.120.1', [
        { package: '@kb-labs/platform-core', version: '2.120.1', sha256: digest },
      ])).rejects.toMatchObject({ code: 'KB_MARKETPLACE_PLATFORM_ARTIFACT_PINS_MISSING' });
      // Symlink resolving to a different archive is rejected.
      await fs.writeFile(path.join(cacheRoot, 'packages', 'other.tgz'), archive);
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), `overrides:\n  "@kb-labs/platform-core": file:.kb/v2/cache/packages/other.tgz\n`);
      await expect(assertSealedPlatformOverrides(root, '@kb-labs/adapters-fs', '2.120.1', [
        { package: '@kb-labs/platform-core', version: '2.120.1', sha256: digest },
      ])).rejects.toMatchObject({ code: 'KB_MARKETPLACE_PLATFORM_ARTIFACT_PINS_MISSING' });
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), `overrides:\n  "@kb-labs/platform-core": file:${path.join(canonicalCacheRoot, 'packages', `${digest}.tgz`)}\n`);
      await fs.writeFile(path.join(cacheRoot, 'packages', `${digest}.tgz`), 'different archive bytes');
      await expect(assertSealedPlatformOverrides(root, '@kb-labs/adapters-fs', '2.120.1', [
        { package: '@kb-labs/platform-core', version: '2.120.1', sha256: digest },
      ])).rejects.toMatchObject({ code: 'KB_MARKETPLACE_PLATFORM_ARTIFACT_PINS_MISSING' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  // case: S-220.12
  it('captures the add and offline repair stderr causes and removes registry credentials', async () => {
    const { root } = await createInstallRoot();
    const binDirectory = path.join(root, 'bin');
    await fs.mkdir(binDirectory, { recursive: true });
    const callsPath = path.join(root, 'pnpm-calls.txt');
    const packageFile = path.join(root, 'package.json');
    const originalPackage = await fs.readFile(packageFile);
    const pnpmShim = path.join(binDirectory, 'pnpm');
    await fs.writeFile(pnpmShim, [
      '#!/bin/sh',
      'printf "%s\\n" "$1" >> "$PNPM_CALLS"',
      'if [ "$1" = "add" ]; then',
      `${JSON.stringify(process.execPath)} -e 'const fs=require("node:fs"); const p=${JSON.stringify(packageFile)}; const x=JSON.parse(fs.readFileSync(p,"utf8")); x.description="partial install mutation"; fs.writeFileSync(p,JSON.stringify(x));'`,
      '  printf "%s\\n" "ERR_PNPM_NO_MATURE_MATCHING_VERSION: direct package is too fresh" "registry=https://user:registry-password@npm.fixture.example/path?token=query-secret" >&2',
      '  printf "%s\\n" "ERR_PNPM_FAKE_CANARY_123"',
      'else',
      '  printf "%s\\n" "offline repair warning" >&2',
      '  printf "%s\\n" "ERR_PNPM_NO_OFFLINE_META: offline metadata unavailable"',
      'fi',
      'exit 1',
      '',
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', `${binDirectory}:${process.env.PATH ?? ''}`);
    vi.stubEnv('PNPM_CALLS', callsPath);
    const source = new NpmPackageSource({
      registryUrl: 'https://user:registry-password@npm.fixture.example/path?token=query-secret',
    });

    let failure: unknown;
    try {
      await source.install({
        id: '@kb-labs/test-adapter',
        version: '1.0.0',
        integrity: '',
        source: 'marketplace',
        primaryKind: 'adapter',
      }, root);
    } catch (error) {
      failure = error;
    }

    expect(await fs.readFile(callsPath, 'utf8')).toBe('add\ninstall\n');
    expect(failure).toMatchObject({
      code: 'INSTALL_FAILED',
      primaryFailureCode: 'RELEASE_TOO_FRESH',
      recoveryFailureCode: 'PNPM_OFFLINE_RECONCILE_FAILED',
      packageManagerStage: 'pnpm-add',
      packageManagerDiagnostics: [
        { operation: 'pnpm.add', stream: 'stderr', output: expect.stringContaining('ERR_PNPM_NO_MATURE_MATCHING_VERSION') },
        { operation: 'pnpm.add', stream: 'stdout', output: 'No recognized pnpm error code' },
        { operation: 'pnpm.install-repair', stream: 'stderr', output: 'No recognized pnpm error code' },
        { operation: 'pnpm.install-repair', stream: 'stdout', output: 'ERR_PNPM_NO_OFFLINE_META' },
      ],
    });
    const serialized = JSON.stringify(failure);
    const repairCause = (failure as Error & { cause?: AggregateError }).cause;
    const causeMessages = repairCause instanceof AggregateError
      ? repairCause.errors.map(error => error instanceof Error ? error.message : String(error)).join('\n')
      : '';
    expect(serialized).not.toContain('registry-password');
    expect(serialized).not.toContain('query-secret');
    expect(serialized).not.toContain('environment-token');
    expect(causeMessages).not.toContain('registry-password');
    expect(causeMessages).not.toContain('query-secret');
    expect(causeMessages).not.toContain('environment-token');
    expect((failure as Error).message).toContain('RELEASE_TOO_FRESH');
    expect((failure as Error).message).toContain('PNPM_OFFLINE_RECONCILE_FAILED');
    expect((failure as Error).message).not.toContain(root);
    expect(await fs.readFile(packageFile)).toEqual(originalPackage);
  });

  it('redacts secrets before truncating output and handles quoted JSON credentials', async () => {
    const { root } = await createInstallRoot();
    const binDirectory = path.join(root, 'bin');
    await fs.mkdir(binDirectory, { recursive: true });
    const pnpmShim = path.join(binDirectory, 'pnpm');
    await fs.writeFile(pnpmShim, [
      '#!/bin/sh',
      'if [ "$1" = "add" ]; then',
      '  printf "%08189d%s\\n" 0 "registry-password-marker" >&2',
      '  printf "%s\\n" \'{"password":"prefix SECRET_SUFFIX"}\' \'password=prefix,SECRET_SUFFIX\' \'https://:SECRET_SUFFIX@registry.invalid/download\' \'https://registry.invalid/download?X-Amz-Signature=SECRET_SUFFIX\' \'client_secret=SECRET_SUFFIX\' \'ERR_PNPM_SECRET_VALUE\' \'ERR_PNPM_FAKE_CANARY_123\' \'ERR_PNPM_META_FETCH_FAIL\' \'ERR_PNPM_NO_OFFLINE_META\' >&2',
      'fi',
      'exit 1',
      '',
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', `${binDirectory}:${process.env.PATH ?? ''}`);
    const source = new NpmPackageSource({ registryUrl: 'https://registry.test/?token=registry-password-marker&api_key=SECRET_SUFFIX&secret=ERR_PNPM_SECRET_VALUE' });

    let failure: unknown;
    try {
      await source.install({
        id: '@kb-labs/test-adapter', version: '1.0.0', integrity: '', source: 'marketplace', primaryKind: 'adapter',
      }, root);
    } catch (error) { failure = error; }

    const diagnostic = (failure as { packageManagerDiagnostics?: Array<{ output: string }> }).packageManagerDiagnostics?.[0]?.output ?? '';
    expect(diagnostic).toBe('ERR_PNPM_META_FETCH_FAIL\nERR_PNPM_NO_OFFLINE_META');
    expect(diagnostic).not.toContain('SECRET_SUFFIX');
    expect(diagnostic).not.toContain('ERR_PNPM_SECRET_VALUE');
  });

  // case: S-054.26
  it('projects unknown pnpm stderr to an allowlisted transport cause without retaining output', async () => {
    const { root } = await createInstallRoot();
    const binDirectory = path.join(root, 'bin');
    await fs.mkdir(binDirectory, { recursive: true });
    const pnpmShim = path.join(binDirectory, 'pnpm');
    await fs.writeFile(pnpmShim, [
      '#!/bin/sh',
      'printf "%s\\n" "request failed: ECONNRESET token=child-env-secret https://user:url-secret@registry.invalid/?_authToken=query-secret ERR_PNPM_UNKNOWN_CANARY" >&2',
      'exit 1',
      '',
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', `${binDirectory}:${process.env.PATH ?? ''}`);
    const source = new NpmPackageSource({ registryUrl: 'https://user:url-secret@registry.test/?token=query-secret' });

    let failure: unknown;
    try {
      await source.install({
        id: '@kb-labs/test-adapter', version: '1.0.0', integrity: '', source: 'marketplace', primaryKind: 'adapter',
      }, root);
    } catch (error) { failure = error; }

    const installError = failure as { details?: Record<string, string>; packageManagerDiagnostics?: Array<{ output: string }> };
    expect(installError.packageManagerDiagnostics?.[0]?.output).toBe('PNPM_OBSERVED_ECONNRESET');
    expect(installError.details?.packageManagerDiagnostic).toBe('PNPM_OBSERVED_ECONNRESET');
    expect(JSON.stringify(failure)).not.toContain('ECONNRESET token');
    for (const secret of ['child-env-secret', 'url-secret', 'query-secret', 'ERR_PNPM_UNKNOWN_CANARY', root]) {
      expect(JSON.stringify(failure)).not.toContain(secret);
    }
  });

  // case: S-054.26
  it('classifies HTTP status and process timeout without retaining pnpm text', async () => {
    const { root } = await createInstallRoot();
    const source = new NpmPackageSource({ registryUrl: 'https://registry.test/' });
    const diagnostics = (source as unknown as { packageManagerDiagnostics(operation: 'pnpm.add', error: unknown): Array<{ output: string }> })
      .packageManagerDiagnostics('pnpm.add', { timedOut: true, stderr: '', stdout: '' });
    const unknownDiagnostics = (source as unknown as { packageManagerDiagnostics(operation: 'pnpm.add', error: unknown): Array<{ output: string }> })
      .packageManagerDiagnostics('pnpm.add', { stderr: 'opaque output with token=not-copied' });
    const httpDiagnostics = (source as unknown as { packageManagerDiagnostics(operation: 'pnpm.add', error: unknown): Array<{ output: string }> })
      .packageManagerDiagnostics('pnpm.add', { stderr: 'ERR_PNPM_FETCH_503: https://registry.invalid/?token=not-copied' });
    const errnoDiagnostics = (source as unknown as { packageManagerDiagnostics(operation: 'pnpm.add', error: unknown): Array<{ output: string }> })
      .packageManagerDiagnostics('pnpm.add', { stderr: 'write failed ENOSPC for /private/path token=not-copied' });

    expect(diagnostics).toEqual([{ operation: 'pnpm.add', stream: 'none', output: 'PNPM_OPERATION_TIMEOUT' }]);
    expect(unknownDiagnostics).toEqual([{ operation: 'pnpm.add', stream: 'stderr', output: 'No recognized pnpm error code' }]);
    expect(httpDiagnostics).toEqual([{ operation: 'pnpm.add', stream: 'stderr', output: 'PNPM_OBSERVED_HTTP_503' }]);
    expect(errnoDiagnostics).toEqual([{ operation: 'pnpm.add', stream: 'stderr', output: 'PNPM_OBSERVED_ERRNO_ENOSPC' }]);
    expect(JSON.stringify([diagnostics, unknownDiagnostics, httpDiagnostics, errnoDiagnostics])).not.toContain('not-copied');
    expect(JSON.stringify(errnoDiagnostics)).not.toContain('/private/path');
    await fs.rm(root, { recursive: true, force: true });
  });

  // case: S-054.26
  it('classifies only recognizable Node ENOENT syscall and path categories without retaining paths', async () => {
    const root = path.join(os.tmpdir(), 'safe-project-root');
    const cacheDir = path.join(os.tmpdir(), 'safe-cache-root');
    const storeDir = path.join(os.tmpdir(), 'safe-store-root');
    const source = new NpmPackageSource({ registryUrl: 'https://registry.test/' });
    const diagnostics = (source as unknown as {
      packageManagerDiagnostics(operation: 'pnpm.add', error: unknown, context: { root: string; cacheDir: string; storeDir: string; nodePath: string; pnpmScript: string }): Array<{ output: string; syscall?: string; pathCategory?: string; enoentShape?: string }>;
    }).packageManagerDiagnostics.bind(source);
    const context = { root, cacheDir, storeDir, nodePath: '/private/runtime/node', pnpmScript: '/private/runtime/pnpm.cjs' };
    const cases = [
      [{ code: 'ENOENT', syscall: 'spawn /private/missing/pnpm', path: '/private/missing/pnpm' }, 'spawn', 'package-manager-executable'],
      [{ code: 'ENOENT', syscall: 'open', path: `${cacheDir}/missing.tgz` }, 'open', 'cache'],
      [{ code: 'ENOENT', syscall: 'open', path: `${storeDir}/missing-index` }, 'open', 'store'],
      [{ code: 'ENOENT', syscall: 'scandir', path: `${storeDir}/missing-directory` }, 'scandir', 'store'],
      [{ code: 'ENOENT', syscall: 'open', path: 'package.json' }, 'open', 'project'],
      [{ code: 'ENOENT', syscall: 'open', path: '/private/addons/module.node' }, 'open', 'native-addon'],
      [{ code: 'ENOENT', syscall: 'open', path: '/private/workspace/pnpm-workspace.yaml' }, 'open', 'workspace'],
      [{ code: 'ENOENT', syscall: 'open', path: '/private/unclassified/missing' }, 'open', 'unknown'],
    ] as const;
    for (const [error, syscall, pathCategory] of cases) {
      const result = diagnostics('pnpm.add', error, context)[0];
      expect(result).toMatchObject({ syscall, pathCategory });
      expect(JSON.stringify(result)).not.toContain('/private');
      expect(JSON.stringify(result)).not.toContain(root);
      expect(JSON.stringify(result)).not.toContain(cacheDir);
      expect(JSON.stringify(result)).not.toContain(storeDir);
    }
    // Execa exposes the Node spawn error as cause and copies only its code.
    const wrapped = diagnostics('pnpm.add', {
      code: 'ENOENT', cause: { code: 'ENOENT', syscall: 'spawn /private/runtime/node', path: '/private/runtime/node' },
    }, context)[0];
    expect(wrapped).toMatchObject({ syscall: 'spawn', pathCategory: 'package-manager-executable' });
    expect(JSON.stringify(wrapped)).not.toContain('/private/runtime/node');
    expect(diagnostics('pnpm.add', {
      code: 'ENOENT', cause: { code: 'EACCES', syscall: 'open', path: `${storeDir}/private` },
    }, context)[0]).not.toHaveProperty('pathCategory');
    expect(diagnostics('pnpm.add', { code: 'EACCES', syscall: 'open', path: '/private/path' }, context)[0])
      .not.toHaveProperty('syscall');
    expect(diagnostics('pnpm.add', { syscall: 'open', path: `${root}/missing` }, context)[0])
      .not.toHaveProperty('syscall');
    expect(diagnostics('pnpm.add', { stderr: `ENOENT: no such file or directory, open '${cacheDir}/missing'` }, context)[0])
      .toMatchObject({ syscall: 'open', pathCategory: 'cache' });
    const pnpmOutput = `pnpm: ENOENT: no such file or directory, scandir '${storeDir}/missing-directory'\n    at Object.readdirSync (node:fs:1630:26)`;
    const projected = diagnostics('pnpm.add', { stdout: pnpmOutput }, context)[0];
    expect(projected).toMatchObject({ output: 'PNPM_OBSERVED_ERRNO_ENOENT', syscall: 'scandir', pathCategory: 'store' });
    expect(JSON.stringify(projected)).not.toContain(storeDir);
    expect(diagnostics('pnpm.add', { stderr: 'ENOENT without syscall or quoted path /private/secret' }, context)[0])
      .not.toHaveProperty('pathCategory');
    // pnpm 11 serializes Error instances under err, omitting native fields.
    const pnpmError = JSON.stringify({
      level: 'error', name: 'pnpm',
      err: { name: 'pnpm', code: 'ENOENT',
        message: `ENOENT: no such file or directory, scandir '${storeDir}/missing-directory'`,
        stack: 'private token=not-copied' },
    });
    const nested = diagnostics('pnpm.add', { stdout: pnpmError }, context)[0];
    expect(nested).toMatchObject({ output: 'PNPM_OBSERVED_ERRNO_ENOENT', syscall: 'scandir', pathCategory: 'store' });
    expect(nested?.enoentShape).toBe('PNPM_ENOENT_STDOUT_NDJSON_ERROR');
    expect(JSON.stringify(nested)).not.toContain(storeDir);
    expect(JSON.stringify(nested)).not.toContain('not-copied');
    const stackOnly = JSON.stringify({ level: 'error', name: 'pnpm', err: { stack: 'private ENOENT token=secret' } });
    const streams = diagnostics('pnpm.add', { stderr: 'ENOENT private', stdout: stackOnly }, context);
    expect(streams[0]).toMatchObject({ stream: 'stderr', enoentShape: 'PNPM_ENOENT_STDERR_PLAIN_CODE_PREFIX_SHORT' });
    expect(streams[1]).toMatchObject({ stream: 'stdout', enoentShape: 'PNPM_ENOENT_STDOUT_NDJSON_STACK' });
    expect(JSON.stringify(streams)).not.toContain('token=secret');
    expect(diagnostics('pnpm.add', { stderr: `Error: ENOENT: no such file or directory, open '${storeDir}/missing'` }, context)[0])
      .toMatchObject({ enoentShape: 'PNPM_ENOENT_STDERR_PLAIN_OPEN' });
    const cwdError = 'Error: ENOENT: no such file or directory, uv_cwd';
    expect(diagnostics('pnpm.add', { stderr: `${cwdError}\n    at process.cwd (node:internal) ` }, context)[0])
      .toMatchObject({ output: 'PNPM_OBSERVED_ERRNO_ENOENT', enoentShape: 'PNPM_ENOENT_STDERR_CWD' });
    for (const stderr of [`${cwdError} private`, `prefix ${cwdError}`, `${cwdError}/private/path`]) {
      expect(diagnostics('pnpm.add', { stderr }, context)[0]?.enoentShape).not.toBe('PNPM_ENOENT_STDERR_CWD');
    }
    expect(diagnostics('pnpm.add', { stdout: cwdError }, context)[0]?.enoentShape).toBe('PNPM_ENOENT_STDOUT_PLAIN_ERROR_PREFIX_SHORT');
    const conflicting = JSON.stringify({ level: 'error', name: 'pnpm', err: { code: 'EACCES', message: 'ENOENT', stack: 'ENOENT' } });
    expect(diagnostics('pnpm.add', { stdout: conflicting }, context)[0]).not.toHaveProperty('enoentShape');
    const outerConflict = JSON.stringify({ level: 'error', name: 'pnpm', code: 'EACCES', err: { stack: 'ENOENT' } });
    expect(diagnostics('pnpm.add', { stdout: outerConflict }, context)[0]).not.toHaveProperty('enoentShape');
    expect(diagnostics('pnpm.add', { stdout: 'PNPM_ENOENT_STDOUT_NDJSON_ERROR' }, context)[0])
      .toMatchObject({ output: 'No recognized pnpm error code' });
    const wrongCode = JSON.stringify({ level: 'error', name: 'pnpm',
      err: { code: 'EACCES', message: `ENOENT: no such file or directory, scandir '${storeDir}/missing-directory'` } });
    expect(diagnostics('pnpm.add', { stdout: wrongCode }, context)[0]).not.toHaveProperty('pathCategory');
    for (const event of [
      { code: 'EACCES', syscall: 'open', path: `${storeDir}/missing`, err: { code: 'ENOENT', message: 'unused' } },
      { code: 'ENOENT', syscall: 'open', path: `${storeDir}/missing`, err: { code: 'EACCES', message: 'unused' } },
      { err: { code: 'ENOENT', message: `ENOENT: no such file or directory, open '${storeDir}/missing\"` } },
      { err: { code: 'ENOENT', message: `ENOENT: no such file or directory, open '${storeDir}/missing' suffix` } },
    ]) {
      const stdout = JSON.stringify({ level: 'error', name: 'pnpm', ...event });
      expect(diagnostics('pnpm.add', { stdout }, context)[0]).not.toHaveProperty('pathCategory');
    }
    const native = JSON.stringify({ level: 'error', name: 'pnpm', code: 'ENOENT', syscall: 'open', path: `${storeDir}/missing`,
      err: { code: 'ENOENT', message: `ENOENT: no such file or directory, scandir '${cacheDir}/missing'` } });
    expect(diagnostics('pnpm.add', { stdout: native }, context)[0]).toMatchObject({ syscall: 'open', pathCategory: 'store' });
    const frozen = Object.freeze({ code: 'ENOENT', syscall: 'scandir', stdout: native });
    expect(diagnostics('pnpm.add', frozen, context)[0]).toMatchObject({ syscall: 'open', pathCategory: 'store' });
    const partial = Object.freeze({ code: 'ENOENT', syscall: 'scandir', stdout: pnpmError });
    expect(diagnostics('pnpm.add', partial, context)[0]).not.toHaveProperty('pathCategory');
    const frozenNative = Object.freeze({ code: 'ENOENT', syscall: 'open', path: `${cacheDir}/missing` });
    expect(diagnostics('pnpm.add', frozenNative, context)[0]).toMatchObject({ syscall: 'open', pathCategory: 'cache' });
    // Also accept explicit native fields from compatible reporters.
    const ndjson = JSON.stringify({
      level: 'error', name: 'pnpm', code: 'ENOENT', errno: -2,
      syscall: 'open', path: `${storeDir}/missing.tgz`,
      err: { code: 'ENOENT', message: 'private token=not-copied' },
    });
    const structured = diagnostics('pnpm.add', { stdout: ndjson }, context)[0];
    expect(structured).toMatchObject({ output: 'PNPM_OBSERVED_ERRNO_ENOENT', syscall: 'open', pathCategory: 'store' });
    expect(JSON.stringify(structured)).not.toContain(storeDir);
    expect(JSON.stringify(structured)).not.toContain('not-copied');
    const invalid = JSON.stringify({ level: 'error', name: 'pnpm', code: 'ENOENT', syscall: 'open /private', path: storeDir });
    expect(diagnostics('pnpm.add', { stdout: invalid }, context)[0]).not.toHaveProperty('syscall');
    expect(diagnostics('pnpm.add', { stderr: `\u001b[31mENOENT\u001b[0m: no such file or directory, open '${cacheDir}/missing'` }, context)[0])
      .toMatchObject({ syscall: 'open', pathCategory: 'cache' });
    const warning = JSON.stringify({ level: 'warn', name: 'pnpm', code: 'ENOENT', syscall: 'open', path: `${storeDir}/missing` });
    const errorEvent = JSON.stringify({ level: 'error', name: 'pnpm', code: 'ERR_PNPM_FETCH_404' });
    const mixed = diagnostics('pnpm.add', { stdout: `${warning}\n${errorEvent}` }, context)[0];
    if (!mixed) { throw new Error('expected diagnostic for pnpm error event'); }
    expect(mixed.output).toBe('ERR_PNPM_FETCH_404');
    expect(mixed).not.toHaveProperty('syscall');
    const warningOnly = diagnostics('pnpm.add', { stdout: warning }, context)[0];
    if (!warningOnly) { throw new Error('expected fallback diagnostic for pnpm warning'); }
    expect(warningOnly.output).toBe('No recognized pnpm error code');
    expect(warningOnly).not.toHaveProperty('pathCategory');
  });

  it('recognizes safe structural pnpm error codes without retaining surrounding text', async () => {
    const source = new NpmPackageSource({ registryUrl: 'https://registry.test/' });
    const diagnostics = (source as unknown as {
      packageManagerDiagnostics(operation: 'pnpm.add', error: unknown): Array<{ output: string }>;
    }).packageManagerDiagnostics.bind(source);

    for (const code of [
      'ERR_PNPM_OUTDATED_LOCKFILE',
      'ERR_PNPM_UNEXPECTED_STORE',
      'ERR_PNPM_NO_OFFLINE_TARBALL',
      'ERR_PNPM_PEER_DEP_ISSUES',
    ]) {
      const result = diagnostics('pnpm.add', {
        stderr: `${code}: failed with secret=do-not-retain`,
      });
      expect(result).toEqual([{ operation: 'pnpm.add', stream: 'stderr', output: code }]);
      expect(JSON.stringify(result)).not.toContain('do-not-retain');
    }
  });

  // case: S-054.26
  it('carries safe ENOENT classification from pnpm add while omitting the reported path', async () => {
    const { root } = await createInstallRoot();
    const binDirectory = path.join(root, 'bin');
    await fs.mkdir(binDirectory, { recursive: true });
    await fs.writeFile(path.join(binDirectory, 'pnpm'), [
      '#!/bin/sh',
      'if [ "$1" = "add" ]; then',
      `  printf '%s\\n' '{"level":"warn","name":"pnpm","code":"ERR_PNPM_FETCH_404"}'`,
      `  printf '%s\\n' "pnpm: ENOENT: no such file or directory, scandir '${root}/missing-store'"`,
      '  exit 1',
      'fi',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', `${binDirectory}:${process.env.PATH ?? ''}`);
    const source = new NpmPackageSource({ registryUrl: 'https://registry.test/' });
    let failure: unknown;
    try {
      await source.install({ id: '@kb-labs/test-adapter', version: '1.0.0', integrity: '', source: 'marketplace', primaryKind: 'adapter' }, root);
    } catch (error) { failure = error; }
    expect(failure).toMatchObject({
      code: 'INSTALL_FAILED',
      packageManagerStage: 'pnpm-add', packageManagerErrno: 'ENOENT', packageManagerSyscall: 'scandir', packageManagerPathCategory: 'project',
      details: { packageManagerDiagnostic: 'PNPM_OBSERVED_ERRNO_ENOENT\nPNPM_ENOENT_STDOUT_PLAIN_SCANDIR' },
    });
    expect(JSON.stringify(failure)).not.toContain(root);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('captures and redacts stdout when the package-manager repair fails during rollback', async () => {
    const { root } = await createInstallRoot();
    const binDirectory = path.join(root, 'bin');
    await fs.mkdir(binDirectory, { recursive: true });
    const pnpmShim = path.join(binDirectory, 'pnpm');
    await fs.writeFile(pnpmShim, [
      '#!/bin/sh',
      'if [ "$1" = "add" ]; then',
      '  mkdir -p node_modules/@kb-labs/test-adapter',
      '  printf "%s\\n" \'{"name":"@kb-labs/test-adapter","version":"1.0.0"}\' > node_modules/@kb-labs/test-adapter/package.json',
      '  exit 0',
      'fi',
      'printf "%s\\n" "ERR_PNPM_NO_OFFLINE_META: token=rollback-secret"',
      'exit 1',
      '',
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', `${binDirectory}:${process.env.PATH ?? ''}`);
    const source = new NpmPackageSource({ registryUrl: 'https://registry.test/' });
    const pkg = { id: '@kb-labs/test-adapter', version: '1.0.0', integrity: '', source: 'marketplace' as const, primaryKind: 'adapter' as const };
    await source.install(pkg, root);

    let failure: unknown;
    try { await source.rollbackInstall(pkg.id, root); } catch (error) { failure = error; }

    expect(failure).toMatchObject({
      code: 'INSTALL_FAILED',
      packageManagerDiagnostics: [{
        operation: 'pnpm.install-repair', stream: 'stdout', output: expect.stringContaining('ERR_PNPM_NO_OFFLINE_META'),
      }],
    });
    expect(JSON.stringify(failure)).not.toContain('rollback-secret');
    expect((failure as Error).message).not.toContain('ERR_PNPM_NO_OFFLINE_META');
    expect((failure as Error & { cause?: Error }).cause?.message).not.toContain('ERR_PNPM_NO_OFFLINE_META');
  });

  // case: S-054.26
  it.each([
    { mode: 'manifest', stage: 'post-add-manifest', errno: 'EISDIR', integrity: false },
    { mode: 'lockfile', stage: 'post-add-lockfile', errno: undefined, integrity: true },
    { mode: 'integrity', stage: 'post-add-integrity-check', errno: undefined, integrity: true },
  ] as const)('preserves safe post-add stage $stage when offline reconcile fails', async ({ mode, stage, errno, integrity }) => {
    const { root } = await createInstallRoot();
    const binDirectory = path.join(root, 'bin');
    await fs.mkdir(binDirectory, { recursive: true });
    const pnpmShim = path.join(binDirectory, 'pnpm');
    const script = [
      '#!/bin/sh',
      'if [ "$1" = "add" ]; then',
      '  mkdir -p node_modules/@kb-labs/test-adapter',
      '  if [ "$POST_ADD_FAILURE_MODE" = "manifest" ]; then mkdir -p node_modules/@kb-labs/test-adapter/package.json; else printf "%s\\n" \'{"name":"@kb-labs/test-adapter","version":"1.0.0"}\' > node_modules/@kb-labs/test-adapter/package.json; fi',
      '  if [ "$POST_ADD_FAILURE_MODE" = "lockfile" ]; then printf "%s\\n" "packages: [" > pnpm-lock.yaml; fi',
      '  if [ "$POST_ADD_FAILURE_MODE" = "integrity" ]; then printf "%s\\n" "lockfileVersion: \'9.0\'" "packages:" "  \'@kb-labs/test-adapter@1.0.0\':" "    resolution:" "      integrity: sha512-Y2Fubm90LW1vZGU=" > pnpm-lock.yaml; fi',
      '  exit 0',
      'fi',
      'printf "%s\\n" "ERR_PNPM_NO_OFFLINE_META: repair-secret https://user:password@registry.invalid/?token=secret" >&2',
      'exit 1',
      '',
    ].join('\n');
    await fs.writeFile(pnpmShim, script, { mode: 0o700 });
    vi.stubEnv('PATH', `${binDirectory}:${process.env.PATH ?? ''}`);
    vi.stubEnv('POST_ADD_FAILURE_MODE', mode);

    const tarball = Buffer.from('verified adapter archive');
    const expectedIntegrity = `sha512-${crypto.createHash('sha512').update(tarball).digest('base64')}`;
    if (integrity) { vi.stubGlobal('fetch', vi.fn(async () => new Response(tarball, { status: 200 }))); }
    const source = new NpmPackageSource({ registryUrl: 'https://registry.test/' });
    let failure: unknown;
    try {
      await source.install({
        id: '@kb-labs/test-adapter',
        version: '1.0.0',
        integrity: integrity ? expectedIntegrity : '',
        source: 'marketplace',
        primaryKind: 'adapter',
        ...(integrity ? { downloadUrl: 'https://registry.test/test-adapter.tgz' } : {}),
      }, root);
    } catch (error) { failure = error; }

    expect(failure).toMatchObject({
      code: 'INSTALL_FAILED',
      primaryFailureCode: mode === 'integrity' ? 'INTEGRITY_MISMATCH' : 'INSTALL_FAILED',
      recoveryFailureCode: 'PNPM_OFFLINE_RECONCILE_FAILED',
      packageManagerStage: stage,
      ...(errno ? { packageManagerErrno: errno } : {}),
      packageManagerDiagnostics: expect.arrayContaining([
        expect.objectContaining({ operation: 'pnpm.install-repair', output: 'ERR_PNPM_NO_OFFLINE_META' }),
      ]),
    });
    expect((failure as Error).message).not.toContain(root);
    expect(JSON.stringify(failure)).not.toContain('repair-secret');
    expect(JSON.stringify(failure)).not.toContain('registry.invalid');
    expect(JSON.stringify(failure)).not.toContain(root);
    await fs.rm(root, { recursive: true, force: true });
  });

  async function createInstallRoot(): Promise<{ root: string; home: string }> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-pnpm-install-'));
    const home = path.join(root, 'home');
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
      name: 'marketplace-fixture',
      version: '1.0.0',
      packageManager: 'pnpm@11.4.0',
    }));
    await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), [
      'minimumReleaseAge: 10080',
      'minimumReleaseAgeExclude: []',
      'overrides:',
      '  unrelated-package: 1.0.0',
      '',
    ].join('\n'));
    return { root, home };
  }

  async function isolatePnpmEnvironment(home: string, registryUrl: string, store: string): Promise<void> {
    const binDirectory = path.join(path.dirname(home), 'bin');
    const corepackHome = getCorepackHome();
    const pnpmManager = path.join(corepackHome, 'v1', 'pnpm', '11.4.0', 'bin', 'pnpm.cjs');
    await fs.mkdir(binDirectory, { recursive: true });
    await fs.access(pnpmManager);
    const pnpmShim = path.join(binDirectory, 'pnpm');
    await fs.writeFile(pnpmShim, `#!/bin/sh\nexec "${process.execPath}" "${pnpmManager}" "$@"\n`, { mode: 0o700 });
    vi.stubEnv('HOME', home);
    vi.stubEnv('PATH', `${binDirectory}:${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`);
    vi.stubEnv('npm_config_registry', registryUrl);
    vi.stubEnv('NPM_CONFIG_REGISTRY', registryUrl);
    vi.stubEnv('npm_config_store_dir', store);
  }

  function packument(packageId: string, kb: { manifest?: string; adapter?: unknown }, version = '1.0.0') {
    return new Response(JSON.stringify({
      name: packageId,
      'dist-tags': { latest: version },
      versions: { [version]: { name: packageId, version, kb, dist: {
        integrity: `sha512-${crypto.createHash('sha512').update('fixture').digest('base64')}`,
        tarball: `https://registry.test/${packageId}/-/${packageId}-${version}.tgz`,
      } } },
    }), { status: 200 });
  }

  it('resolves plugin kind from exact-version package manifest metadata', async () => {
    const fetch = vi.fn(async () => packument('@kb-labs/custom', { manifest: './dist/manifest.js' }));
    vi.stubGlobal('fetch', fetch);
    const source = new NpmPackageSource({ registryUrl: 'https://registry.test' });

    const result = await source.resolve('@kb-labs/custom@1.0.0');

    expect(result).toMatchObject({
      id: '@kb-labs/custom', version: '1.0.0', primaryKind: 'plugin',
      integrity: expect.stringMatching(/^sha512-/),
    });
    expect(fetch).toHaveBeenCalledWith('https://registry.test/@kb-labs%2Fcustom', { headers: {}, redirect: 'manual' });
  });

  it('classifies the shipped analytics-sqlite package using its published KB metadata', async () => {
    const packagePath = path.resolve(fileURLToPath(new URL('../../../../adapters/analytics-sqlite/package.json', import.meta.url)));
    const packageJson = JSON.parse(await fs.readFile(packagePath, 'utf8')) as {
      name: string; kb: { manifest?: string; adapter?: unknown };
    };
    vi.stubGlobal('fetch', vi.fn(async () => packument(packageJson.name, packageJson.kb)));
    const result = await new NpmPackageSource({ registryUrl: 'https://registry.test' })
      .resolve(packageJson.name);

    expect(result.primaryKind).toBe('adapter');
  });

  it('resolves adapter kind from exact-version package manifest metadata', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => packument('@kb-labs/adapters-file', { adapter: { manifest: './dist/manifest.js' } })));
    const result = await new NpmPackageSource({ registryUrl: 'https://registry.test' })
      .resolve('@kb-labs/adapters-file');
    expect(result).toMatchObject({ id: '@kb-labs/adapters-file', version: '1.0.0', primaryKind: 'adapter' });
  });

  it('resolves an unversioned registry request to an exact integrity pin from catalog metadata', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => packument('@kb-labs/catalog-pinned', { adapter: {} })));
    const result = await new NpmPackageSource({ registryUrl: 'https://registry.test' }).resolve('@kb-labs/catalog-pinned');

    expect(result).toMatchObject({
      id: '@kb-labs/catalog-pinned',
      version: '1.0.0',
      integrity: expect.stringMatching(/^sha512-/),
    });
  });

  it('fails with a typed error when exact-version metadata cannot classify the package', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => packument('@kb-labs/unknown', {})));
    await expect(new NpmPackageSource({ registryUrl: 'https://registry.test' }).resolve('@kb-labs/unknown@1.0.0'))
      .rejects.toMatchObject({ name: 'PackageMetadataError', code: 'UNKNOWN_ENTITY_KIND' });
  });

  // case: S-054.11
  it('writes the exact catalog pin to minimumReleaseAgeExclude without changing unrelated selectors', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-age-exclusions-'));
    try {
      const workspaceFile = path.join(root, 'pnpm-workspace.yaml');
      const original = [
        'minimumReleaseAge: 10080',
        'minimumReleaseAgeExclude:',
        '  - "@kb-labs/other@1.0.0"',
        '  - "@kb-labs/pinned@0.9.0"',
        '  - "@kb-labs/pinned@1.0.0"',
        'catalog:',
        '  typescript: 5.0.0',
        '',
      ].join('\n');
      await fs.writeFile(workspaceFile, original);

      await mergeMinimumReleaseAgeExclude(root, '@kb-labs/pinned', '2.0.0');
      const updated = await fs.readFile(workspaceFile, 'utf8');
      expect(updated).toContain('"@kb-labs/other@1.0.0"');
      expect(updated).toContain('"@kb-labs/pinned@0.9.0 || 1.0.0 || 2.0.0"');
      expect(updated).not.toContain('"@kb-labs/pinned@1.0.0"');
      expect(updated).toContain('catalog:\n  typescript: 5.0.0');

      await mergeMinimumReleaseAgeExclude(root, '@kb-labs/pinned', '2.0.0');
      expect(await fs.readFile(workspaceFile, 'utf8')).toBe(updated);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('does not write a freshness exclusion without an integrity pin', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-unpinned-age-'));
    try {
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 10080\n');
      const original = await fs.readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8');
      const fetch = vi.fn(async () => new Response(JSON.stringify({
        'dist-tags': { latest: '1.0.0' },
        versions: { '1.0.0': { kb: { adapter: {} } } },
      }), { status: 200 }));
      vi.stubGlobal('fetch', fetch);
      const resolved = await new NpmPackageSource({ registryUrl: 'https://registry.test' }).resolve('@kb-labs/unpinned');

      expect(resolved.integrity).toBe('');
      expect(await fs.readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8')).toBe(original);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-054.11
  it('resolves and installs a fresh exact catalog pin through pnpm', async () => {
    const { root, home } = await createInstallRoot();
    const registry = await createLocalRegistry(root);
    try {
      const packageId = '@kb-labs/fresh-adapter';
      await registry.publish(packageId);
      await isolatePnpmEnvironment(home, registry.url, path.join(root, 'pnpm-store'));

      const source = new NpmPackageSource({ registryUrl: registry.url });
      const resolved = await source.resolve(packageId);
      const installed = await source.install(resolved, root);
      const lock = await fs.readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8');
      const workspace = await fs.readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8');

      expect(resolved.integrity).toMatch(/^sha512-/);
      expect(installed).toMatchObject({ id: packageId, version: '1.0.0', integrity: resolved.integrity });
      expect(await fs.stat(installed.packageRoot)).toBeTruthy();
      expect(lock).toContain(`'${packageId}@1.0.0':`);
      expect(lock).toContain(resolved.integrity);
      expect(workspace).toContain(`"${packageId}@1.0.0"`);
      expect(workspace).toContain('unrelated-package: 1.0.0');
      await source.commitInstall(packageId, root);
    } finally {
      await registry.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-054.11
  it('keeps ordinary platform adapter install, update, and repair on the trusted install-owned pnpm store', async () => {
    const { root: fixtureRoot, home } = await createInstallRoot();
    const registry = await createLocalRegistry(fixtureRoot);
    const installRoot = path.join(fixtureRoot, 'platform');
    const versionRoot = path.join(installRoot, 'versions', 'v1');
    const platformRoot = path.join(installRoot, 'current');
    const packageId = '@kb-labs/store-contract-adapter';
    try {
      await fs.mkdir(path.join(versionRoot, '.kb', 'v2'), { recursive: true });
      await fs.copyFile(path.join(fixtureRoot, 'package.json'), path.join(versionRoot, 'package.json'));
      await fs.copyFile(path.join(fixtureRoot, 'pnpm-workspace.yaml'), path.join(versionRoot, 'pnpm-workspace.yaml'));
      await fs.copyFile(
        new URL('../../../../tools/kb-create/v2/contracts/platform-layout.json', import.meta.url),
        path.join(versionRoot, '.kb', 'v2', 'platform-layout.json'),
      );
      await fs.mkdir(path.join(installRoot, 'state'), { recursive: true });
      await fs.symlink(path.relative(installRoot, versionRoot), platformRoot, 'dir');
      await registry.publish(packageId, { version: '1.0.0' });
      await registry.publish(packageId, { version: '1.1.0' });
      const foreignStore = path.join(fixtureRoot, 'foreign-pnpm-store');
      await isolatePnpmEnvironment(home, registry.url, foreignStore);
      vi.stubEnv('PNPM_STORE_DIR', path.join(fixtureRoot, 'another-foreign-store'));

      const source = new NpmPackageSource({ registryUrl: registry.url, platformRoot });
      const initial = await source.install(await source.resolve(`${packageId}@1.0.0`), platformRoot);
      await source.commitInstall(packageId, platformRoot);
      expect(JSON.parse(await fs.readFile(path.join(initial.packageRoot, 'package.json'), 'utf8')).version).toBe('1.0.0');

      const updated = await source.install(await source.resolve(`${packageId}@1.1.0`), platformRoot);
      expect(JSON.parse(await fs.readFile(path.join(updated.packageRoot, 'package.json'), 'utf8')).version).toBe('1.1.0');
      await source.rollbackInstall(packageId, platformRoot);
      expect(JSON.parse(await fs.readFile(path.join(platformRoot, 'node_modules', ...packageId.split('/'), 'package.json'), 'utf8')).version).toBe('1.0.0');

      const modules = await fs.readFile(path.join(platformRoot, 'node_modules', '.modules.yaml'), 'utf8');
      const managedStore = path.join(installRoot, 'state', 'package-manager', 'pnpm-store', 'v11');
      const modulesMetadata = JSON.parse(modules) as { storeDir?: string };
      expect(modulesMetadata.storeDir).toBe(managedStore);
      expect(modulesMetadata.storeDir).not.toContain(foreignStore);
      await source.remove(packageId, platformRoot);
      await expect(fs.access(path.join(platformRoot, 'node_modules', ...packageId.split('/')))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await registry.close();
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it.each([
    { name: 'development workspace with its checked-in layout', checkedInLayout: true },
    { name: 'container platform root without an installer layout', checkedInLayout: false },
  ])('preserves the existing pnpm store for an unversioned $name', async ({ checkedInLayout }) => {
    const { root, home } = await createInstallRoot();
    const registry = await createLocalRegistry(root);
    const packageId = '@kb-labs/unversioned-store-adapter';
    try {
      if (checkedInLayout) {
        const layoutPath = path.join(root, 'tools', 'kb-create', 'v2', 'contracts', 'platform-layout.json');
        await fs.mkdir(path.dirname(layoutPath), { recursive: true });
        await fs.copyFile(new URL('../../../../tools/kb-create/v2/contracts/platform-layout.json', import.meta.url), layoutPath);
      }
      await registry.publish(packageId);
      const currentStore = path.join(home, 'pnpm-store');
      await isolatePnpmEnvironment(home, registry.url, currentStore);
      vi.stubEnv('PNPM_STORE_DIR', currentStore);

      const source = new NpmPackageSource({ registryUrl: registry.url, platformRoot: root });
      const resolved = await source.resolve(packageId);
      const installed = await source.install(resolved, root);
      const modules = JSON.parse(await fs.readFile(path.join(root, 'node_modules', '.modules.yaml'), 'utf8')) as { storeDir?: string };
      const pnpmScript = path.join(hostCorepackHome, 'v1', 'pnpm', '11.4.0', 'bin', 'pnpm.cjs');
      const currentPnpmStore = execFileSync(process.execPath, [pnpmScript, 'store', 'path'], { cwd: root, encoding: 'utf8' }).trim();

      expect(installed.version).toBe('1.0.0');
      expect(modules.storeDir).toBe(currentPnpmStore);
      expect(modules.storeDir).not.toContain(path.join(root, 'state', 'package-manager'));
      await source.commitInstall(packageId, root);
    } finally {
      await registry.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-220.11
  it('restores the exact package-manager files and installed graph after marketplace validation fails', async () => {
    const { root, home } = await createInstallRoot();
    const registry = await createLocalRegistry(root);
    try {
      const packageId = '@kb-labs/rollback-adapter';
      await registry.publish(packageId);
      await isolatePnpmEnvironment(home, registry.url, path.join(root, 'pnpm-store'));
      const sealedPackage = '@kb-labs/sealed-runtime';
      const sealedDigest = 'sealed-runtime-digest';
      const receiptPath = path.join(root, '.kb', 'v2', 'receipt.json');
      await fs.mkdir(path.dirname(receiptPath), { recursive: true });
      const cacheRoot = path.join(root, 'pnpm-store', 'sealed-cache');
      await fs.mkdir(cacheRoot, { recursive: true });
      await fs.symlink(cacheRoot, path.join(root, '.kb', 'v2', 'cache'), 'dir');
      const canonicalCacheRoot = await fs.realpath(cacheRoot);
      const receipt = JSON.stringify({ plan: { artifacts: [
        { package: sealedPackage, sha256: sealedDigest, tarball: 'registry/sealed-runtime.tgz', kind: 'sdk' },
      ] } }) + '\n';
      await fs.writeFile(receiptPath, receipt);
      const workspacePath = path.join(root, 'pnpm-workspace.yaml');
      const workspace = (await fs.readFile(workspacePath, 'utf8')).replace(
        'overrides:\n  unrelated-package: 1.0.0',
        `overrides:\n  "${sealedPackage}": "file:${path.join(canonicalCacheRoot, 'packages', `${sealedDigest}.tgz`).replaceAll('\\', '/')}"\n  unrelated-package: 1.0.0`,
      );
      await fs.writeFile(workspacePath, workspace);
      const sealedInstalledPackage = path.join(root, 'node_modules', ...sealedPackage.split('/'), 'package.json');
      await fs.mkdir(path.dirname(sealedInstalledPackage), { recursive: true });
      await fs.writeFile(sealedInstalledPackage, JSON.stringify({ name: sealedPackage, version: '2.120.1' }) + '\n');
      const packageJsonBefore = await fs.readFile(path.join(root, 'package.json'));
      const workspaceBefore = await fs.readFile(workspacePath);
      const sealedPackageBefore = await fs.readFile(sealedInstalledPackage);
      const source = new NpmPackageSource({ registryUrl: registry.url });
      const resolved = await source.resolve(packageId);
      const installed = await source.install(resolved, root);

      await source.rollbackInstall(packageId, root);

      expect(await fs.readFile(path.join(root, 'package.json'))).toEqual(packageJsonBefore);
      expect(await fs.readFile(workspacePath)).toEqual(workspaceBefore);
      expect(await fs.readFile(receiptPath, 'utf8')).toBe(receipt);
      expect(await fs.readFile(sealedInstalledPackage)).toEqual(sealedPackageBefore);
      await expect(fs.access(path.join(root, 'pnpm-lock.yaml'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(installed.packageRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await registry.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-220.1
  it('leaves a fresh package without an integrity pin under minimumReleaseAge', async () => {
    const { root, home } = await createInstallRoot();
    const registry = await createLocalRegistry(root);
    try {
      const packageId = '@kb-labs/unpinned-adapter';
      await registry.publish(packageId, { includeIntegrity: false });
      await isolatePnpmEnvironment(home, registry.url, path.join(root, 'pnpm-store'));

      const source = new NpmPackageSource({ registryUrl: registry.url });
      const resolved = await source.resolve(packageId);
      await expect(source.install(resolved, root)).rejects.toMatchObject({ code: 'RELEASE_TOO_FRESH' });

      expect(resolved.integrity).toBe('');
      expect(await fs.readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8')).not.toContain(packageId);
      await expect(fs.stat(path.join(root, 'node_modules', packageId))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await registry.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-220.5
  it('keeps a fresh transitive dependency age-gated when the exact direct package is pinned', async () => {
    const { root, home } = await createInstallRoot();
    const registry = await createLocalRegistry(root);
    try {
      const packageId = '@kb-labs/pinned-adapter';
      const dependencyId = '@kb-labs/fresh-dependency';
      await registry.publish(dependencyId);
      await registry.publish(packageId, { dependencies: { [dependencyId]: '1.0.0' } });
      await isolatePnpmEnvironment(home, registry.url, path.join(root, 'pnpm-store'));

      const source = new NpmPackageSource({ registryUrl: registry.url });
      const resolved = await source.resolve(`${packageId}@1.0.0`);
      const packageBefore = await fs.readFile(path.join(root, 'package.json'));
      const workspaceBefore = await fs.readFile(path.join(root, 'pnpm-workspace.yaml'));
      await expect(source.install(resolved, root)).rejects.toMatchObject({ code: 'RELEASE_TOO_FRESH' });

      expect(await fs.readFile(path.join(root, 'package.json'))).toEqual(packageBefore);
      expect(await fs.readFile(path.join(root, 'pnpm-workspace.yaml'))).toEqual(workspaceBefore);
      await expect(fs.access(path.join(root, 'pnpm-lock.yaml'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.join(root, 'node_modules', packageId))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.join(root, 'node_modules', dependencyId))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await registry.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-220.4
  it('refuses a local registry tarball whose integrity differs from its exact catalog pin', async () => {
    const { root, home } = await createInstallRoot();
    const registry = await createLocalRegistry(root);
    try {
      const packageId = '@kb-labs/mismatched-adapter';
      await registry.publish(packageId, { integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}` });
      await isolatePnpmEnvironment(home, registry.url, path.join(root, 'pnpm-store'));
      const source = new NpmPackageSource({ registryUrl: registry.url });
      const resolved = await source.resolve(`${packageId}@1.0.0`);
      const lockPath = path.join(root, 'pnpm-lock.yaml');

      await expect(source.install(resolved, root)).rejects.toMatchObject({ code: 'INTEGRITY_MISMATCH' });
      await expect(fs.access(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.join(root, 'node_modules', packageId))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await registry.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-220.10
  it('restores exact package-manager state after a real pnpm install fails post-install integrity verification', async () => {
    const { root, home } = await createInstallRoot();
    const registry = await createLocalRegistry(root);
    try {
      const unrelatedId = '@kb-labs/preexisting-adapter';
      const packageId = '@kb-labs/postinstall-mismatch';
      await registry.publish(unrelatedId);
      await registry.publish(packageId);
      const corepackHome = getCorepackHome();
      const pnpmManager = path.join(corepackHome, 'v1', 'pnpm', '11.4.0', 'bin', 'pnpm.cjs');
      await isolatePnpmEnvironment(home, registry.url, path.join(root, 'pnpm-store'));
      const source = new NpmPackageSource({ registryUrl: registry.url });
      const unrelated = await source.resolve(unrelatedId);
      await source.install(unrelated, root);

      const statePaths = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']
        .map(file => path.join(root, file));
      const before = await Promise.all(statePaths.map(file => fs.readFile(file)));
      const corruptLockPath = path.join(root, 'corrupt-lock.mjs');
      await fs.writeFile(corruptLockPath, [
        "import * as fs from 'node:fs';",
        "const [root, packageId] = process.argv.slice(2);",
        "const lockPath = `${root}/pnpm-lock.yaml`;",
        "const source = fs.readFileSync(lockPath, 'utf8');",
        "const packages = source.indexOf('\\npackages:');",
        "const start = source.indexOf(`${packageId}@1.0.0`, packages);",
        "const integrity = source.indexOf('integrity: ', start);",
        "const tokenStart = integrity + 'integrity: '.length;",
        "const tokenEnd = source.indexOf(',', tokenStart);",
        "if (packages < 0 || start < 0 || integrity < 0 || tokenEnd < 0) process.exit(3);",
        "fs.writeFileSync(lockPath, source.slice(0, tokenStart) + 'sha512-' + Buffer.alloc(64, 2).toString('base64') + source.slice(tokenEnd));",
      ].join('\n'));
      const pnpmShim = path.join(path.dirname(home), 'bin', 'pnpm');
      await fs.writeFile(pnpmShim, [
        '#!/bin/sh',
        `"${process.execPath}" "${pnpmManager}" "$@"`,
        'status=$?',
        `if [ "$1" = "add" ] && [ "$status" -eq 0 ]; then "${process.execPath}" "${corruptLockPath}" "${root}" "${packageId}" || exit $?; fi`,
        'exit "$status"',
        '',
      ].join('\n'), { mode: 0o700 });
      const resolved = await source.resolve(packageId);
      await expect(source.install(resolved, root)).rejects.toMatchObject({ code: 'INTEGRITY_MISMATCH' });
      await expect(fs.stat(path.join(root, 'node_modules', packageId))).rejects.toMatchObject({ code: 'ENOENT' });
      const after = await Promise.all(statePaths.map(file => fs.readFile(file)));
      for (let index = 0; index < before.length; index += 1) {
        expect(after[index]).toEqual(before[index]);
      }
      const restoredUnrelated = await import(pathToFileURL(path.join(root, 'node_modules', unrelatedId, 'manifest.mjs')).href);
      expect(restoredUnrelated.manifest.id).toBe(unrelatedId);
    } finally {
      await registry.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('validates every sealed artifact from the receipt when root dependencies contain no file specs', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-pnpm-overrides-'));
    let cacheRoot = '';
    try {
      await fs.mkdir(path.join(root, '.kb', 'v2'), { recursive: true });
      cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-shared-cache-'));
      await fs.symlink(cacheRoot, path.join(root, '.kb', 'v2', 'cache'), 'dir');
      const canonicalCacheRoot = await fs.realpath(cacheRoot);
      await fs.writeFile(path.join(root, '.kb', 'v2', 'receipt.json'), JSON.stringify({
        id: 'sealed-platform',
        plan: { artifacts: [
          { id: 'workflow', package: '@kb-labs/workflow-daemon', sha256: 'abc123', tarball: 'registry/workflow.tgz' },
          { id: 'gateway', package: '@kb-labs/gateway-app', sha256: 'def456', tarball: 'registry/gateway.tgz' },
          { id: 'binary-tool', kind: 'binary', package: 'tool', sha256: 'xyz', tarball: 'registry/tool.tgz' },
        ] },
      }));
      const packageFile = path.join(root, 'package.json');
      await fs.writeFile(packageFile, JSON.stringify({
        name: 'kb-platform',
        dependencies: {},
      }));
      const workspaceFile = path.join(root, 'pnpm-workspace.yaml');
      const original = 'allowBuilds:\n  esbuild: true\noverrides:\n  lodash: 4.17.21\n';
      await fs.writeFile(workspaceFile, original);

      const error = await assertSealedPlatformOverrides(root, '@kb-labs/adapters-s3', '2.120.1')
        .catch(value => value as PlatformArtifactPinsError);

      expect(error).toMatchObject({
        name: 'PlatformArtifactPinsError',
        code: 'KB_MARKETPLACE_PLATFORM_ARTIFACT_PINS_MISSING',
        message: "The installed platform is missing kb-create's sealed artifact overrides. No package was installed.",
        hint: `Run "kb-create update --platform-root ${JSON.stringify(root)}" and retry "kb marketplace install @kb-labs/adapters-s3@2.120.1 --scope platform".`,
      });
      expect(await fs.readFile(workspaceFile, 'utf8')).toBe(original);
      expect(JSON.parse(await fs.readFile(packageFile, 'utf8')).dependencies).toEqual({});
      await fs.writeFile(workspaceFile, [
        'overrides:',
        `  "@kb-labs/workflow-daemon": file:${path.join(canonicalCacheRoot, 'packages', 'abc123.tgz').replaceAll('\\', '/')}`,
        `  "@kb-labs/gateway-app": file:${path.join(canonicalCacheRoot, 'packages', 'def456.tgz').replaceAll('\\', '/')}`,
        '',
      ].join('\n'));
      await expect(assertSealedPlatformOverrides(root, '@kb-labs/adapters-s3', '2.120.1'))
        .resolves.toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      if (cacheRoot) { await fs.rm(cacheRoot, { recursive: true, force: true }); }
    }
  });

  it('does not pass pin validation when the installed receipt has no sealed artifact set', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-empty-receipt-'));
    try {
      await fs.mkdir(path.join(root, '.kb', 'v2'), { recursive: true });
      await fs.writeFile(path.join(root, '.kb', 'v2', 'receipt.json'), JSON.stringify({ plan: { artifacts: [] } }));
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'kb-platform', dependencies: {} }));
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), 'overrides:\n  lodash: 4.17.21\n');

      await expect(assertSealedPlatformOverrides(root, '@kb-labs/adapters-s3', '2.120.1'))
        .rejects.toMatchObject({ code: 'KB_MARKETPLACE_PLATFORM_ARTIFACT_PINS_MISSING' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('uses a typed missing-package error for registry 404', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
    const error = await new NpmPackageSource({ registryUrl: 'https://registry.test' })
      .resolve('@kb-labs/missing@1.0.0').catch(value => value as PackageMetadataError);
    expect(error).toMatchObject({ code: 'PACKAGE_NOT_FOUND', packageId: '@kb-labs/missing' });
  });

  // case: S-023.23
  it('installs from the verified file:// cached tarball during online bootstrap when preferCachedArchive is true', async () => {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-prefer-cache-'));
    const registry = await createLocalRegistry(fixtureRoot);
    const { root: temporaryRoot, home } = await createInstallRoot();
    const root = await fs.realpath(temporaryRoot);
    const artifactCacheRoot = path.join(home, 'store', 'artifacts');
    const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-sealed-cache-'));
    const packageId = '@kb-labs/prefer-cached-adapter';
    let registryClosed = false;
    try {
      await registry.publish(packageId);
      const source = new NpmPackageSource({ registryUrl: registry.url, artifactCacheRoot });
      const resolved = await source.resolve(`${packageId}@1.0.0`);
      const archive = await fs.readFile(path.join(fixtureRoot, 'publish', `${packageId.replaceAll('/', '__')}-1.0.0.tgz`));
      const sha256 = crypto.createHash('sha256').update(archive).digest('hex');
      await source.verifyArtifact(resolved, sha256);

      // Simulate an upstream registry that no longer hosts the original bytes.
      await registry.close();
      registryClosed = true;

      const sealedArchive = Buffer.from('local sealed platform artifact');
      const sealedSHA256 = crypto.createHash('sha256').update(sealedArchive).digest('hex');
      const sealedDir = path.join(cacheRoot, 'packages');
      await fs.mkdir(sealedDir, { recursive: true });
      await fs.writeFile(path.join(sealedDir, `${sealedSHA256}.tgz`), sealedArchive);
      await fs.mkdir(path.join(root, '.kb', 'v2'), { recursive: true });
      await fs.symlink(cacheRoot, path.join(root, '.kb', 'v2', 'cache'), 'dir');
      const canonicalArchive = path.join(await fs.realpath(cacheRoot), 'packages', `${sealedSHA256}.tgz`);
      await fs.appendFile(path.join(root, 'pnpm-workspace.yaml'), `  "@kb-labs/platform-core": file:${canonicalArchive}\n`);

      const corepackHome = getCorepackHome();
      const pnpmScript = path.join(corepackHome, 'v1', 'pnpm', '11.4.0', 'bin', 'pnpm.cjs');
      const wrapper = path.join(home, 'pnpm-capture.cjs');
      const invocation = path.join(home, 'pnpm-invocation.json');
      await fs.writeFile(wrapper, [
        "const fs = require('node:fs');",
        "const { spawnSync } = require('node:child_process');",
        `fs.writeFileSync(${JSON.stringify(invocation)}, JSON.stringify(process.argv.slice(2)));`,
        `const result = spawnSync(process.execPath, [${JSON.stringify(pnpmScript)}, ...process.argv.slice(2)], { stdio: 'inherit' });`,
        'process.exit(result.status ?? 1);',
      ].join('\n'));
      const storeDir = path.join(home, 'pnpm-store');
      await isolatePnpmEnvironment(home, registry.url, storeDir);

      const installed = await source.install(resolved, root, {
        bootstrap: {
          sha256,
          preferCachedArchive: true,
          platformRuntimeCacheRoot: path.join(root, '.kb', 'v2', 'cache'),
          sealedArtifacts: [{ package: '@kb-labs/platform-core', version: '2.120.1', sha256: sealedSHA256 }],
          platformRuntimeArtifacts: [],
          pnpm: {
            node: process.execPath,
            script: wrapper,
            corepackHome,
            offline: false,
            cacheDir: path.join(home, 'pnpm-cache'),
            storeDir,
          },
        },
      });

      const recordedArgs = JSON.parse(await fs.readFile(invocation, 'utf8')) as string[];
      expect(recordedArgs[0]).toBe('add');
      expect(recordedArgs[1]).toMatch(/^file:.*\.tgz$/);
      expect(recordedArgs).not.toContain('--offline');
      expect(installed.artifactSha256).toBe(sha256);
      expect(installed.integrity).toBe(resolved.integrity);
    } finally {
      if (!registryClosed) { await registry.close(); }
      await fs.rm(fixtureRoot, { recursive: true, force: true });
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(cacheRoot, { recursive: true, force: true });
    }
  });

  // case: S-198.8
  it('detects versioned corepack pnpm.cjs scripts under installRoot/state/package-manager sorted descending', async () => {
    const installRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-corepack-fallback-'));
    try {
      const versionRoot = path.join(installRoot, 'versions', '2.0.0');
      const v9Script = path.join(installRoot, 'state', 'package-manager', 'corepack', 'v1', 'pnpm', '9.15.0', 'bin', 'pnpm.cjs');
      const v11Script = path.join(installRoot, 'state', 'package-manager', 'corepack', 'v1', 'pnpm', '11.4.0', 'bin', 'pnpm.cjs');
      await fs.mkdir(versionRoot, { recursive: true });
      await fs.symlink(versionRoot, path.join(installRoot, 'current'));
      await fs.mkdir(path.dirname(v9Script), { recursive: true });
      await fs.mkdir(path.dirname(v11Script), { recursive: true });
      await fs.writeFile(path.join(installRoot, 'state', 'layout.json'), '{}');
      await fs.writeFile(v9Script, 'module.exports = {};');
      await fs.writeFile(v11Script, 'module.exports = {};');

      const candidates = await resolveFallbackPnpmCandidates(versionRoot, versionRoot);
      const scriptCandidates = candidates.filter(c => c.command === process.execPath && c.argsPrefix.length === 1);
      const realV11 = await fs.realpath(v11Script);
      const realV9 = await fs.realpath(v9Script);
      expect(scriptCandidates.map(c => c.argsPrefix[0])).toEqual([realV11, realV9]);
    } finally {
      await fs.rm(installRoot, { recursive: true, force: true });
    }
  });
});
