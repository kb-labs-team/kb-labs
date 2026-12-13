import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { clearGeneratedReleasePackages } from './release-index-package-stage.mjs';
import { platformReleasePackageNames, readPlatformReleaseConfig, releaseFlowRootPackages } from 'kb-create/scripts/platform-release-config.mjs';

const workspaceRoot = fileURLToPath(new URL('../../', import.meta.url));

test('clears only package tarballs listed by the previous release producer run', () => {
  const root = mkdtempSync(join(tmpdir(), 'kb-release-package-stage-'));
  try {
    const packages = join(root, 'packages');
    const output = join(root, 'release');
    const generated = join(output, 'update-packages');
    mkdirSync(packages);
    mkdirSync(generated, { recursive: true });
    writeFileSync(join(packages, 'kb-labs-gateway-app-2.120.1.tgz'), 'base');
    writeFileSync(join(packages, 'kb-labs-gateway-app-2.120.2.tgz'), 'previous update');
    writeFileSync(join(generated, 'generated-packages.txt'), 'kb-labs-gateway-app-2.120.2.tgz\n');

    clearGeneratedReleasePackages(packages, output);

    assert.equal(readFileSync(join(packages, 'kb-labs-gateway-app-2.120.1.tgz'), 'utf8'), 'base');
    assert.throws(() => readFileSync(join(packages, 'kb-labs-gateway-app-2.120.2.tgz')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('platform release roots exclude Marketplace adapters and plugins', () => {
  const config = readPlatformReleaseConfig(join(workspaceRoot, 'tools/kb-create/config/platform-release.jsonc'));
  const manifests = new Map(releaseFlowRootPackages(config).map(name => [name, { name }]));
  const roots = new Set(platformReleasePackageNames(config, manifests));
  assert.equal(roots.has('@kb-labs/fixture-adapter'), false);
  assert.equal(roots.has('@kb-labs/adapters-service-transport-http'), false);
  assert.equal(roots.has('@kb-labs/workflow-entry'), true);
});
