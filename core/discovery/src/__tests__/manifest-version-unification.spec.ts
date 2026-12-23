import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { loadManifestFile } from '../manifest-loader.js';
import { DiscoveryManager } from '../discovery-manager.js';
import { DiagnosticCollector } from '../diagnostics.js';
import { addToMarketplaceLock, createMarketplaceEntry } from '../marketplace-lock.js';
import { computePackageIntegrity } from '../integrity.js';

describe('manifest version unification (S-406.4)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-version-unify-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // case: S-406.4
  it('captures packageVersion from package.json in loadManifestFile', async () => {
    const pkgDir = path.join(tmpDir, 'demo');
    await fs.mkdir(path.join(pkgDir, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@acme/demo', version: '2.121.0', kb: { manifest: './dist/manifest.js' } }),
    );
    await fs.writeFile(
      path.join(pkgDir, 'dist', 'manifest.json'),
      JSON.stringify({ schema: 'kb.plugin/3', id: '@acme/demo', version: '0.1.0' }),
    );

    const result = await loadManifestFile(pkgDir, new DiagnosticCollector());
    expect(result.kind).toBe('manifest');
    if (result.kind === 'manifest') {
      expect(result.loaded.packageVersion).toBe('2.121.0');
    }
  });

  // case: S-406.4
  it('DiscoveryManager prefers package.json version over placeholder manifest.version', async () => {
    const pkgDir = path.join(tmpDir, 'plugins', 'demo');
    await fs.mkdir(path.join(pkgDir, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@acme/demo', version: '2.121.0', kb: { manifest: './dist/manifest.js' } }),
    );
    await fs.writeFile(
      path.join(pkgDir, 'dist', 'manifest.json'),
      JSON.stringify({ schema: 'kb.plugin/3', id: '@acme/demo', version: '0.1.0' }),
    );
    await fs.mkdir(path.join(tmpDir, '.kb'), { recursive: true });
    const entry = createMarketplaceEntry({
      source: 'local',
      version: '2.121.0',
      integrity: await computePackageIntegrity(pkgDir),
      resolvedPath: './plugins/demo',
      primaryKind: 'plugin',
      provides: ['plugin'],
    });
    await addToMarketplaceLock(tmpDir, '@acme/demo', entry, 'platform');

    const discovery = await new DiscoveryManager({ root: tmpDir, scope: 'platform', workspace: false }).discover();
    expect(discovery.plugins).toHaveLength(1);
    expect(discovery.plugins[0]?.version).toBe('2.121.0');
    expect(discovery.manifests.get('@acme/demo')?.version).toBe('2.121.0');
  });
});
