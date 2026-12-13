import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  readPlatformReleaseConfig,
  releaseFlowRootPackages,
  shippedPlatformPackageSet,
} from 'kb-create/scripts/platform-release-config.mjs';

test('the shipped platform package set follows production roots and excludes Marketplace packages', () => {
  const workspaceRoot = fileURLToPath(new URL('../..', import.meta.url));
  const workspace = JSON.parse(execFileSync('corepack', ['pnpm', '-r', 'list', '--depth', '-1', '--json'], {
    cwd: workspaceRoot,
    encoding: 'utf8',
  }));
  const packageLocations = new Map();
  const packageManifests = new Map(workspace.map(({ path }) => {
    const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
    packageLocations.set(manifest.name, path);
    return [manifest.name, manifest];
  }));
  const configPath = join(workspaceRoot, 'tools/kb-create/config/platform-release.jsonc');
  const config = readPlatformReleaseConfig(configPath);
  const roots = releaseFlowRootPackages(config);
  const shipped = shippedPlatformPackageSet(roots, packageManifests);
  assert.ok(shipped.has('@kb-labs/core-discovery'), 'core-runtime requires the discovery package at runtime');
  for (const packageName of shipped) {
    const manifest = packageManifests.get(packageName);
    for (const dependency of [
      ...Object.keys(manifest?.dependencies ?? {}),
      ...Object.keys(manifest?.optionalDependencies ?? {}),
      ...Object.keys(manifest?.peerDependencies ?? {}).filter(name => manifest?.peerDependenciesMeta?.[name]?.optional !== true),
    ]) {
      if (packageManifests.has(dependency)) {
        assert.ok(shipped.has(dependency), `${packageName} requires shipped dependency ${dependency}`);
      }
    }
  }
  const extensionPackages = [...shipped].filter(name => {
    const packagePath = packageLocations.get(name);
    const relativePath = packagePath ? relative(workspaceRoot, packagePath) : '';
    return relativePath?.startsWith('adapters/') || relativePath?.startsWith('plugins/');
  });
  assert.deepEqual(extensionPackages, [], 'extension-only adapter and plugin packages must be installed from Marketplace');
  assert.equal(shipped.has('@kb-labs/agents/contracts'), false,
    'plugin-only dependencies must not enter the platform release closure');
});

test('the canonical closure includes mandatory internal peers and fails on unresolved ones', () => {
  const packages = new Map([
    ['@kb-labs/core-runtime', {
      name: '@kb-labs/core-runtime',
      peerDependencies: { '@kb-labs/required-peer': '*', '@kb-labs/optional-peer': '*' },
      peerDependenciesMeta: { '@kb-labs/optional-peer': { optional: true } },
    }],
    ['@kb-labs/required-peer', { name: '@kb-labs/required-peer' }],
  ]);
  const closure = shippedPlatformPackageSet([], packages);
  assert.ok(closure.has('@kb-labs/required-peer'));
  assert.ok(!closure.has('@kb-labs/optional-peer'));
  assert.throws(() => shippedPlatformPackageSet([], new Map([
    ['@kb-labs/core-runtime', {
      name: '@kb-labs/core-runtime',
      peerDependencies: { '@kb-labs/missing-peer': '*' },
    }],
  ])), /required internal package @kb-labs\/missing-peer is absent/);
});
