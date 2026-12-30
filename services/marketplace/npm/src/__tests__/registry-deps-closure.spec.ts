import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { create as createTarball } from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { RegistryPackageError, RegistryPackageSource } from '../registry-source.js';
import { bootstrapPnpmEnv, ensureOfflineBootstrapWorkspacePolicy, materializePackageRuntimeDependencies, preMaterializeRuntimeTarball } from '../npm-source.js';
import { parseDocument } from 'yaml';

interface FixturePackage {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  files: Record<string, string>;
}

interface BuiltTarball {
  bytes: Buffer;
  shasum: string;
  integrity: string;
}

const tempRoots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => { resolve(); });
        }),
    ),
  );
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function buildTarball(pkg: FixturePackage): Promise<BuiltTarball> {
  const work = await makeTempDir('kb-reg-deps-tar-');
  const packageDir = path.join(work, 'package');
  await fs.mkdir(packageDir, { recursive: true });
  await fs.writeFile(
    path.join(packageDir, 'package.json'),
    JSON.stringify({
      name: pkg.name,
      version: pkg.version,
      type: 'module',
      main: './index.mjs',
      exports: { '.': './index.mjs', './package.json': './package.json' },
      ...(pkg.dependencies ? { dependencies: pkg.dependencies } : {}),
      ...(pkg.scripts ? { scripts: pkg.scripts } : {}),
    }),
    'utf8',
  );
  for (const [rel, content] of Object.entries(pkg.files)) {
    const dest = path.join(packageDir, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, content, 'utf8');
  }
  const tarPath = path.join(work, 'pkg.tgz');
  await createTarball({ gzip: true, cwd: work, file: tarPath }, ['package']);
  const bytes = await fs.readFile(tarPath);
  return {
    bytes,
    shasum: createHash('sha1').update(bytes).digest('hex'),
    integrity: `sha256-${createHash('sha256').update(bytes).digest('base64')}`,
  };
}

async function startNpmFixtureRegistry(
  packages: Record<string, { version: string; dependencies?: Record<string, string>; tarball: BuiltTarball }>,
): Promise<string> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const decoded = decodeURIComponent(url.pathname);
    if (decoded.endsWith('.tgz')) {
      const name = decoded.slice('/tarballs/'.length, -'.tgz'.length);
      const entry = packages[name];
      if (!entry) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(entry.tarball.bytes);
      return;
    }
    const name = decoded.slice(1);
    const entry = packages[name];
    if (!entry) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      res.writeHead(500);
      res.end();
      return;
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      name,
      'dist-tags': { latest: entry.version },
      versions: {
        [entry.version]: {
          name,
          version: entry.version,
          type: 'module',
          main: './index.mjs',
          exports: { '.': './index.mjs', './package.json': './package.json' },
          ...(entry.dependencies ? { dependencies: entry.dependencies } : {}),
          dist: {
            shasum: entry.tarball.shasum,
            integrity: entry.tarball.integrity,
            tarball: `${baseUrl}/tarballs/${encodeURIComponent(name)}.tgz`,
          },
        },
      },
    }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const addr = server.address();
  if (!addr || typeof addr === 'string') { throw new Error('Expected TCP address'); }
  return `http://127.0.0.1:${addr.port}`;
}

async function startKbRegistryServer(tarballs: Record<string, Buffer>): Promise<string> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const bytes = tarballs[url.pathname];
    if (!bytes) {
      res.writeHead(404);
      res.end('missing');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(bytes);
  });
  servers.push(server);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const addr = server.address();
  if (!addr || typeof addr === 'string') { throw new Error('Expected TCP address'); }
  return `http://127.0.0.1:${addr.port}`;
}

describe('RegistryPackageSource runtime dependency closure', () => {
  // case: S-311.2
  it('materializes missing transitive production dependencies without mutating root package.json, duplicating root deps, or running postinstall scripts', async () => {
    const markerDir = await makeTempDir('kb-reg-deps-marker-');
    const markerFile = path.join(markerDir, 'postinstall-ran.txt');

    const leaf = await buildTarball({
      name: 'dep-leaf',
      version: '1.2.3',
      files: { 'index.mjs': 'export const leafValue = "leaf-1.2.3";\n' },
    });
    const mid = await buildTarball({
      name: 'dep-mid',
      version: '1.0.0',
      dependencies: { 'dep-leaf': '^1.0.0' },
      files: { 'index.mjs': 'import { leafValue } from "dep-leaf";\nexport const midValue = `mid(${leafValue})`;\n' },
    });
    const evilScript = await buildTarball({
      name: 'dep-evil-script',
      version: '1.0.0',
      scripts: {
        postinstall: `node -e "require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'pwned')"`,
      },
      files: { 'index.mjs': 'export const scriptPkg = "safe";\n' },
    });

    const npmUrl = await startNpmFixtureRegistry({
      'dep-leaf': { version: '1.2.3', tarball: leaf },
      'dep-mid': { version: '1.0.0', dependencies: { 'dep-leaf': '^1.0.0' }, tarball: mid },
      'dep-evil-script': { version: '1.0.0', tarball: evilScript },
    });

    const plugin = await buildTarball({
      name: '@kb-labs/test-release-plugin',
      version: '1.0.0',
      dependencies: {
        'dep-mid': '^1.0.0',
        'dep-evil-script': '^1.0.0',
        '@kb-labs/already-in-root': '^1.0.0',
      },
      files: {
        'index.mjs': [
          'import { midValue } from "dep-mid";',
          'import { scriptPkg } from "dep-evil-script";',
          'import { rootValue } from "@kb-labs/already-in-root";',
          'export const summary = `${midValue}|${scriptPkg}|${rootValue}`;',
          '',
        ].join('\n'),
      },
    });

    const kbRegistryUrl = await startKbRegistryServer({
      '/plugin.tgz': plugin.bytes,
    });

    const installRoot = await makeTempDir('kb-reg-install-root-');
    const rootDepDir = path.join(installRoot, 'node_modules', '@kb-labs', 'already-in-root');
    await fs.mkdir(rootDepDir, { recursive: true });
    await fs.writeFile(
      path.join(rootDepDir, 'package.json'),
      JSON.stringify({ name: '@kb-labs/already-in-root', version: '1.0.0', type: 'module', main: './index.mjs' }),
    );
    await fs.writeFile(path.join(rootDepDir, 'index.mjs'), 'export const rootValue = "from-root";\n');

    const source = new RegistryPackageSource({
      registryUrl: kbRegistryUrl,
      dependencyRegistryUrl: npmUrl,
      signingPublicKey: 'test-public-key',
    });
    expect(source.withShareToken('share-tok').dependencyRegistryUrl).toBe(npmUrl);

    const installed = await source.install(
      {
        id: '@kb-labs/test-release-plugin',
        version: '1.0.0',
        integrity: plugin.integrity,
        source: 'marketplace',
        downloadUrl: `${kbRegistryUrl}/plugin.tgz`,
      },
      installRoot,
    );

    // Root package.json must never be created or mutated.
    await expect(fs.access(path.join(installRoot, 'package.json'))).rejects.toThrow();
    // Already-satisfied root dependency must not be duplicated under packageRoot/node_modules.
    await expect(fs.access(path.join(installed.packageRoot, 'node_modules', '@kb-labs', 'already-in-root'))).rejects.toThrow();
    // Lifecycle postinstall script must never have executed.
    await expect(fs.access(markerFile)).rejects.toThrow();
    // Runtime import must resolve transitive dep-mid -> dep-leaf, dep-evil-script, and root dep cleanly.
    const mod = (await import(pathToFileURL(path.join(installed.packageRoot, 'index.mjs')).href)) as { summary: string };
    expect(mod.summary).toBe('mid(leaf-1.2.3)|safe|from-root');
  });

  // case: S-311.3
  it('fails closed with DEPENDENCY_RESOLUTION_FAILED on 404 dependency and rolls back fresh and upgraded installs', async () => {
    const npmUrl = await startNpmFixtureRegistry({});
    const plugin = await buildTarball({
      name: '@kb-labs/broken-plugin',
      version: '2.0.0',
      dependencies: { 'definitely-missing-pkg-xyz': '^1.0.0' },
      files: { 'index.mjs': 'export const ok = false;\n' },
    });
    const kbRegistryUrl = await startKbRegistryServer({ '/broken.tgz': plugin.bytes });
    const source = new RegistryPackageSource({
      registryUrl: kbRegistryUrl,
      dependencyRegistryUrl: npmUrl,
      signingPublicKey: 'test-public-key',
    });

    // Fresh install leaves no directory behind.
    const freshRoot = await makeTempDir('kb-reg-404-fresh-');
    await expect(
      source.install(
        {
          id: '@kb-labs/broken-plugin',
          version: '2.0.0',
          integrity: plugin.integrity,
          source: 'marketplace',
          downloadUrl: `${kbRegistryUrl}/broken.tgz`,
        },
        freshRoot,
      ),
    ).rejects.toMatchObject({ name: 'RegistryPackageError', code: 'DEPENDENCY_RESOLUTION_FAILED' });
    await expect(fs.access(path.join(freshRoot, 'node_modules', '@kb-labs', 'broken-plugin'))).rejects.toThrow();

    // Upgrade restores previous version intact.
    const upgradeRoot = await makeTempDir('kb-reg-404-upgrade-');
    const prevDir = path.join(upgradeRoot, 'node_modules', '@kb-labs', 'broken-plugin');
    await fs.mkdir(prevDir, { recursive: true });
    await fs.writeFile(path.join(prevDir, 'package.json'), JSON.stringify({ name: '@kb-labs/broken-plugin', version: '1.0.0' }));
    await expect(
      source.install(
        {
          id: '@kb-labs/broken-plugin',
          version: '2.0.0',
          integrity: plugin.integrity,
          source: 'marketplace',
          downloadUrl: `${kbRegistryUrl}/broken.tgz`,
        },
        upgradeRoot,
      ),
    ).rejects.toBeInstanceOf(RegistryPackageError);
    const restored = JSON.parse(await fs.readFile(path.join(prevDir, 'package.json'), 'utf8')) as { version: string };
    expect(restored.version).toBe('1.0.0');
  });

  // case: S-311.2
  it('retains previously-local dependencies when upgrading from [dep-a] to [dep-a, dep-b]', async () => {
    const depA = await buildTarball({
      name: 'dep-a',
      version: '1.0.0',
      files: { 'index.mjs': 'export const a = "A-1.0.0";\n' },
    });
    const depB = await buildTarball({
      name: 'dep-b',
      version: '1.0.0',
      files: { 'index.mjs': 'export const b = "B-1.0.0";\n' },
    });
    const npmUrl = await startNpmFixtureRegistry({
      'dep-a': { version: '1.0.0', tarball: depA },
      'dep-b': { version: '1.0.0', tarball: depB },
    });
    const v1 = await buildTarball({
      name: '@kb-labs/upgrade-plugin',
      version: '1.0.0',
      dependencies: { 'dep-a': '^1.0.0' },
      files: { 'index.mjs': 'import { a } from "dep-a";\nexport const out = a;\n' },
    });
    const v2 = await buildTarball({
      name: '@kb-labs/upgrade-plugin',
      version: '2.0.0',
      dependencies: { 'dep-a': '^1.0.0', 'dep-b': '^1.0.0' },
      files: { 'index.mjs': 'import { a } from "dep-a";\nimport { b } from "dep-b";\nexport const out = `${a}+${b}`;\n' },
    });
    const kbRegistryUrl = await startKbRegistryServer({ '/v1.tgz': v1.bytes, '/v2.tgz': v2.bytes });
    const installRoot = await makeTempDir('kb-reg-upgrade-closure-');
    const source = new RegistryPackageSource({
      registryUrl: kbRegistryUrl,
      dependencyRegistryUrl: npmUrl,
      signingPublicKey: 'test-public-key',
    });

    await source.install({
      id: '@kb-labs/upgrade-plugin',
      version: '1.0.0',
      integrity: v1.integrity,
      source: 'marketplace',
      downloadUrl: `${kbRegistryUrl}/v1.tgz`,
    }, installRoot);
    await source.commitInstall('@kb-labs/upgrade-plugin', installRoot);

    const upgraded = await source.install({
      id: '@kb-labs/upgrade-plugin',
      version: '2.0.0',
      integrity: v2.integrity,
      source: 'marketplace',
      downloadUrl: `${kbRegistryUrl}/v2.tgz`,
    }, installRoot);

    // Post-swap rollback restores v1 intact without losing dep-a.
    await source.rollbackInstall('@kb-labs/upgrade-plugin', installRoot);
    const rolledBackManifest = JSON.parse(await fs.readFile(path.join(upgraded.packageRoot, 'package.json'), 'utf8')) as { version: string };
    expect(rolledBackManifest.version).toBe('1.0.0');
    await expect(fs.access(path.join(upgraded.packageRoot, 'node_modules', 'dep-a'))).resolves.toBeUndefined();

    // Re-upgrade and commit -> both dep-a and dep-b resolve cleanly.
    const reupgraded = await source.install({
      id: '@kb-labs/upgrade-plugin',
      version: '2.0.0',
      integrity: v2.integrity,
      source: 'marketplace',
      downloadUrl: `${kbRegistryUrl}/v2.tgz`,
    }, installRoot);
    await source.commitInstall('@kb-labs/upgrade-plugin', installRoot);

    const mod = (await import(`${pathToFileURL(path.join(reupgraded.packageRoot, 'index.mjs')).href}?v=2`)) as { out: string };
    expect(mod.out).toBe('A-1.0.0+B-1.0.0');
  });

  // case: S-311.2
  it('does not let a root prerelease satisfy a stable, wildcard, or higher numeric prerelease range', async () => {
    const stableDep = await buildTarball({
      name: 'dep-stable',
      version: '1.0.0',
      files: { 'index.mjs': 'export const channel = "stable-1.0.0";\n' },
    });
    const wildDep = await buildTarball({
      name: 'dep-wild',
      version: '1.0.0',
      files: { 'index.mjs': 'export const wild = "stable-wild";\n' },
    });
    const preDep = await buildTarball({
      name: 'dep-pre',
      version: '1.0.0-canary.10',
      files: { 'index.mjs': 'export const pre = "canary-10";\n' },
    });
    const bigPreDep = await buildTarball({
      name: 'dep-big-pre',
      version: '1.0.0-canary.9007199254740993',
      files: { 'index.mjs': 'export const bigPre = "big-9007199254740993";\n' },
    });
    const npmUrl = await startNpmFixtureRegistry({
      'dep-stable': { version: '1.0.0', tarball: stableDep },
      'dep-wild': { version: '1.0.0', tarball: wildDep },
      'dep-pre': { version: '1.0.0-canary.10', tarball: preDep },
      'dep-big-pre': { version: '1.0.0-canary.9007199254740993', tarball: bigPreDep },
    });
    const plugin = await buildTarball({
      name: '@kb-labs/prerelease-check',
      version: '1.0.0',
      dependencies: {
        'dep-stable': '1.0.0',
        'dep-wild': '*',
        'dep-pre': '>=1.0.0-canary.10',
        'dep-big-pre': '>=1.0.0-canary.9007199254740993',
      },
      files: {
        'index.mjs': [
          'import { channel } from "dep-stable";',
          'import { wild } from "dep-wild";',
          'import { pre } from "dep-pre";',
          'import { bigPre } from "dep-big-pre";',
          'export { channel, wild, pre, bigPre };',
          '',
        ].join('\n'),
      },
    });
    const kbRegistryUrl = await startKbRegistryServer({ '/pre.tgz': plugin.bytes });
    const installRoot = await makeTempDir('kb-reg-prerelease-');
    for (const [dep, ver, body] of [
      ['dep-stable', '1.0.0-canary.1', 'export const channel = "canary";\n'],
      ['dep-wild', '1.0.0-canary.1', 'export const wild = "canary-wild";\n'],
      ['dep-pre', '1.0.0-canary.2', 'export const pre = "canary-2";\n'],
      ['dep-big-pre', '1.0.0-canary.9007199254740992', 'export const bigPre = "big-9007199254740992";\n'],
    ] as const) {
      const dir = path.join(installRoot, 'node_modules', dep);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: dep, version: ver, type: 'module', main: './index.mjs' }));
      await fs.writeFile(path.join(dir, 'index.mjs'), body);
    }

    const source = new RegistryPackageSource({
      registryUrl: kbRegistryUrl,
      dependencyRegistryUrl: npmUrl,
      signingPublicKey: 'test-public-key',
    });
    const installed = await source.install({
      id: '@kb-labs/prerelease-check',
      version: '1.0.0',
      integrity: plugin.integrity,
      source: 'marketplace',
      downloadUrl: `${kbRegistryUrl}/pre.tgz`,
    }, installRoot);
    const mod = (await import(pathToFileURL(path.join(installed.packageRoot, 'index.mjs')).href)) as {
      channel: string;
      wild: string;
      pre: string;
      bigPre: string;
    };
    expect({ channel: mod.channel, wild: mod.wild, pre: mod.pre, bigPre: mod.bigPre }).toEqual({
      channel: 'stable-1.0.0',
      wild: 'stable-wild',
      pre: 'canary-10',
      bigPre: 'big-9007199254740993',
    });
  });

  // case: S-311.3
  it('rejects disallowed non-registry dependency protocols before invoking pnpm and rolls back', async () => {
    let npmRequests = 0;
    const counterServer = createServer((_req, res) => {
      npmRequests += 1;
      res.writeHead(404);
      res.end();
    });
    servers.push(counterServer);
    await new Promise<void>((resolve) => { counterServer.listen(0, '127.0.0.1', resolve); });
    const counterAddr = counterServer.address();
    if (!counterAddr || typeof counterAddr === 'string') { throw new Error('Expected TCP address'); }
    const counterUrl = `http://127.0.0.1:${counterAddr.port}`;

    const disallowedCases = [
      { name: 'evil-file', range: 'file:../secret' },
      { name: 'evil-link', range: 'link:../secret' },
      { name: 'evil-git', range: 'git+https://example.com/repo.git' },
      { name: 'evil-https', range: 'https://evil.example/a.tgz' },
      { name: 'evil-workspace', range: 'workspace:*' },
    ];
    for (const badDep of disallowedCases) {
      const plugin = await buildTarball({
        name: '@kb-labs/bad-proto',
        version: '1.0.0',
        dependencies: { [badDep.name]: badDep.range },
        files: { 'index.mjs': 'export {};\n' },
      });
      const kbRegistryUrl = await startKbRegistryServer({ '/bad.tgz': plugin.bytes });
      const installRoot = await makeTempDir('kb-reg-bad-proto-');
      const source = new RegistryPackageSource({
        registryUrl: kbRegistryUrl,
        dependencyRegistryUrl: counterUrl,
        signingPublicKey: 'test-public-key',
      });
      await expect(
        source.install(
          {
            id: '@kb-labs/bad-proto',
            version: '1.0.0',
            integrity: plugin.integrity,
            source: 'marketplace',
            downloadUrl: `${kbRegistryUrl}/bad.tgz`,
          },
          installRoot,
        ),
      ).rejects.toMatchObject({
        name: 'RegistryPackageError',
        code: 'DEPENDENCY_RESOLUTION_FAILED',
        message: expect.stringMatching(/Disallowed dependency protocol or invalid range/),
      });
      await expect(fs.access(path.join(installRoot, 'node_modules', '@kb-labs', 'bad-proto'))).rejects.toThrow();
    }
    expect(npmRequests).toBe(0);
  });

  // case: S-468.10
  it('fails closed without network spawns when offline bootstrap lacks pre-materialized deps', async () => {
    let npmHits = 0;
    const server = createServer((_req, res) => {
      npmHits += 1;
      res.writeHead(200);
      res.end('{}');
    });
    servers.push(server);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const addr = server.address();
    if (!addr || typeof addr === 'string') { throw new Error('Expected TCP address'); }

    const installRoot = await makeTempDir('kb-offline-root-');
    const pkgRoot = path.join(installRoot, 'node_modules', '@kb-labs', 'offline-pkg');
    await fs.mkdir(pkgRoot, { recursive: true });
    await fs.writeFile(path.join(pkgRoot, 'package.json'), JSON.stringify({
      name: '@kb-labs/offline-pkg',
      version: '1.0.0',
      dependencies: { 'missing-offline-dep': '^1.0.0' },
    }));

    await expect(materializePackageRuntimeDependencies({
      packageRoot: pkgRoot,
      installRoot,
      expectedPackageId: '@kb-labs/offline-pkg',
      expectedVersion: '1.0.0',
      dependencyRegistryUrl: `http://127.0.0.1:${addr.port}`,
      offline: true,
    })).rejects.toThrow(/Offline bootstrap cannot resolve missing runtime dependencies/);
    expect(npmHits).toBe(0);
  });

  // case: S-468.10
  it('pre-materializes tarballs via scoped fetch with SHA-256 + SRI verification and enforces blockExoticSubdeps', async () => {
    const dep = await buildTarball({
      name: 'dep-premat',
      version: '1.0.0',
      files: { 'index.mjs': 'export const v = 1;\n' },
    });
    const sha256 = createHash('sha256').update(dep.bytes).digest('hex');
    const receivedAuth: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      receivedAuth.push(req.headers.authorization);
      if (req.url === '/private/dep.tgz') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(dep.bytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const addr = server.address();
    if (!addr || typeof addr === 'string') { throw new Error('Expected TCP address'); }
    const baseUrl = `http://127.0.0.1:${addr.port}/private`;
    const cacheRoot = await makeTempDir('kb-premat-cache-');

    const cachedPath = await preMaterializeRuntimeTarball({
      url: `${baseUrl}/dep.tgz`,
      baseUrl,
      headers: { Authorization: 'Bearer scoped-token' },
      expectedSha256: sha256,
      expectedIntegrity: dep.integrity,
      platformRuntimeCacheRoot: cacheRoot,
    });
    expect(cachedPath).toBe(path.join(cacheRoot, 'marketplace', 'packages', `${sha256}.tgz`));
    expect(receivedAuth).toEqual(['Bearer scoped-token']);

    // Mismatched hash must fail closed.
    await expect(preMaterializeRuntimeTarball({
      url: `${baseUrl}/dep.tgz`,
      baseUrl,
      expectedSha256: '0'.repeat(64),
      expectedIntegrity: dep.integrity,
      platformRuntimeCacheRoot: cacheRoot,
    })).rejects.toThrow(/SHA-256 does not match/);

    // Workspace policy enforces blockExoticSubdeps=true and autoInstallPeers=false.
    const wsRoot = await makeTempDir('kb-ws-policy-');
    await ensureOfflineBootstrapWorkspacePolicy(wsRoot);
    const doc = parseDocument(await fs.readFile(path.join(wsRoot, 'pnpm-workspace.yaml'), 'utf8'));
    expect(doc.get('blockExoticSubdeps')).toBe(true);
    expect(doc.get('autoInstallPeers')).toBe(false);
  });

  // case: S-468.10
  it('constructs bootstrapPnpmEnv from a strict allowlist and strips custom Registry token env vars', () => {
    const devNull = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const env = bootstrapPnpmEnv(
      {
        node: process.execPath,
        script: '/tmp/pnpm.cjs',
        corepackHome: '/tmp/pm/corepack',
        offline: true,
        cacheDir: '/tmp/pm/cache',
        storeDir: '/tmp/pm/store',
      },
      {
        PATH: '/usr/bin',
        HOME: '/tmp/home',
        MY_CUSTOM_REG_TOKEN: 'super-secret-custom-token',
        NPM_TOKEN: 'super-secret-npm-token',
        NODE_AUTH_TOKEN: 'super-secret-node-auth-token',
        NPM_CONFIG_REGISTRY: 'https://attacker.example/',
        KB_REGISTRY_SECRET: 'super-secret-kb-token',
      },
    );

    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/tmp/home');
    expect(env.npm_config_offline).toBe('true');
    expect(env.npm_config_ignore_scripts).toBe('true');
    expect(env.npm_config_userconfig).toBe(devNull);
    expect(env.npm_config_globalconfig).toBe(devNull);
    expect(env.npm_config_auto_install_peers).toBe('false');
    for (const forbidden of ['MY_CUSTOM_REG_TOKEN', 'NPM_TOKEN', 'NODE_AUTH_TOKEN', 'NPM_CONFIG_REGISTRY', 'KB_REGISTRY_SECRET']) {
      expect(env[forbidden]).toBeUndefined();
    }
  });
});
