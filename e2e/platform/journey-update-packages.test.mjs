import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';
import semver from 'semver';
import { deriveCandidateVersion, formatCandidateVersion, prepareJourneyUpdatePackages } from './journey-update-packages.mjs';
import { prepareReleaseProvenance } from './release-provenance.mjs';
import { platformReleasePackageNames, readPlatformReleaseConfig, releaseFlowRootPackages } from 'kb-create/scripts/platform-release-config.mjs';
import { DEFAULT_SDK_PACKAGE } from 'kb-create/scripts/platform-release-config.mjs';

const releaseConfig = readPlatformReleaseConfig(fileURLToPath(new URL('../../tools/kb-create/config/platform-release.jsonc', import.meta.url)));
function fixturePlatformPackageNames() {
  const manifests = new Map(releaseFlowRootPackages(releaseConfig).map(name => [name, { name }]));
  manifests.set('@kb-labs/core-config', { name: '@kb-labs/core-config' });
  manifests.set(DEFAULT_SDK_PACKAGE, {
    name: DEFAULT_SDK_PACKAGE, dependencies: { '@kb-labs/core-config': '^3.0.0' },
  });
  manifests.set('@kb-labs/core-discovery', { name: '@kb-labs/core-discovery' });
  manifests.set('@kb-labs/core-runtime', {
    name: '@kb-labs/core-runtime', dependencies: { '@kb-labs/core-discovery': 'workspace:*' },
  });
  return platformReleasePackageNames(releaseConfig, manifests);
}
const platformPackageNames = fixturePlatformPackageNames();

const digestToolDirectory = mkdtempSync(join(tmpdir(), 'kb-journey-digest-tool-'));
const digestTool = join(digestToolDirectory, 'kb-create-release-index');
execFileSync('go', ['build', '-trimpath', '-o', digestTool, './v2/cmd/kb-create-release-index'], {
  cwd: resolve(dirname(fileURLToPath(import.meta.url)), '../../tools/kb-create'),
});
after(() => rmSync(digestToolDirectory, { recursive: true, force: true }));

function packageFilename(name, version) {
  return `${name.replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`;
}

function seedReleasePackages(root, packages, extraNames = []) {
  mkdirSync(packages, { recursive: true });
  const packageNames = [...new Set([
    ...platformPackageNames,
    ...releaseConfig.marketplacePackages,
    ...releaseConfig.marketplacePlugins,
    ...extraNames,
  ])];
  for (const name of packageNames) {
    const packageRoot = join(root, `${name.replace(/^@/, '').replaceAll('/', '-')}-source`, 'package');
    mkdirSync(join(packageRoot, 'dist'), { recursive: true });
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
      name,
      version: '3.0.0',
      ...(name === '@kb-labs/core-runtime'
        ? { dependencies: { '@kb-labs/core-discovery': 'workspace:*' } }
        : {}),
      ...(name === DEFAULT_SDK_PACKAGE
        ? { dependencies: { '@kb-labs/core-config': '3.0.0' } }
        : {}),
      ...(name === '@kb-labs/adapters-analytics-duckdb'
        ? { peerDependencies: { [DEFAULT_SDK_PACKAGE]: '3.0.0' } }
        : {}),
    }));
    writeFileSync(join(packageRoot, 'index.js'), `${name} bytes`);
    writeFileSync(join(packageRoot, 'dist/index.js'), `${name} dist bytes`);
    if (name === '@kb-labs/gateway-app') {
      writeFileSync(join(packageRoot, 'dist/bin.js'), '#!/usr/bin/env node\nconsole.log("healthy");\n');
      writeFileSync(join(packageRoot, 'kb-create.requirements.json'), JSON.stringify({
        schema: 'kb.create.requirements/v1', requirements: [],
      }));
    }
    execFileSync('tar', ['-czf', join(packages, packageFilename(name, '3.0.0')), '-C', join(packageRoot, '..'), 'package']);
  }
  return packageNames;
}

test('candidate version changes when packed package content changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-candidate-version-'));
  try {
    const first = join(root, 'first');
    const changed = join(root, 'changed');
    seedReleasePackages(root, first);
    seedReleasePackages(root, changed);
    const changedTarball = join(changed, packageFilename('@kb-labs/core-runtime', '3.0.0'));
    const unpack = join(root, 'unpack');
    mkdirSync(unpack);
    execFileSync('tar', ['-xzf', changedTarball, '-C', unpack]);
    const distBytes = readFileSync(join(unpack, 'package', 'dist/index.js'));
    distBytes[distBytes.length - 1] ^= 1;
    writeFileSync(join(unpack, 'package', 'dist/index.js'), distBytes);
    execFileSync('tar', ['-czf', changedTarball, '-C', unpack, 'package']);

    const firstVersion = deriveCandidateVersion('3.0.1', first, releaseConfig, digestTool);
    const changedVersion = deriveCandidateVersion('3.0.1', changed, releaseConfig, digestTool);
    assert.match(firstVersion, /^3\.0\.1-cand\.h[0-9a-f]{12}$/);
    assert.notEqual(firstVersion, changedVersion);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('candidate version digest with leading zero remains valid SemVer', () => {
  const version = formatCandidateVersion('3.0.1', '0'.repeat(12));
  assert.equal(version, '3.0.1-cand.h000000000000');
  assert.equal(semver.valid(version), version);
});

test('candidate version CLI reads the platform release config when omitted', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-candidate-version-cli-'));
  try {
    const packages = join(root, 'packages');
    seedReleasePackages(root, packages);
    const script = fileURLToPath(new URL('./journey-update-packages.mjs', import.meta.url));
    const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const result = spawnSync(process.execPath, [script, '--base-version', '3.0.1', '--packages-dir', packages,
      '--digest-tool', digestTool], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, KB_JOURNEY_WORKSPACE_ROOT: workspaceRoot },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), deriveCandidateVersion('3.0.1', packages, releaseConfig, digestTool));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('candidate version is idempotent when unchanged dist bytes are repacked with different mtimes', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-candidate-version-mtime-'));
  try {
    const first = join(root, 'first');
    const repacked = join(root, 'repacked');
    seedReleasePackages(root, first);
    seedReleasePackages(root, repacked);
    const filename = packageFilename('@kb-labs/core-runtime', '3.0.0');
    const archive = join(repacked, filename);
    const unpack = join(root, 'unpack');
    mkdirSync(unpack);
    execFileSync('tar', ['-xzf', archive, '-C', unpack]);
    const distFile = join(unpack, 'package', 'dist/index.js');
    utimesSync(distFile, new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'));
    execFileSync('tar', ['-czf', archive, '-C', unpack, 'package']);

    assert.equal(deriveCandidateVersion('3.0.1', first, releaseConfig, digestTool),
      deriveCandidateVersion('3.0.1', repacked, releaseConfig, digestTool));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('versions eligible release artifacts and preserves package code', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-update-packages-'));
  try {
    const packages = join(root, 'packages');
    const update = join(root, 'update');
    const packageNames = seedReleasePackages(root, packages, ['@kb-labs/not-in-release']);

    prepareJourneyUpdatePackages(packages, update, '3.0.1', { publishDir: packages, digestTool, releaseConfig });

    const manifest = JSON.parse(readFileSync(join(update, 'manifest.json'), 'utf8'));
    const versionedNames = packageNames.filter(name => platformPackageNames.includes(name));
    assert.deepEqual(manifest.map(entry => [entry.name, entry.version]).sort((a, b) => a[0].localeCompare(b[0])),
      versionedNames.map(name => [name, '3.0.1']).sort((a, b) => a[0].localeCompare(b[0])));
    assert.ok(manifest.every(entry => /^[0-9a-f]{64}$/.test(entry.sha256)));

    for (const packageName of versionedNames) {
      const original = join(packages, packageFilename(packageName, '3.0.0'));
      const upgraded = join(update, packageFilename(packageName, '3.0.1'));
      const packageJSON = JSON.parse(execFileSync('tar', ['-xOzf', upgraded, 'package/package.json'], { encoding: 'utf8' }));
      const originalCode = execFileSync('tar', ['-xOzf', original, 'package/index.js'], { encoding: 'utf8' });
      const upgradedCode = execFileSync('tar', ['-xOzf', upgraded, 'package/index.js'], { encoding: 'utf8' });
      assert.equal(packageJSON.version, '3.0.1');
      for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
        for (const dependencyName of Object.keys(packageJSON[section] ?? {})) {
          if (versionedNames.includes(dependencyName)) assert.equal(packageJSON[section][dependencyName], '3.0.1');
        }
      }
      assert.equal(upgradedCode, originalCode);
      const publishedTarball = join(packages, packageFilename(packageName, '3.0.1'));
      assert.equal(readFileSync(publishedTarball).length > 0, true);
      const publishedPackage = JSON.parse(execFileSync('tar', [
        '-xOzf', publishedTarball, 'package/package.json',
      ], { encoding: 'utf8' }));
      assert.equal(publishedPackage.version, '3.0.1');
    }
    assert.equal(manifest.some(entry => entry.name === '@kb-labs/not-in-release'), false);
    assert.equal(existsSync(join(update, packageFilename('@kb-labs/not-in-release', '3.0.0'))), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sealed candidate provenance covers the complete shipped release manifest closure', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-release-provenance-'));
  try {
    const packages = join(root, 'packages');
    const packageNames = seedReleasePackages(root, packages);
    const manifest = packageNames.map(name => ({
      name,
      version: '3.0.0',
      tarball: packageFilename(name, '3.0.0'),
    }));
    writeFileSync(join(packages, 'manifest.json'), JSON.stringify(manifest));

    const provenance = prepareReleaseProvenance(packages, 'test-revision', digestTool);
    const sealedNames = provenance.map(item => item.package).sort();
    assert.deepEqual(sealedNames, manifest.map(item => item.name).sort());
    assert.ok(sealedNames.includes('@kb-labs/cli-bin'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a newly manifested package is sealed and required by installed identity verification', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-release-manifest-addition-'));
  try {
    const addedPackage = '@kb-labs/release-fixture-addition';
    const packages = join(root, 'packages');
    const packageNames = seedReleasePackages(root, packages, [addedPackage]);
    const releaseManifest = packageNames.map(name => ({
      name,
      version: '3.0.0',
      tarball: packageFilename(name, '3.0.0'),
    }));
    writeFileSync(join(packages, 'manifest.json'), JSON.stringify(releaseManifest));

    const provenance = prepareReleaseProvenance(packages, 'test-revision', digestTool);
    const sealedNames = provenance.map(item => item.package).sort();
    assert.deepEqual(sealedNames, releaseManifest.map(item => item.name).sort());
    assert.ok(sealedNames.includes(addedPackage));

    const installedRoot = join(root, 'installed');
    mkdirSync(join(installedRoot, '.kb/v2'), { recursive: true });
    writeFileSync(join(installedRoot, '.kb/v2/receipt.json'), JSON.stringify({
      plan: { artifacts: provenance.map(item => ({
        package: item.package,
        version: item.version,
        provenance: { distSha256: item.distSha256 },
      })) },
    }));
    writeFileSync(join(installedRoot, '.kb/v2/installed-provenance.json'), JSON.stringify({
      packages: provenance.filter(item => item.package !== addedPackage).map(item => ({
        name: item.package,
        version: item.version,
        integrity: item.integrity,
        installedPath: `node_modules/${item.package}`,
        sourceRevision: item.sourceRevision,
        contentDigest: item.distSha256,
      })),
    }));

    const pythonCheck = spawnSync('python3', ['-c', `
import sys
sys.path.insert(0, sys.argv[1])
from installer_case_steps import verify_installed_candidate_provenance
try:
    verify_installed_candidate_provenance(sys.argv[2])
except RuntimeError as error:
    print(error)
    raise SystemExit(0)
raise SystemExit(7)
`, join(rootPath(), 'e2e/journey'), installedRoot], { encoding: 'utf8' });
    assert.equal(pythonCheck.status, 0, pythonCheck.stderr || 'installed verifier accepted an omitted manifest package');
    assert.match(pythonCheck.stdout, /installed package closure differs from the sealed release manifest/);
    assert.ok(pythonCheck.stdout.includes(addedPackage));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function rootPath() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../..');
}

test('release-index driver supplies Marketplace candidate evidence and Docker copies its readers', () => {
  const platformDirectory = dirname(fileURLToPath(import.meta.url));
  const dockerfile = readFileSync(join(platformDirectory, 'Dockerfile'), 'utf8');
  const prepareScript = readFileSync(join(platformDirectory, 'prepare-release-index.mjs'), 'utf8');
  const exporterInvocations = prepareScript.split('prepareScript,').slice(1).map(invocation => invocation.trimStart());
  assert.match(prepareScript, /from '\.\/prepare-release-index-config\.mjs'/);
  assert.ok(exporterInvocations.length > 0);
  assert.ok(exporterInvocations.every(invocation => invocation.startsWith('...releaseConfigArgs')),
    'every base and update candidate must carry the canonical release config into the sealer');
  assert.ok(exporterInvocations.every(invocation => invocation.includes('...marketplaceArgsFor(')),
    'every base and update candidate must carry an exact Marketplace candidate stage');
  assert.match(prepareScript, /const releaseConfigArgs = \['--release-config', releaseConfigPath\]/);
  assert.match(prepareScript, /'--marketplace-artifacts-dir', candidateMarketplaceStage/);
  assert.match(prepareScript, /prepareJourneyMarketplaceReleaseStage\(/);
  assert.match(prepareScript, /'--marketplace-source-url', packageRegistry/);
  assert.match(dockerfile, /COPY e2e\/platform\/prepare-release-index-config\.mjs \/src\/prepare-release-index-config\.mjs/);
  assert.match(dockerfile, /COPY e2e\/platform\/release-provenance\.mjs \/src\/release-provenance\.mjs/);
  assert.match(dockerfile, /COPY e2e\/platform\/journey-update-packages\.mjs \/src\/journey-update-packages\.mjs/);
  assert.match(dockerfile, /COPY tools\/kb-create\/scripts\/package-provenance\.mjs \/src\/node_modules\/kb-create\/scripts\/package-provenance\.mjs/);
  assert.match(dockerfile, /COPY tools\/kb-create\/scripts\/platform-release-config\.mjs \/src\/kb-create\/scripts\/platform-release-config\.mjs/);
  assert.match(dockerfile, /COPY tools\/kb-create\/scripts\/marketplace-release-manifest\.mjs \/src\/kb-create\/scripts\/marketplace-release-manifest\.mjs/);
  assert.match(dockerfile, /COPY tools\/kb-create\/scripts\/marketplace-release-artifact\.mjs \/src\/kb-create\/scripts\/marketplace-release-artifact\.mjs/);
  assert.match(dockerfile, /COPY e2e\/platform\/marketplace-release-stage\.mjs \/src\/marketplace-release-stage\.mjs/);
});

test('builds a versioned failing service artifact for restart health recovery', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-failing-host-'));
  try {
    const packages = join(root, 'packages');
    const update = join(root, 'update');
    seedReleasePackages(root, packages);

    prepareJourneyUpdatePackages(packages, update, '3.0.3', {
      publishDir: packages,
      digestTool,
      failingServicePackage: '@kb-labs/gateway-app',
      releaseConfig,
    });

    const manifest = JSON.parse(readFileSync(join(update, 'manifest.json'), 'utf8'));
    const failing = manifest.find(entry => entry.name === '@kb-labs/gateway-app');
    assert.equal(failing.version, '3.0.3');
    assert.match(execFileSync('tar', ['-xOzf', join(update, failing.tarball), 'package/dist/bin.js'], { encoding: 'utf8' }),
      /process\.exit\(1\)/);
    assert.equal(readFileSync(join(packages, failing.tarball)).length > 0, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('seals gateway packages with staged config and doctor failure requirements', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-staged-failure-'));
  try {
    const packages = join(root, 'packages');
    const update = join(root, 'update');
    seedReleasePackages(root, packages);
    const requirement = {
      id: 'journey.update.requiredConfig', path: '/platform/journey/updateRequired',
      required: true, hint: 'configure staged fixture',
    };
    prepareJourneyUpdatePackages(packages, update, '3.0.2', {
      publishDir: packages,
      digestTool,
      requiredConfigPackage: '@kb-labs/gateway-app',
      requiredConfig: requirement,
      releaseConfig,
    });
    const manifest = JSON.parse(readFileSync(join(update, 'manifest.json'), 'utf8'));
    const gateway = manifest.find(entry => entry.name === '@kb-labs/gateway-app');
    assert.equal(gateway.version, '3.0.2');
    const requirements = JSON.parse(execFileSync('tar', [
      '-xOzf', join(update, gateway.tarball), 'package/kb-create.requirements.json',
    ], { encoding: 'utf8' }));
    assert.deepEqual(requirements.requirements, [requirement]);
    assert.equal(readFileSync(join(packages, gateway.tarball)).length > 0, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refuses a staged requirement when its package is absent from the release manifest', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-staged-missing-package-'));
  try {
    const packages = join(root, 'packages');
    seedReleasePackages(root, packages);
    assert.throws(() => prepareJourneyUpdatePackages(packages, join(root, 'update'), '3.0.2', {
      publishDir: packages,
      digestTool,
      requiredConfigPackage: '@kb-labs/not-shipped',
      requiredConfig: { id: 'fixture.required', path: '/fixture/required', required: true },
      releaseConfig,
    }), /staged requirement package is absent from the release manifest/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('Marketplace adapters and plugins stay out of Journey platform update packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-update-manifest-mutation-'));
  try {
    const extras = ['@kb-labs/fixture-marketplace-adapter', '@kb-labs/fixture-marketplace-plugin'];
    const packages = join(root, 'packages');
    const update = join(root, 'update');
    seedReleasePackages(root, packages, extras);
    prepareJourneyUpdatePackages(packages, update, '3.0.2', {
      publishDir: packages,
      digestTool,
      releaseConfig,
    });
    const entries = JSON.parse(readFileSync(join(update, 'manifest.json'), 'utf8'));
    const names = entries.map(item => item.name);
    for (const extra of extras) assert.equal(names.includes(extra), false, `${extra} is Marketplace-owned`);
    assert.deepEqual(names.sort(), [...platformPackageNames].sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
