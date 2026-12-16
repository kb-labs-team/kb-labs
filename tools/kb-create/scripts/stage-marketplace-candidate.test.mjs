import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMarketplaceCandidateStage } from './stage-marketplace-candidate.mjs';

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
