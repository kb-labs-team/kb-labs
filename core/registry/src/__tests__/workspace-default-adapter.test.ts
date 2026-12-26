import { expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DiscoveryManager } from '@kb-labs/core-discovery';
import { computePermissionsFingerprint, upsertMarketplaceTrustGrant } from '@kb-labs/core-platform';
import { resolveCatalogAdapters } from '../adapters.js';

// case: S-286.2
it('discovers defaults declared by an unbound workspace adapter', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kb-workspace-default-'));
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const adapter = path.join(root, 'adapters', 'sqlite');
  try {
    await mkdir(adapter, { recursive: true });
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "adapters/*"\n');
    await writeFile(path.join(adapter, 'package.json'), await readFile(path.join(repo, 'adapters/sqlite/package.json')));
    await symlink(path.join(repo, 'adapters/sqlite/dist'), path.join(adapter, 'dist'));
    const discovery = new DiscoveryManager({ root });
    const result = await resolveCatalogAdapters(discovery, root, {
      workspaceAdapters: { development: true, workspaceRoot: root, configuredPackages: [] },
    });
    const entry = result.get('@kb-labs/adapters-sqlite');
    expect(entry?.manifest.kind).toBe('adapter');
    if (entry?.manifest.kind !== 'adapter') {throw new Error('SQLite manifest was not discovered');}
    expect(entry.manifest.manifest.defaultFor?.vectorStore).toEqual(['vector-store']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// case: S-346.4
it('resolves a locally linked platform adapter from its user-owned path', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kb-linked-adapter-'));
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const adapter = path.join(root, 'local-adapter');
  try {
    await mkdir(path.join(root, '.kb'), { recursive: true });
    await mkdir(adapter, { recursive: true });
    await writeFile(path.join(adapter, 'package.json'), await readFile(path.join(repo, 'adapters/sqlite/package.json')));
    await symlink(path.join(repo, 'adapters/sqlite/dist'), path.join(adapter, 'dist'));
    await writeFile(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
      schema: 'kb.marketplace/3', plugins: {},
      adapters: { '@kb-labs/adapters-sqlite': { source: 'local', link: adapter, enabled: true } },
    }));
    upsertMarketplaceTrustGrant(root, {
      id: '@kb-labs/adapters-sqlite',
      kind: 'adapter',
      scope: 'platform',
      mode: 'live-dev-path',
      version: '0.0.0',
      resolvedPath: adapter,
      source: 'local',
      permissionsFingerprint: computePermissionsFingerprint(undefined),
      grantedAt: new Date().toISOString(),
      grantedBy: 'test',
    }, { topology: 'local', isLinked: true });
    const result = await resolveCatalogAdapters(new DiscoveryManager({ root }), root);
    expect(result.get('@kb-labs/adapters-sqlite')?.packageRoot).toBe(adapter);
    expect(result.get('@kb-labs/adapters-sqlite')?.manifest.kind).toBe('adapter');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
