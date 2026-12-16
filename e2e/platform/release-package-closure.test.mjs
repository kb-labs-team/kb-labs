import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import registryManifest from './registry-manifest.json' with { type: 'json' };
import {
  platformReleasePackageNames,
  readPlatformReleaseConfig,
} from 'kb-create/scripts/platform-release-config.mjs';

// case: S-375.1
test('the shipped platform package set contains the runtime dependency closure without Marketplace roots', () => {
  const workspaceRoot = fileURLToPath(new URL('../..', import.meta.url));
  const workspace = JSON.parse(execFileSync('corepack', ['pnpm', '-r', 'list', '--depth', '-1', '--json'], {
    cwd: workspaceRoot,
    encoding: 'utf8',
  }));
  const packageManifests = new Map(workspace.map(({ path }) => {
    const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
    return [manifest.name, manifest];
  }));
  const configPath = join(workspaceRoot, 'tools/kb-create/config/platform-release.jsonc');
  const config = readPlatformReleaseConfig(configPath);
  const marketplaceRoots = new Set([...config.marketplacePackages, ...config.marketplacePlugins,
    ...registryManifest.plugins.map(plugin => plugin.pkg)]);
  const shipped = new Set(platformReleasePackageNames(config, packageManifests));
  assert.ok(shipped.has('@kb-labs/core-discovery'), 'core-runtime requires the discovery package at runtime');
  assert.ok(shipped.has('@kb-labs/shared-http'), 'platform services require the shared HTTP transport at runtime');
  for (const packageName of shipped) {
    const manifest = packageManifests.get(packageName);
    for (const dependency of [
      ...Object.keys(manifest?.dependencies ?? {}),
      ...Object.keys(manifest?.optionalDependencies ?? {}),
      ...Object.keys(manifest?.peerDependencies ?? {}).filter(name => manifest.peerDependenciesMeta?.[name]?.optional !== true),
    ]) {
      if (packageManifests.has(dependency)) {
        assert.ok(shipped.has(dependency), `${packageName} requires shipped dependency ${dependency}`);
      }
    }
  }
  assert.deepEqual([...shipped].filter(name => marketplaceRoots.has(name)), [],
    'platform dependency closure must not include Marketplace roots or registered Journey plugins');
});
