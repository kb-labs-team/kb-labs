import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { MarketplaceService } from '../marketplace-service.js';

describe('MarketplaceService.list local metadata cache', () => {
  let rootDir: string;
  let pluginDir: string;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mp-cache-'));
    pluginDir = path.join(rootDir, 'plugins', 'demo');
    await fs.mkdir(path.join(pluginDir, 'dist'), { recursive: true });
    await fs.mkdir(path.join(rootDir, '.kb'), { recursive: true });
    await fs.writeFile(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        name: '@acme/demo-cached',
        version: '1.0.0',
        type: 'module',
      }),
    );
    await fs.writeFile(
      path.join(pluginDir, 'kb.plugin.json'),
      JSON.stringify({
        schema: 'kb.plugin/3',
        id: '@acme/demo-cached',
        version: '1.0.0',
        display: { name: 'Demo' },
        cli: { commands: [{ id: 'hello', path: 'hello', describe: 'hi', handler: './dist/manifest.js' }] },
      }),
    );
    await fs.writeFile(
      path.join(pluginDir, 'dist', 'manifest.js'),
      "export default { execute: async () => ({}) };\n",
    );
    await fs.mkdir(path.join(pluginDir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(pluginDir, 'src', 'handler.js'),
      "export const handler = () => 'v1';\n",
    );
    await fs.writeFile(
      path.join(rootDir, '.kb', 'marketplace.lock'),
      JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          '@acme/demo-cached': {
            link: './plugins/demo',
            enabled: true,
            source: 'local',
          },
        },
      }),
    );
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it('returns consistent enriched metadata across parallel/repeated calls and invalidates immediately on file edits', async () => {
    const service = new MarketplaceService({
      platformRoot: rootDir,
      sources: [],
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
      allowLocalPaths: true,
    });

    const [first, second] = await Promise.all([
      service.list({ scope: 'platform' }, { kind: 'plugin' }),
      service.list({ scope: 'platform' }, { kind: 'plugin' }),
    ]);

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]?.version).toBe('1.0.0');
    expect(first[0]?.primaryKind).toBe('plugin');
    expect(first[0]?.integrity).toMatch(/^sha256-/);
    expect(second[0]?.integrity).toBe(first[0]?.integrity);

    // Mutate package.json and dist/manifest.js (ensure distinct mtime/size).
    await fs.writeFile(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        name: '@acme/demo-cached',
        version: '1.2.3-updated',
        type: 'module',
      }),
    );
    await fs.writeFile(
      path.join(pluginDir, 'dist', 'manifest.js'),
      "export default { execute: async () => ({ updated: true }) };\n",
    );

    const afterEdit = await service.list({ scope: 'platform' }, { kind: 'plugin' });
    expect(afterEdit).toHaveLength(1);
    expect(afterEdit[0]?.version).toBe('1.2.3-updated');
    expect(afterEdit[0]?.integrity).toMatch(/^sha256-/);
    expect(afterEdit[0]?.integrity).not.toBe(first[0]?.integrity);

    // Mutate kb.plugin.json in place (outside package.json/dist/manifest.js) and confirm invalidation.
    await fs.writeFile(
      path.join(pluginDir, 'kb.plugin.json'),
      JSON.stringify({
        schema: 'kb.plugin/3',
        id: '@acme/demo-cached',
        version: '1.2.3-updated',
        display: { name: 'Demo Renamed' },
        cli: { commands: [{ id: 'hello', path: 'hello', describe: 'hi', handler: './dist/manifest.js' }] },
      }),
    );
    const afterManifestJsonEdit = await service.list({ scope: 'platform' }, { kind: 'plugin' });
    expect(afterManifestJsonEdit[0]?.integrity).not.toBe(afterEdit[0]?.integrity);

    // Mutate a nested file in place (src/handler.js) and confirm invalidation.
    await fs.writeFile(
      path.join(pluginDir, 'src', 'handler.js'),
      "export const handler = () => 'v2-changed';\n",
    );
    const afterNestedEdit = await service.list({ scope: 'platform' }, { kind: 'plugin' });
    expect(afterNestedEdit[0]?.integrity).not.toBe(afterManifestJsonEdit[0]?.integrity);
  });
});
