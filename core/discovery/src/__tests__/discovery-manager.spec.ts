import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { computePackageIntegrity } from '../integrity.js';
import { DiscoveryManager } from '../discovery-manager.js';
import { writeMarketplaceLock, createEmptyLock, createMarketplaceEntry } from '../marketplace-lock.js';

describe('DiscoveryManager', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-discovery-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('returns empty result when no lock file exists', async () => {
    const dm = new DiscoveryManager({ root: tmpDir });
    const result = await dm.discover();

    expect(result.plugins).toEqual([]);
    expect(result.manifests.size).toBe(0);
    expect(result.diagnostics.some(d => d.code === 'LOCK_NOT_FOUND')).toBe(true);
  });

  it('returns empty result when lock has no entries', async () => {
    await writeMarketplaceLock(tmpDir, createEmptyLock());

    const dm = new DiscoveryManager({ root: tmpDir });
    const result = await dm.discover();

    expect(result.plugins).toEqual([]);
    expect(result.manifests.size).toBe(0);
  });

  it('reports PACKAGE_NOT_FOUND when resolvedPath does not exist', async () => {
    const lock = createEmptyLock();
    lock.plugins['@kb-labs/ghost'] = createMarketplaceEntry({
      version: '1.0.0',
      integrity: 'sha256-abc',
      package: '@kb-labs/ghost',
      resolvedPath: './nonexistent',
      source: 'platform',
      primaryKind: 'plugin',
      provides: ['plugin'],
    });
    await writeMarketplaceLock(tmpDir, lock);

    const dm = new DiscoveryManager({ root: tmpDir });
    const result = await dm.discover();

    expect(result.plugins).toEqual([]);
    const pkgNotFound = result.diagnostics.find(d => d.code === 'PACKAGE_NOT_FOUND');
    expect(pkgNotFound).toBeDefined();
    expect(pkgNotFound!.context?.pluginId).toBe('@kb-labs/ghost');
    expect(pkgNotFound!.remediation).toContain('install');
  });

  it('reports an actionable build diagnostic for a locked local workspace plugin without manifest output', async () => {
    const pluginDir = path.join(tmpDir, 'plugins', 'release-manager-cli');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/release',
      kb: { manifest: './dist/manifest.js' },
    }));
    const lock = createEmptyLock();
    lock.plugins['@kb-labs/release'] = createMarketplaceEntry({
      version: '1.0.0', integrity: 'sha256-test', provides: ['plugin'],
      source: 'local', resolvedPath: './plugins/release-manager-cli', primaryKind: 'plugin',
    });
    await writeMarketplaceLock(tmpDir, lock);

    const result = await new DiscoveryManager({ root: tmpDir }).discover();
    const diagnostic = result.diagnostics.find(event => event.code === 'PLUGIN_BUILD_MISSING');
    expect(diagnostic).toMatchObject({
      severity: 'error',
      context: { pluginId: '@kb-labs/release' },
      remediation: 'Run `pnpm build` and retry the command.',
    });
  });

  // case: S-203.21
  it('keeps an enabled plugin visible while diagnosing each missing CLI handler', async () => {
    const pluginDir = path.join(tmpDir, 'plugins', 'missing-handler');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({ name: '@kb-labs/missing-handler', version: '1.0.0' }));
    await fs.writeFile(path.join(pluginDir, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3', id: '@kb-labs/missing-handler', version: '1.0.0',
      cli: { commands: [
        { path: 'missing run', describe: 'Missing handler', handler: './commands/missing.js#default' },
        { path: 'missing other', describe: 'Another missing handler', handler: './commands/other.js#default' },
        { path: 'missing invalid', describe: 'Invalid flags', handler: './commands/invalid.js#default', flags: { flag: { type: 'string' } } },
        { path: 'missing camel', describe: 'Invalid flag name', handler: './commands/camel.js#default', flags: [{ name: 'runId', type: 'string' }] },
      ] },
    }));
    const lock = createEmptyLock();
    lock.plugins['@kb-labs/missing-handler'] = createMarketplaceEntry({
      version: '1.0.0', integrity: 'sha256-test', source: 'local', resolvedPath: './plugins/missing-handler', primaryKind: 'plugin', provides: ['plugin', 'cli-command'],
    });
    await writeMarketplaceLock(tmpDir, lock);

    const result = await new DiscoveryManager({ root: tmpDir }).discover();
    expect(result.plugins.map(plugin => plugin.id)).toContain('@kb-labs/missing-handler');
    expect(result.diagnostics.filter(event => event.code === 'COMMAND_HANDLER_MISSING')).toHaveLength(2);
    expect(result.diagnostics.filter(event => event.code === 'COMMAND_SCHEMA_INVALID')).toEqual(expect.arrayContaining([
      expect.objectContaining({ severity: 'error', context: expect.objectContaining({ pluginId: '@kb-labs/missing-handler', entityId: 'missing invalid' }) }),
      expect.objectContaining({ severity: 'error', context: expect.objectContaining({ pluginId: '@kb-labs/missing-handler', entityId: 'missing camel' }) }),
    ]));
    expect(result.diagnostics.filter(event => event.code === 'COMMAND_HANDLER_MISSING')[0]?.remediation)
      .toContain('kb marketplace doctor');
  });

  it('associates missing shared-store diagnostics with the pinned plugin', async () => {
    const lock = createEmptyLock();
    lock.plugins['@kb-labs/ghost'] = createMarketplaceEntry({
      version: '1.0.0',
      integrity: 'sha256-abc',
      package: '@kb-labs/ghost',
      artifactSha256: 'a'.repeat(64),
      source: 'marketplace',
      marketplaceSource: 'registry',
      signatureStatus: 'verified',
      primaryKind: 'plugin',
      provides: ['plugin'],
    });
    await writeMarketplaceLock(tmpDir, lock);

    const dm = new DiscoveryManager({
      root: tmpDir,
      extensionStore: {
        root: tmpDir,
        casDir: path.join(tmpDir, 'cas'),
        entriesDir: path.join(tmpDir, 'entries'),
        lookup: async () => undefined,
        resolve: async () => { throw new Error('resolve must not be called during discovery'); },
        listEntries: async () => [],
      },
    });
    const result = await dm.discover();

    const missing = result.diagnostics.find(d => d.code === 'PLUGIN_STORE_MISSING');
    expect(missing?.context?.pluginId).toBe('@kb-labs/ghost');
  });

  it('discovers plugin with kb.plugin.json', async () => {
    // Create a fake plugin directory with kb.plugin.json
    const pluginDir = path.join(tmpDir, 'plugins', 'test-plugin');
    await fs.mkdir(pluginDir, { recursive: true });

    const manifest = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/test-plugin',
      version: '1.2.3',
      display: { name: 'Test Plugin', description: 'A test' },
      cli: { commands: [{ id: 'hello', describe: 'Say hi', handler: './dist/hello.js' }] },
    };
    await fs.writeFile(path.join(pluginDir, 'kb.plugin.json'), JSON.stringify(manifest), 'utf-8');
    await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/test-plugin', version: '1.2.3',
    }), 'utf-8');

    // Compute integrity
    const integrity = await computePackageIntegrity(pluginDir);

    // Write lock
    const lock = createEmptyLock();
    lock.plugins['@kb-labs/test-plugin'] = createMarketplaceEntry({
      version: '1.2.3',
      integrity,
      resolvedPath: './plugins/test-plugin',
      source: 'local',
      primaryKind: 'plugin',
      provides: ['plugin', 'cli-command'],
    });
    await writeMarketplaceLock(tmpDir, lock);

    const dm = new DiscoveryManager({ root: tmpDir });
    const result = await dm.discover();

    expect(result.plugins).toHaveLength(1);
    expect(result.plugins[0]!.id).toBe('@kb-labs/test-plugin');
    expect(result.plugins[0]!.version).toBe('1.2.3');
    expect(result.plugins[0]!.source.kind).toBe('local');
    expect(result.plugins[0]!.display?.name).toBe('Test Plugin');
    expect(result.plugins[0]!.provides).toContain('cli-command');

    expect(result.manifests.has('@kb-labs/test-plugin')).toBe(true);
    expect(result.manifests.get('@kb-labs/test-plugin')!.cli?.commands).toHaveLength(1);
  });

  it('reports INTEGRITY_MISMATCH when hash does not match', async () => {
    const pluginDir = path.join(tmpDir, 'plugins', 'bad-hash');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/bad-hash', version: '1.0.0',
    }), 'utf-8');
    await fs.writeFile(path.join(pluginDir, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3', id: '@kb-labs/bad-hash', version: '1.0.0',
    }), 'utf-8');

    const lock = createEmptyLock();
    lock.plugins['@kb-labs/bad-hash'] = createMarketplaceEntry({
      version: '1.0.0',
      integrity: 'sha256-WRONGHASH',
      package: '@kb-labs/bad-hash',
      resolvedPath: './plugins/bad-hash',
      source: 'platform',
      primaryKind: 'plugin',
      provides: ['plugin'],
    });
    await writeMarketplaceLock(tmpDir, lock);

    const dm = new DiscoveryManager({ root: tmpDir, verifyIntegrity: true });
    const result = await dm.discover();

    expect(result.plugins).toEqual([]);
    const mismatch = result.diagnostics.find(d => d.code === 'INTEGRITY_MISMATCH');
    expect(mismatch).toBeDefined();
    expect(mismatch!.severity).toBe('error');
  });

  it('skips integrity check when verifyIntegrity is false', async () => {
    const pluginDir = path.join(tmpDir, 'plugins', 'no-verify');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/no-verify', version: '1.0.0',
    }), 'utf-8');
    await fs.writeFile(path.join(pluginDir, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3', id: '@kb-labs/no-verify', version: '1.0.0',
    }), 'utf-8');

    const lock = createEmptyLock();
    lock.plugins['@kb-labs/no-verify'] = createMarketplaceEntry({
      version: '1.0.0',
      integrity: 'sha256-WRONG',
      package: '@kb-labs/no-verify',
      resolvedPath: './plugins/no-verify',
      source: 'platform',
      primaryKind: 'plugin',
      provides: ['plugin'],
    });
    await writeMarketplaceLock(tmpDir, lock);

    const dm = new DiscoveryManager({ root: tmpDir, verifyIntegrity: false });
    const result = await dm.discover();

    expect(result.plugins).toHaveLength(1);
  });

  it('reports SIGNATURE_MISSING as info when plugin has no signature', async () => {
    const pluginDir = path.join(tmpDir, 'plugins', 'unsigned');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/unsigned', version: '1.0.0',
    }), 'utf-8');
    await fs.writeFile(path.join(pluginDir, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3', id: '@kb-labs/unsigned', version: '1.0.0',
    }), 'utf-8');

    const integrity = await computePackageIntegrity(pluginDir);

    const lock = createEmptyLock();
    lock.plugins['@kb-labs/unsigned'] = createMarketplaceEntry({
      version: '1.0.0',
      integrity,
      package: '@kb-labs/unsigned',
      resolvedPath: './plugins/unsigned',
      source: 'platform',
      primaryKind: 'plugin',
      provides: ['plugin'],
    });
    await writeMarketplaceLock(tmpDir, lock);

    const dm = new DiscoveryManager({ root: tmpDir });
    const result = await dm.discover();

    expect(result.plugins).toHaveLength(1);
    const sigMissing = result.diagnostics.find(d => d.code === 'SIGNATURE_MISSING');
    expect(sigMissing).toBeDefined();
    expect(sigMissing!.severity).toBe('info');
  });

  // case: S-203.21
  it('rejects lock keys that do not match the plugin manifest ID', async () => {
    // Two lock entries that resolve to manifests with the same ID
    const dir1 = path.join(tmpDir, 'plugins', 'dup1');
    const dir2 = path.join(tmpDir, 'plugins', 'dup2');
    for (const dir of [dir1, dir2]) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
        name: path.basename(dir), version: '1.0.0',
      }), 'utf-8');
      // Both manifests have the same ID
      await fs.writeFile(path.join(dir, 'kb.plugin.json'), JSON.stringify({
        schema: 'kb.plugin/3', id: '@kb-labs/same-id', version: '1.0.0',
      }), 'utf-8');
    }

    const lock = createEmptyLock();
    for (const [name, dir] of [['dup1', dir1], ['dup2', dir2]] as const) {
      const integrity = await computePackageIntegrity(dir);
      lock.plugins[name] = createMarketplaceEntry({
        version: '1.0.0', integrity,
        resolvedPath: `./plugins/${name}`, source: 'local', primaryKind: 'plugin', provides: ['plugin'],
      });
    }
    await writeMarketplaceLock(tmpDir, lock);

    const dm = new DiscoveryManager({ root: tmpDir });
    const result = await dm.discover();

    expect(result.plugins).toHaveLength(0);
    expect(result.diagnostics.filter(d => d.code === 'PLUGIN_ID_MISMATCH')).toHaveLength(2);
  });

  // case: S-023.23
  it('discovers preserved marketplace plugin with sha512 tarball SRI and valid artifactSha256 without false INTEGRITY_MISMATCH', async () => {
    const pluginDir = path.join(tmpDir, 'node_modules', '@kb-labs', 'agents');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/agents', version: '2.122.0',
    }), 'utf-8');
    await fs.writeFile(path.join(pluginDir, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3', id: '@kb-labs/agents', version: '2.122.0',
    }), 'utf-8');

    const lock = createEmptyLock();
    lock.plugins['@kb-labs/agents'] = createMarketplaceEntry({
      version: '2.122.0',
      integrity: 'sha512-abc123def456==',
      artifactSha256: 'a'.repeat(64),
      package: '@kb-labs/agents',
      resolvedPath: './node_modules/@kb-labs/agents',
      source: 'marketplace',
      marketplaceSource: 'npm',
      signatureStatus: 'unsigned',
      primaryKind: 'plugin',
      provides: ['plugin'],
    });
    await writeMarketplaceLock(tmpDir, lock);

    const dm = new DiscoveryManager({ root: tmpDir, verifyIntegrity: true });
    const result = await dm.discover();

    expect(result.plugins).toHaveLength(1);
    expect(result.plugins[0]!.id).toBe('@kb-labs/agents');
    expect(result.diagnostics.filter(d => d.code === 'INTEGRITY_MISMATCH')).toHaveLength(0);
  });

  // case: S-023.23
  it('fails closed with INTEGRITY_MISMATCH for tampered marketplace plugin carrying sha256 integrity', async () => {
    const pluginDir = path.join(tmpDir, 'node_modules', '@kb-labs', 'agents');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/agents', version: '2.122.0',
    }), 'utf-8');
    await fs.writeFile(path.join(pluginDir, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3', id: '@kb-labs/agents', version: '2.122.0',
    }), 'utf-8');

    const lock = createEmptyLock();
    lock.plugins['@kb-labs/agents'] = createMarketplaceEntry({
      version: '2.122.0',
      integrity: 'sha256-WRONGHASH',
      artifactSha256: 'a'.repeat(64),
      package: '@kb-labs/agents',
      resolvedPath: './node_modules/@kb-labs/agents',
      source: 'marketplace',
      marketplaceSource: 'npm',
      signatureStatus: 'unsigned',
      primaryKind: 'plugin',
      provides: ['plugin'],
    });
    await writeMarketplaceLock(tmpDir, lock);

    const dm = new DiscoveryManager({ root: tmpDir, verifyIntegrity: true });
    const result = await dm.discover();

    expect(result.plugins).toEqual([]);
    const mismatch = result.diagnostics.find(d => d.code === 'INTEGRITY_MISMATCH');
    expect(mismatch).toBeDefined();
    expect(mismatch!.severity).toBe('error');
  });

  // case: S-023.23
  it('fails closed with INTEGRITY_MISMATCH for tampered marketplace plugin carrying treeIntegrity alongside sha512 SRI', async () => {
    const pluginDir = path.join(tmpDir, 'node_modules', '@kb-labs', 'agents');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/agents', version: '2.122.0',
    }), 'utf-8');
    await fs.writeFile(path.join(pluginDir, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3', id: '@kb-labs/agents', version: '2.122.0',
    }), 'utf-8');

    const lock = createEmptyLock();
    const entry = createMarketplaceEntry({
      version: '2.122.0',
      integrity: 'sha512-abc123def456==',
      artifactSha256: 'a'.repeat(64),
      package: '@kb-labs/agents',
      resolvedPath: './node_modules/@kb-labs/agents',
      source: 'marketplace',
      marketplaceSource: 'npm',
      signatureStatus: 'unsigned',
      primaryKind: 'plugin',
      provides: ['plugin'],
    });
    entry.treeIntegrity = 'sha256-WRONGHASH';
    lock.plugins['@kb-labs/agents'] = entry;

    const dm = new DiscoveryManager({ root: tmpDir, verifyIntegrity: true });
    const internal = dm as unknown as {
      processCandidate: (candidate: {
        id: string;
        scope: 'platform';
        origin: 'node_modules';
        packageRoot: string;
        root: string;
        entry: typeof entry;
      }) => Promise<{ events: Array<{ code: string; severity: string }>; loaded?: unknown }>;
    };
    const outcome = await internal.processCandidate({
      id: '@kb-labs/agents',
      scope: 'platform',
      origin: 'node_modules',
      packageRoot: pluginDir,
      root: tmpDir,
      entry,
    });

    expect(outcome.loaded).toBeUndefined();
    const mismatch = outcome.events.find(d => d.code === 'INTEGRITY_MISMATCH');
    expect(mismatch).toBeDefined();
    expect(mismatch!.severity).toBe('error');
  });

  // case: S-023.23
  it('preserves existing INTEGRITY_MISMATCH behavior for marketplace plugin with sha512 SRI and no artifactSha256', async () => {
    const pluginDir = path.join(tmpDir, 'node_modules', '@kb-labs', 'agents');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/agents', version: '2.122.0',
    }), 'utf-8');
    await fs.writeFile(path.join(pluginDir, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3', id: '@kb-labs/agents', version: '2.122.0',
    }), 'utf-8');

    const lock = createEmptyLock();
    const entry = createMarketplaceEntry({
      version: '2.122.0',
      integrity: 'sha512-abc123def456==',
      artifactSha256: 'a'.repeat(64),
      package: '@kb-labs/agents',
      resolvedPath: './node_modules/@kb-labs/agents',
      source: 'marketplace',
      marketplaceSource: 'npm',
      signatureStatus: 'unsigned',
      primaryKind: 'plugin',
      provides: ['plugin'],
    });
    delete (entry as { artifactSha256?: string }).artifactSha256;
    lock.plugins['@kb-labs/agents'] = entry;

    const dm = new DiscoveryManager({ root: tmpDir, verifyIntegrity: true });
    const internal = dm as unknown as {
      processCandidate: (candidate: {
        id: string;
        scope: 'platform';
        origin: 'node_modules';
        packageRoot: string;
        root: string;
        entry: typeof entry;
      }) => Promise<{ events: Array<{ code: string; severity: string }>; loaded?: unknown }>;
    };
    const outcome = await internal.processCandidate({
      id: '@kb-labs/agents',
      scope: 'platform',
      origin: 'node_modules',
      packageRoot: pluginDir,
      root: tmpDir,
      entry,
    });

    expect(outcome.loaded).toBeUndefined();
    const mismatch = outcome.events.find(d => d.code === 'INTEGRITY_MISMATCH');
    expect(mismatch).toBeDefined();
    expect(mismatch!.severity).toBe('error');
  });

  it('discovers Registry-installed plugin with sha256 tarball integrity and matching treeIntegrity, and rejects tampering', async () => {
    const pluginDir = path.join(tmpDir, 'node_modules', '@kb-labs', 'commit');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/commit', version: '2.123.0',
    }), 'utf-8');
    await fs.writeFile(path.join(pluginDir, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3', id: '@kb-labs/commit', version: '2.123.0',
    }), 'utf-8');

    const treeIntegrity = await computePackageIntegrity(pluginDir);
    const tarballIntegrity = `sha256-${Buffer.alloc(32, 3).toString('base64')}`;
    expect(tarballIntegrity).not.toBe(treeIntegrity);

    const lock = createEmptyLock();
    lock.plugins['@kb-labs/commit'] = createMarketplaceEntry({
      version: '2.123.0',
      integrity: tarballIntegrity,
      treeIntegrity,
      artifactSha256: '3'.repeat(64),
      package: '@kb-labs/commit',
      resolvedPath: './node_modules/@kb-labs/commit',
      source: 'marketplace',
      marketplaceSource: 'registry',
      signatureStatus: 'verified',
      primaryKind: 'plugin',
      provides: ['plugin'],
    });
    await writeMarketplaceLock(tmpDir, lock);

    const dm = new DiscoveryManager({ root: tmpDir, verifyIntegrity: true });
    const okResult = await dm.discover();
    expect(okResult.plugins).toHaveLength(1);
    expect(okResult.plugins[0]!.id).toBe('@kb-labs/commit');
    expect(okResult.diagnostics.filter(d => d.code === 'INTEGRITY_MISMATCH')).toHaveLength(0);

    // Tampering a file inside the extracted plugin directory must still fail closed.
    await fs.writeFile(path.join(pluginDir, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3', id: '@kb-labs/commit', version: '2.123.0', tampered: true,
    }), 'utf-8');
    const tamperedResult = await dm.discover();
    expect(tamperedResult.plugins).toEqual([]);
    expect(tamperedResult.diagnostics.some(d => d.code === 'INTEGRITY_MISMATCH')).toBe(true);
  });
});
