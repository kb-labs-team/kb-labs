import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createWarmBuildIdentity,
  verifyWarmBuildFiles,
  verifyWarmBuildManifest,
  WarmBuildImageVersionMismatch,
} from './warm-build-artifact.mjs';

const source = {
  base: 'a'.repeat(40), tree: 'c'.repeat(40), node: 'v24.0.0', go: 'go1.26.11',
  pnpm: '10.0.0', os: 'Linux', arch: 'X64', imageOS: 'ubuntu24', imageVersion: '20261201.1', buildPackages: ['@kb-labs/core'], paths: 'packages/a/src/index.ts\npackages/a/test/a.test.ts\n',
};

test('warm build key binds exact base, source tree, affected closure, and toolchain', () => {
  const identity = createWarmBuildIdentity(source);
  assert.match(identity.key, /^pr-warm-build-v1-[a-f0-9]{64}$/);
  assert.equal(identity.base, source.base);
  assert.equal(createWarmBuildIdentity({ ...source, sha: 'f'.repeat(40) }).key, identity.key, 'different commit SHAs with identical trees are reusable');
  assert.equal(identity.closure, createWarmBuildIdentity({ ...source, paths: 'packages/a/test/a.test.ts\npackages/a/src/index.ts\n' }).closure);
  for (const change of [
    { base: 'd'.repeat(40) }, { node: 'v22.0.0' },
    { go: 'go1.26.10' }, { pnpm: '9.0.0' }, { os: 'macOS' }, { arch: 'ARM64' }, { imageOS: 'ubuntu22' }, { imageVersion: '20261101.1' },
    { paths: `${source.paths}packages/b/index.ts\n` }, { buildPackages: ['@kb-labs/other'] },
  ]) assert.notEqual(createWarmBuildIdentity({ ...source, ...change }).key, identity.key);
});

test('warm build identity accepts the same JSON path array passed to kb-devkit', () => {
  const asArray = createWarmBuildIdentity({ ...source, paths: ['packages/a/src/index.ts', 'packages/a/test/a.test.ts'] });
  const fromNewline = createWarmBuildIdentity({ ...source, paths: 'packages/a/src/index.ts\npackages/a/test/a.test.ts\n' });
  assert.equal(asArray.key, fromNewline.key);
});

test('warm build reuse fails closed on identity or artifact incompleteness', () => {
  const identity = createWarmBuildIdentity(source);
  const manifest = { ...identity, producerSha: 'd'.repeat(40), distSha256: '1'.repeat(64), casSha256: '2'.repeat(64), buildClosure: ['@kb-labs/core'] };
  assert.equal(verifyWarmBuildManifest(manifest, identity), true);
  assert.throws(() => verifyWarmBuildManifest({ ...manifest, base: 'c'.repeat(40) }, identity), /identity mismatch|base mismatch/);
  assert.throws(() => verifyWarmBuildManifest({ ...manifest, toolchain: { ...identity.toolchain, node: 'v22' } }, identity), /identity mismatch|toolchain mismatch|manifest key/);
  assert.throws(() => verifyWarmBuildManifest({ ...manifest, casSha256: '' }, identity), /incomplete/);
  assert.throws(() => verifyWarmBuildManifest({ ...manifest, buildClosure: [] }, identity), /closure/);
  assert.throws(() => verifyWarmBuildManifest({ ...manifest, producerSha: 'bad' }, identity), /incomplete/);
});

test('warm build image-version drift is classified only after all other identity fields match', () => {
  const expected = createWarmBuildIdentity(source);
  const producer = createWarmBuildIdentity({ ...source, imageVersion: '20261202.1' });
  const manifest = {
    ...producer,
    producerSha: 'd'.repeat(40),
    distSha256: '1'.repeat(64),
    casSha256: '2'.repeat(64),
    buildClosure: producer.buildPackages,
  };

  assert.throws(() => verifyWarmBuildManifest(manifest, expected), error => error instanceof WarmBuildImageVersionMismatch);
  assert.throws(() => verifyWarmBuildManifest({ ...manifest, tree: 'd'.repeat(40) }, expected), /tree mismatch/);
  const nodeAndImageDrift = createWarmBuildIdentity({ ...source, node: 'v24.1.0', imageVersion: '20261202.1' });
  assert.throws(() => verifyWarmBuildManifest({
    ...nodeAndImageDrift,
    producerSha: manifest.producerSha,
    distSha256: manifest.distSha256,
    casSha256: manifest.casSha256,
    buildClosure: manifest.buildClosure,
  }, expected), /toolchain mismatch/);
  assert.throws(() => verifyWarmBuildManifest({ ...manifest, buildClosure: [] }, expected), /closure/);
});


test('warm build archive digests are checked before import', () => {
  const identity = createWarmBuildIdentity(source);
  const directory = mkdtempSync(path.join(os.tmpdir(), 'warm-build-verify-'));
  try {
    const distPath = path.join(directory, 'dist.tar');
    const casPath = path.join(directory, 'cas.tar');
    writeFileSync(distPath, 'verified dist');
    writeFileSync(casPath, 'build-only CAS');
    const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
    const manifest = { ...identity, producerSha: 'd'.repeat(40), distSha256: digest(distPath), casSha256: digest(casPath), buildClosure: identity.buildPackages };
    assert.equal(verifyWarmBuildFiles(manifest, identity, { distPath, casPath }), true);
    writeFileSync(casPath, 'corrupted CAS');
    assert.throws(() => verifyWarmBuildFiles(manifest, identity, { distPath, casPath }), /digest mismatch/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('warm build image-version fallback is reported only after archive digests pass', t => {
  const expected = createWarmBuildIdentity(source);
  const producer = createWarmBuildIdentity({ ...source, imageVersion: '20261202.1' });
  const directory = mkdtempSync(path.join(os.tmpdir(), 'warm-build-image-version-'));
  try {
    const distPath = path.join(directory, 'dist.tar');
    const casPath = path.join(directory, 'cas.tar');
    writeFileSync(distPath, 'verified dist');
    writeFileSync(casPath, 'verified CAS');
    const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
    const manifest = {
      ...producer,
      producerSha: 'd'.repeat(40),
      distSha256: digest(distPath),
      casSha256: digest(casPath),
      buildClosure: producer.buildPackages,
    };

    assert.throws(
      () => verifyWarmBuildFiles(manifest, expected, { distPath, casPath }),
      error => error instanceof WarmBuildImageVersionMismatch,
    );
    writeFileSync(casPath, 'tampered CAS');
    assert.throws(() => verifyWarmBuildFiles(manifest, expected, { distPath, casPath }), /archive digest mismatch/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
