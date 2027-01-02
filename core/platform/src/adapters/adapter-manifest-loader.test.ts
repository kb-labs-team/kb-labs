import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  declaredAdapterManifestPath,
  declaredManifestPath,
  loadAdapterManifest,
  resolveInstalledAdapterPackageRoot,
} from './adapter-manifest-loader.js';

describe('package manifest declarations', () => {
  it('reads only the plugin package manifest declaration', () => {
    expect(declaredManifestPath({ kb: { manifest: './dist/manifest.js' } })).toBe('./dist/manifest.js');
    expect(declaredManifestPath({ kb: { adapter: { manifest: './dist/manifest.js' } } })).toBeUndefined();
    expect(declaredManifestPath({ kbLabs: { manifest: './dist/legacy.js' } })).toBeUndefined();
    expect(declaredManifestPath({})).toBeUndefined();
  });

  it('reads only the adapter-specific package manifest declaration', () => {
    expect(declaredAdapterManifestPath({ kb: { adapter: { manifest: './dist/manifest.js' } } })).toBe('./dist/manifest.js');
    expect(declaredAdapterManifestPath({ kb: { manifest: './dist/manifest.js' } })).toBeUndefined();
  });
});

describe('loadAdapterManifest', () => {
  let tempRoot: string | undefined;

  afterEach(async () => {
    if (tempRoot) {await fs.rm(tempRoot, { recursive: true, force: true });}
    tempRoot = undefined;
  });

  it('loads a typed manifest from the sole kb.adapter declaration for an installed package', async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-adapter-manifest-loader-'));
    const packageRoot = path.join(tempRoot, 'node_modules', '@fixture', 'cache');
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: '@fixture/cache', type: 'module', kb: { adapter: { manifest: './manifest.mjs' } },
    }));
    await fs.writeFile(path.join(packageRoot, 'manifest.mjs'), `export const manifest = ${JSON.stringify({
      schema: 'kb.adapter/1', manifestVersion: '1.0.0', id: 'fixture-cache', name: 'Fixture Cache', version: '1.0.0',
      type: 'core', implements: 'ICache', networkRequired: false, defaultFor: { cache: [] }, configSchema: { directory: { type: 'string' } },
    })};`);

    const result = await loadAdapterManifest({ spec: '@fixture/cache', platformRoot: tempRoot });
    expect(result.kind).toBe('adapter');
    if (result.kind !== 'adapter') {throw new Error('expected adapter manifest');}
    expect(result.manifest.requires).toBeUndefined();
    expect(result.manifest.configSchema?.directory?.type).toBe('string');
  });

  it('loads replaced package manifest contents instead of a cached previous version', async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-adapter-manifest-loader-cache-'));
    const packageRoot = path.join(tempRoot, 'adapter');
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'adapter', type: 'module', kb: { adapter: { manifest: './manifest.mjs' } },
    }));
    const manifestPath = path.join(packageRoot, 'manifest.mjs');
    const writeManifest = (id: string) => fs.writeFile(manifestPath, `export const manifest = ${JSON.stringify({
      schema: 'kb.adapter/1', manifestVersion: '1.0.0', id, name: 'Adapter', version: '1.0.0',
      type: 'core', implements: 'ITestAdapter', networkRequired: false,
    })};`);

    await writeManifest('@kb-labs/adapters-cache');
    await expect(loadAdapterManifest({ packageRoot })).resolves.toMatchObject({
      kind: 'adapter', manifest: { id: '@kb-labs/adapters-cache' },
    });

    await writeManifest('@kb-labs/wrong-adapter');
    await expect(loadAdapterManifest({ packageRoot })).resolves.toMatchObject({
      kind: 'adapter', manifest: { id: '@kb-labs/wrong-adapter' },
    });
  });

  it.each([
    ['array', ['storage']],
    ['non-array entrypoint', { storage: 'database' }],
    ['invalid path segment', { storage: ['..'] }],
  ] as const)('returns a structured failure for a malformed defaultFor %s', async (_kind, defaultFor) => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-adapter-manifest-loader-'));
    const packageRoot = path.join(tempRoot, 'malformed-default-for');
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'malformed-default-for', type: 'module', kb: { adapter: { manifest: './manifest.mjs' } },
    }));
    await fs.writeFile(path.join(packageRoot, 'manifest.mjs'), `export const manifest = ${JSON.stringify({
      schema: 'kb.adapter/1', manifestVersion: '1.0.0', id: 'malformed-default-for', name: 'Malformed Default', version: '1.0.0',
      type: 'core', implements: 'ICache', networkRequired: false, defaultFor,
    })};`);

    await expect(loadAdapterManifest({ packageRoot })).resolves.toMatchObject({
      kind: 'failed', reason: 'adapter manifest defaultFor must be a slot-to-entrypoint map of path segments',
    });
  });

  it('rejects an adapter manifest without its required network declaration', async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-adapter-manifest-loader-'));
    const packageRoot = path.join(tempRoot, 'missing-network');
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'missing-network', type: 'module', kb: { adapter: { manifest: './manifest.mjs' } },
    }));
    await fs.writeFile(path.join(packageRoot, 'manifest.mjs'), `export const manifest = ${JSON.stringify({
      schema: 'kb.adapter/1', manifestVersion: '1.0.0', id: 'missing-network', name: 'Missing Network', version: '1.0.0',
      type: 'core', implements: 'ICache',
    })};`);

    await expect(loadAdapterManifest({ packageRoot })).resolves.toMatchObject({
      kind: 'failed', reason: 'adapter manifest must declare networkRequired as a boolean',
    });
  });

  it('returns not-adapter for packages without kb.adapter.manifest', async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-adapter-manifest-loader-'));
    const packageRoot = path.join(tempRoot, 'plain');
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'plain', kbLabs: { manifest: './manifest.mjs' },
    }));
    await fs.writeFile(path.join(packageRoot, 'manifest.mjs'), 'export const manifest = {};');

    await expect(loadAdapterManifest({ packageRoot })).resolves.toMatchObject({
      kind: 'not-adapter', reason: expect.stringContaining('kb.adapter.manifest'),
    });
  });

  it('returns failed when a declared module does not export a valid adapter manifest', async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-adapter-manifest-loader-'));
    const packageRoot = path.join(tempRoot, 'broken');
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'broken', type: 'module', kb: { adapter: { manifest: './manifest.mjs' } },
    }));
    await fs.writeFile(path.join(packageRoot, 'manifest.mjs'), 'export const manifest = { schema: "kb.adapter/1", implements: "ICache" };');

    await expect(loadAdapterManifest({ packageRoot })).resolves.toMatchObject({ kind: 'failed' });
  });

  it.each([
    ['missing', ''],
    ['wrong', 'schema: "kb.adapter/2", '],
  ] as const)('returns failed when a declared adapter manifest has a %s schema', async (_kind, schemaField) => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-adapter-manifest-loader-'));
    const packageRoot = path.join(tempRoot, 'invalid-schema');
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'invalid-schema', type: 'module', kb: { adapter: { manifest: './manifest.mjs' } },
    }));
    await fs.writeFile(path.join(packageRoot, 'manifest.mjs'), `export const manifest = { ${schemaField}implements: "ICache" };`);

    await expect(loadAdapterManifest({ packageRoot })).resolves.toMatchObject({
      kind: 'failed', reason: expect.stringContaining('adapter manifest must declare schema "kb.adapter/1"'),
    });
  });

  it('resolves enabled lockfile-linked adapters and rejects disabled or escaping entries', async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-adapter-manifest-lock-'));
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-adapter-manifest-outside-'));
    try {
      const qdrantRoot = path.join(tempRoot, 'adapters', 'qdrant');
      await fs.mkdir(qdrantRoot, { recursive: true });
      await fs.writeFile(path.join(qdrantRoot, 'package.json'), JSON.stringify({
        name: '@kb-labs/adapters-qdrant', type: 'module', kb: { adapter: { manifest: './manifest.mjs' } },
      }));
      await fs.writeFile(path.join(qdrantRoot, 'manifest.mjs'), `export const manifest = ${JSON.stringify({
        schema: 'kb.adapter/1', manifestVersion: '1.0.0', id: 'qdrant', name: 'Qdrant Vector Store', version: '1.0.0',
        type: 'core', implements: 'IVectorStore', networkRequired: true, configSchema: { url: { type: 'string' } },
      })};`);

      const disabledRoot = path.join(tempRoot, 'adapters', 'disabled');
      await fs.mkdir(disabledRoot, { recursive: true });
      await fs.writeFile(path.join(disabledRoot, 'package.json'), JSON.stringify({ name: '@kb-labs/adapters-disabled' }));

      await fs.writeFile(path.join(outsideRoot, 'package.json'), JSON.stringify({ name: '@kb-labs/adapters-escape' }));
      const escapeRel = path.relative(tempRoot, outsideRoot);

      const localLinkedRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-adapter-manifest-local-link-'));
      await fs.writeFile(path.join(localLinkedRoot, 'package.json'), JSON.stringify({ name: '@kb-labs/adapters-local-link' }));
      const localLinkRel = path.relative(tempRoot, localLinkedRoot);

      await fs.mkdir(path.join(tempRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(tempRoot, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        adapters: {
          '@kb-labs/adapters-qdrant': { resolvedPath: './adapters/qdrant', enabled: true, source: 'platform' },
          '@kb-labs/adapters-disabled': { resolvedPath: './adapters/disabled', enabled: false, source: 'platform' },
          '@kb-labs/adapters-escape': { resolvedPath: escapeRel, enabled: true, source: 'platform' },
          '@kb-labs/adapters-local-link': { link: localLinkRel, enabled: true, source: 'local' },
        },
      }));

      expect(resolveInstalledAdapterPackageRoot('@kb-labs/adapters-qdrant', tempRoot)).toBe(qdrantRoot);
      const loaded = await loadAdapterManifest({ spec: '@kb-labs/adapters-qdrant', platformRoot: tempRoot });
      expect(loaded).toMatchObject({ kind: 'adapter', manifest: { id: 'qdrant' } });

      expect(resolveInstalledAdapterPackageRoot('@kb-labs/adapters-disabled', tempRoot))
        .toBe(path.join(tempRoot, 'node_modules', '@kb-labs', 'adapters-disabled'));
      expect(resolveInstalledAdapterPackageRoot('@kb-labs/adapters-escape', tempRoot))
        .toBe(path.join(tempRoot, 'node_modules', '@kb-labs', 'adapters-escape'));
      expect(resolveInstalledAdapterPackageRoot('@kb-labs/adapters-local-link', tempRoot))
        .toBe(localLinkedRoot);

      // Mismatched package.json name on an external local link must be rejected.
      await fs.writeFile(path.join(localLinkedRoot, 'package.json'), JSON.stringify({
        name: '@kb-labs/adapters-impostor',
        version: '1.0.0',
      }));
      expect(resolveInstalledAdapterPackageRoot('@kb-labs/adapters-local-link', tempRoot))
        .toBe(path.join(tempRoot, 'node_modules', '@kb-labs', 'adapters-local-link'));

      await fs.rm(localLinkedRoot, { recursive: true, force: true });
    } finally {
      await fs.rm(outsideRoot, { recursive: true, force: true });
    }
  });

  // case: S-350.4
  it('falls back to matching entry.package when lockfile adapter key is the manifest id', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-adapter-manifest-pkg-'));
    try {
      const adapterRoot = path.join(tempRoot, 'node_modules', '@kb-labs', 'adapters-custom');
      await fs.mkdir(path.join(adapterRoot, 'dist'), { recursive: true });
      await fs.mkdir(path.join(tempRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(adapterRoot, 'package.json'), JSON.stringify({
        name: '@kb-labs/adapters-custom',
        version: '1.0.0',
        kb: { adapter: { manifest: './dist/manifest.js' } },
      }));
      await fs.writeFile(path.join(tempRoot, '.kb', 'marketplace.lock'), JSON.stringify({
        adapters: {
          'custom-manifest-id': {
            package: '@kb-labs/adapters-custom',
            resolvedPath: 'node_modules/@kb-labs/adapters-custom',
            enabled: true,
            source: 'local',
          },
        },
      }));

      expect(resolveInstalledAdapterPackageRoot('@kb-labs/adapters-custom', tempRoot)).toBe(adapterRoot);
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });
});
