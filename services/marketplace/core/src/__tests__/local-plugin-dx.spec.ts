import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { MarketplaceService } from '../marketplace-service.js';

const execFileAsync = promisify(execFile);

async function writeLocalPlugin(dir: string, id: string, version: string, manifestVersion = '0.1.0'): Promise<void> {
  await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: id,
      version,
      type: 'module',
      files: ['dist'],
      kb: { manifest: './dist/manifest.js' },
    }),
  );
  await fs.writeFile(
    path.join(dir, 'dist', 'manifest.json'),
    JSON.stringify({ schema: 'kb.plugin/3', id, version: manifestVersion }),
  );
  await fs.writeFile(
    path.join(dir, 'dist', 'manifest.js'),
    `export const manifest = { schema: 'kb.plugin/3', id: '${id}', version: '${manifestVersion}' };\n`,
  );
}

describe('local plugin DX and unified versioning (S-406)', () => {
  let rootDir: string;
  let externalDir: string;
  let platformRoot: string;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-local-dx-'));
    platformRoot = path.join(rootDir, 'platform');
    externalDir = path.join(rootDir, 'external-plugin');
    await fs.mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    await writeLocalPlugin(externalDir, '@acme/local-demo', '2.121.0', '0.1.0');
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  function makeService(allowLocalPaths: boolean): MarketplaceService {
    return new MarketplaceService({
      platformRoot,
      sources: [],
      logger: new NoOpLogger(),
      allowLocalPaths,
      resolveSelectedAdapterSlot: async () => null,
    });
  }

  // case: S-432.8
  it('lists the linked project plugin permissions for review in its own scope', async () => {
    const projectRoot = path.join(rootDir, 'project');
    await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
    const permissions = { fs: { read: ['src/**'] } };
    const manifest = { schema: 'kb.plugin/3', id: '@acme/local-demo', version: '0.1.0', permissions };
    await fs.writeFile(path.join(externalDir, 'dist', 'manifest.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(externalDir, 'dist', 'manifest.js'), `export const manifest = ${JSON.stringify(manifest)};\n`);
    const service = makeService(true);
    await service.link({ scope: 'project', projectRoot }, externalDir, undefined, { external: true });
    const entries = await service.list({ scope: 'project', projectRoot });
    expect(entries[0]).toMatchObject({ id: '@acme/local-demo', permissions });
    expect(await service.list({ scope: 'platform' })).toEqual([]);
    await writeLocalPlugin(externalDir, '@acme/local-demo', '2.122.0', '0.2.0');
    const changed = await service.list({ scope: 'project', projectRoot });
    expect(changed[0]?.integrity).not.toBe(entries[0]?.integrity);
    expect(changed[0]?.permissions).toBeUndefined();
  });

  // case: S-406.1
  it('installs a local directory and .tgz tarball directly in local topology', async () => {
    const service = makeService(true);
    const dirResult = await service.install({ scope: 'platform' }, [externalDir]);
    expect(dirResult.installed).toHaveLength(1);
    expect(dirResult.installed[0]).toMatchObject({
      id: '@acme/local-demo',
      version: '2.121.0',
      source: 'local',
      signatureStatus: 'not-applicable',
    });

    const tarOut = path.join(rootDir, 'packed');
    await fs.mkdir(tarOut, { recursive: true });
    await execFileAsync('npm', ['pack', '--pack-destination', tarOut], { cwd: externalDir });
    const tgzName = (await fs.readdir(tarOut)).find((name) => name.endsWith('.tgz'));
    expect(tgzName).toBeDefined();

    const tgzResult = await service.install({ scope: 'platform' }, [path.join(tarOut, tgzName!)], { replace: true });
    expect(tgzResult.installed[0]).toMatchObject({
      id: '@acme/local-demo',
      version: '2.121.0',
      source: 'local',
    });
  });

  // case: S-406.2
  it('allows rebuilding and replacing local entries, but refuses local paths in non-local topology', async () => {
    const localService = makeService(true);
    await localService.install({ scope: 'platform' }, [externalDir]);

    // Modify built manifest while keeping version 2.121.0
    await fs.writeFile(
      path.join(externalDir, 'dist', 'manifest.json'),
      JSON.stringify({ schema: 'kb.plugin/3', id: '@acme/local-demo', version: '0.1.0', display: { name: 'Rebuilt Demo' } }),
    );
    const replaced = await localService.install({ scope: 'platform' }, [externalDir], { replace: true });
    expect(replaced.installed[0]?.version).toBe('2.121.0');

    const cloudService = makeService(false);
    await expect(cloudService.install({ scope: 'platform' }, [externalDir])).rejects.toThrow(/local/i);
  });

  // case: S-406.3
  it('live-links external directory only when external=true and allowLocalPaths=true', async () => {
    const localService = makeService(true);
    await expect(localService.link({ scope: 'platform' }, externalDir)).rejects.toThrow('outside platform root');

    const linked = await localService.link({ scope: 'platform' }, externalDir, undefined, { external: true });
    expect(linked).toMatchObject({
      id: '@acme/local-demo',
      version: '2.121.0',
      source: 'local',
      packageRoot: path.resolve(externalDir),
    });

    const cloudService = makeService(false);
    await expect(
      cloudService.link({ scope: 'platform' }, externalDir, undefined, { external: true }),
    ).rejects.toThrow('outside platform root');
  });

  // case: S-406.4
  it('enriches local entries returned by list() with live package.json version, integrity, and kind', async () => {
    const service = makeService(true);
    await service.link({ scope: 'platform' }, externalDir, undefined, { external: true });

    const listed = await service.list({ scope: 'platform' }, { kind: 'plugin' });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe('@acme/local-demo');
    expect(listed[0]?.source).toBe('local');
    expect(listed[0]?.version).toBe('2.121.0');
    expect(listed[0]?.integrity).toMatch(/^sha(256|512)-/);
  });
});
