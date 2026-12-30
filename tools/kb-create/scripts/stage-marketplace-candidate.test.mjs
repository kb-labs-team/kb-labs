import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMarketplaceCandidateArtifact, createMarketplaceCandidateStage } from './stage-marketplace-candidate.mjs';
import { readMarketplaceReleaseManifest } from './marketplace-release-manifest.mjs';
import { configuredMarketplaceSources } from './platform-release-config.mjs';

const config = { marketplacePackages: ['@kb-labs/adapters-test'] };

function fixture({ missingShared = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kb-marketplace-stage-'));
  const packages = new Map();
  const add = (name, version, fields = {}) => {
    const packagePath = join(root, name.split('/').at(-1));
    mkdirSync(packagePath, { recursive: true });
    const manifest = { name, version, ...fields };
    writeFileSync(join(packagePath, 'package.json'), JSON.stringify(manifest));
    packages.set(name, packagePath);
    return packagePath;
  };
  const rootPackage = add('@kb-labs/adapters-test', '1.2.3', {
    dependencies: { '@kb-labs/shared-runtime': '^1.0.0' },
    peerDependencies: { '@kb-labs/peer-runtime': '^1.0.0', '@kb-labs/optional-peer': '^1.0.0' },
    peerDependenciesMeta: { '@kb-labs/optional-peer': { optional: true } },
  });
  if (!missingShared) add('@kb-labs/shared-runtime', '1.0.0', { dependencies: { '@kb-labs/peer-runtime': '^1.0.0' } });
  add('@kb-labs/commit', '2.120.1', { dependencies: { '@kb-labs/plugin-runtime': '^1.0.0' } });
  add('@kb-labs/plugin-runtime', '1.3.0');
  add('@kb-labs/peer-runtime', '1.0.0');
  add('@kb-labs/optional-peer', '1.0.0');
  add('@kb-labs/unrelated', '1.0.0');
  const output = join(root, 'artifacts');
  return { root, packages, rootPackage, output };
}

function fakePack(packages) {
  return (packagePath, output) => {
    const packageJSON = JSON.parse(readFileSync(join(packagePath, 'package.json'), 'utf8'));
    const name = packageJSON.name.split('/').at(-1);
    const filename = `${name}-${packageJSON.version}.tgz`;
    const archiveRoot = join(packagePath, '.fixture-archive');
    const packageRoot = join(archiveRoot, 'package');
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify(packageJSON));
    execFileSync('tar', ['-czf', join(output, filename), '-C', archiveRoot, 'package']);
    rmSync(archiveRoot, { recursive: true, force: true });
    return filename;
  };
}

test('stages the exact internal runtime closure for Marketplace roots', () => {
  const f = fixture();
  try {
    const entries = createMarketplaceCandidateStage({
      repoRoot: f.root,
      artifactsDir: f.output,
      config,
      packPackage: fakePack(f.packages),
    });
    assert.deepEqual(entries.map(item => item.name), [
      '@kb-labs/adapters-test', '@kb-labs/peer-runtime', '@kb-labs/shared-runtime',
    ]);
    for (const entry of entries) {
      assert.equal(entry.sha256, createHash('sha256').update(readFileSync(join(f.output, entry.tarball))).digest('hex'));
    }
    const stage = JSON.parse(readFileSync(join(f.output, 'manifest.json'), 'utf8'));
    assert.deepEqual(stage.map(item => item.name), entries.map(item => item.name));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

// S-375.1: shared runtime artifacts must retain the platform candidate identity.
test('copies the exact shared runtime archive from the platform candidate without repacking it', t => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const platformArtifactsDir = join(f.root, 'platform-artifacts');
  mkdirSync(platformArtifactsDir);
  const pack = fakePack(f.packages);
  const name = '@kb-labs/shared-runtime';
  const tarball = pack(f.packages.get(name), platformArtifactsDir);
  const bytes = readFileSync(join(platformArtifactsDir, tarball));
  const shared = { name, version: '1.0.0', tarball, sha256: createHash('sha256').update(bytes).digest('hex') };
  writeFileSync(join(platformArtifactsDir, 'manifest.json'), JSON.stringify([shared]));
  const entries = createMarketplaceCandidateStage({
    repoRoot: f.root,
    artifactsDir: f.output,
    platformArtifactsDir,
    config,
    packPackage(packagePath, output) {
      assert.notEqual(packagePath, f.packages.get(name));
      return pack(packagePath, output);
    },
  });
  assert.deepEqual(entries.find(item => item.name === name), shared);
  assert.deepEqual(readFileSync(join(f.output, tarball)), bytes);
});

test('rejects a shared runtime tarball whose bytes differ from the platform manifest', t => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const platformArtifactsDir = join(f.root, 'platform-artifacts');
  mkdirSync(platformArtifactsDir);
  const name = '@kb-labs/shared-runtime';
  const tarball = fakePack(f.packages)(f.packages.get(name), platformArtifactsDir);
  writeFileSync(join(platformArtifactsDir, 'manifest.json'), JSON.stringify([
    { name, version: '1.0.0', tarball, sha256: 'a'.repeat(64) },
  ]));
  assert.throws(() => createMarketplaceCandidateStage({
    repoRoot: f.root,
    artifactsDir: f.output,
    platformArtifactsDir,
    config,
    packPackage: fakePack(f.packages),
  }), /shared runtime archive.*differs from the platform candidate manifest/i);
});

test('stages configured product plugin roots and their private runtime closure', () => {
  const f = fixture();
  try {
    const configWithPlugins = { ...config, marketplacePlugins: ['@kb-labs/commit'] };
    const entries = createMarketplaceCandidateStage({
      repoRoot: f.root,
      artifactsDir: f.output,
      config: configWithPlugins,
      packPackage: fakePack(f.packages),
    });
    assert.deepEqual(entries.map(item => item.name), [
      '@kb-labs/adapters-test', '@kb-labs/commit', '@kb-labs/peer-runtime',
      '@kb-labs/plugin-runtime', '@kb-labs/shared-runtime',
    ]);
    assert.ok(entries.some(item => item.name === '@kb-labs/commit'));
    assert.ok(entries.some(item => item.name === '@kb-labs/plugin-runtime'));
    assert.ok(!entries.some(item => /e2e|fixture/.test(item.name)));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('fails closed when the Marketplace stage cannot supply an internal runtime dependency', () => {
  const f = fixture({ missingShared: true });
  try {
    assert.throws(() => createMarketplaceCandidateStage({
      repoRoot: f.root,
      artifactsDir: f.output,
      config,
      packPackage: fakePack(f.packages),
    }), /missing internal workspace package @kb-labs\/shared-runtime/i);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('does not reuse a candidate stage directory that contains prior bytes', () => {
  const f = fixture();
  try {
    mkdirSync(f.output, { recursive: true });
    writeFileSync(join(f.output, 'prior.tgz'), 'old candidate');
    assert.throws(() => createMarketplaceCandidateStage({
      repoRoot: f.root,
      artifactsDir: f.output,
      config,
      packPackage: fakePack(f.packages),
    }), /stage directory is not empty/i);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('createMarketplaceCandidateArtifact stamps canary marketplaceSourceURL matching prepare-release-index override', t => {
  const root = mkdtempSync(join(tmpdir(), 'kb-marketplace-stage-canary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  const stubPnpm = join(binDir, 'pnpm');
  writeFileSync(stubPnpm, `#!/usr/bin/env bash
set -euo pipefail
out="$3"
node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const cp = require("node:child_process");
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const name = pkg.name.split("/").at(-1);
  const file = name + "-" + pkg.version + ".tgz";
  const stage = fs.mkdtempSync(path.join(process.argv[1], ".pack-"));
  const pkgDir = path.join(stage, "package");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.cpSync(".", pkgDir, { recursive: true });
  cp.execFileSync("tar", ["-czf", path.join(process.argv[1], file), "-C", stage, "package"]);
  fs.rmSync(stage, { recursive: true, force: true });
  console.log(path.join(process.argv[1], file));
' "$out"
`, { mode: 0o755 });

  const adapterDir = join(root, 'adapters', 'fs');
  mkdirSync(join(adapterDir, 'dist'), { recursive: true });
  writeFileSync(join(adapterDir, 'package.json'), JSON.stringify({ name: '@kb-labs/adapters-fs', version: '2.0.0' }));
  writeFileSync(join(adapterDir, 'dist', 'manifest.json'), JSON.stringify({
    schema: 'kb.adapter/1',
    id: 'fs-storage',
    implements: ['IStorage'],
    defaultFor: { storage: [] },
  }));

  const pluginDir = join(root, 'plugins', 'release');
  mkdirSync(join(pluginDir, 'dist'), { recursive: true });
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: '@kb-labs/release', version: '2.0.0' }));
  writeFileSync(join(pluginDir, 'dist', 'manifest.json'), JSON.stringify({ schema: 'kb.plugin/3', id: 'release' }));

  const platformDir = join(root, 'platform-artifacts');
  mkdirSync(platformDir, { recursive: true });
  writeFileSync(join(platformDir, 'manifest.json'), JSON.stringify([]));

  const artifactsDir = join(root, 'marketplace-artifacts');
  const candidate = { id: 'candidate-canary', commitSha: 'a'.repeat(40), runId: '42', platformVersion: '2.0.0' };
  const releaseConfig = {
    marketplacePackages: ['@kb-labs/adapters-fs'],
    marketplacePlugins: ['@kb-labs/release'],
    marketplaceSources: [
      { kind: 'registry', url: 'https://api.kblabs.ru/api/v1/registry' },
      { kind: 'npm', url: 'https://registry.npmjs.org' },
    ],
    adapters: { storage: '@kb-labs/adapters-fs' },
  };
  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir}:${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  const canaryURL = 'https://npm.kblabs.ru';
  const { manifestPath } = createMarketplaceCandidateArtifact({
    repoRoot: root,
    artifactsDir,
    platformArtifactsDir: platformDir,
    config: releaseConfig,
    candidate,
    marketplaceSourceURL: canaryURL,
    marketplaceSourceMode: 'override-npm',
  });
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.adapters[0].tarball.startsWith(`${canaryURL}/`), true);
  assert.equal(manifest.plugins[0].tarball.startsWith(`${canaryURL}/`), true);
  assert.deepEqual(manifest.marketplaceDefaults[0].source, { kind: 'npm', url: canaryURL });

  const verified = readMarketplaceReleaseManifest({
    path: manifestPath,
    artifactsDir,
    platformArtifactsDir: platformDir,
    expectedCandidate: candidate,
    expectedMarketplacePackages: releaseConfig.marketplacePackages,
    expectedMarketplacePlugins: releaseConfig.marketplacePlugins,
    configuredAdapters: ['@kb-labs/adapters-fs'],
    marketplaceSources: configuredMarketplaceSources(releaseConfig.marketplaceSources, canaryURL, 'override-npm'),
  });
  assert.deepEqual(verified.marketplaceDefaults[0].source, { kind: 'npm', url: canaryURL });
});
