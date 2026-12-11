import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createWarmBuildIdentity, WarmBuildImageVersionMismatch } from './warm-build-artifact.mjs';
import { validateTarMembers, verifyAdvisoryWarmProducer } from './import-warm-build.mjs';

const sha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const tree = 'c'.repeat(40);
const digest = value => createHash('sha256').update(value).digest('hex');

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kb-warm-import-'));
  const distPath = path.join(dir, 'dist.tar');
  const casPath = path.join(dir, 'cas.tar');
  writeFileSync(distPath, 'dist archive');
  writeFileSync(casPath, 'cas archive');
  const expected = createWarmBuildIdentity({
    base: baseSha, tree, node: 'v24.13.0', go: 'go version go1.26.12 linux/amd64', pnpm: '10.23.0',
    os: 'Linux', arch: 'X64', imageOS: 'ubuntu24', imageVersion: '20261204.1',
    paths: ['plugins/example/src/index.ts'], buildPackages: ['@p/example'],
  });
  const manifest = { ...expected, producerSha: sha, distSha256: digest('dist archive'), casSha256: digest('cas archive'), buildClosure: expected.buildPackages };
  return { dir, distPath, casPath, expected, manifest };
}

test('warm import requires matching identity, archive digests, and exact producer SHA', t => {
  const f = fixture();
  t.after(() => rmSync(f.dir, { recursive: true, force: true }));
  assert.equal(verifyAdvisoryWarmProducer(f.manifest, f.expected, sha, f), true);
  assert.throws(() => verifyAdvisoryWarmProducer(f.manifest, f.expected, 'd'.repeat(40), f), /producer SHA/);
  assert.throws(() => verifyAdvisoryWarmProducer(f.manifest, { ...f.expected, base: 'e'.repeat(40) }, sha, f), /base mismatch/);
  assert.throws(() => verifyAdvisoryWarmProducer({ ...f.manifest, distSha256: '0'.repeat(64) }, f.expected, sha, f), /archive digest/);
});

test('warm import permits fallback only for image-version drift after producer SHA and hashes match', t => {
  const f = fixture();
  t.after(() => rmSync(f.dir, { recursive: true, force: true }));
  const currentRunner = createWarmBuildIdentity({
    base: baseSha, tree, node: 'v24.13.0', go: 'go version go1.26.12 linux/amd64', pnpm: '10.23.0',
    os: 'Linux', arch: 'X64', imageOS: 'ubuntu24', imageVersion: '20261205.1',
    paths: ['plugins/example/src/index.ts'], buildPackages: ['@p/example'],
  });

  assert.throws(
    () => verifyAdvisoryWarmProducer(f.manifest, currentRunner, sha, f),
    error => error instanceof WarmBuildImageVersionMismatch,
  );
  assert.throws(
    () => verifyAdvisoryWarmProducer({ ...f.manifest, producerSha: 'd'.repeat(40) }, currentRunner, sha, f),
    /producer SHA/,
  );
  writeFileSync(f.casPath, 'tampered CAS archive');
  assert.throws(() => verifyAdvisoryWarmProducer(f.manifest, currentRunner, sha, f), /archive digest/);
});

test('safe import accepts only regular files and directories under the declared archive root', () => {
  assert.equal(validateTarMembers([{ name: './dist/index.js', kind: 'file' }, { name: './dist', kind: 'directory' }]), true);
  assert.equal(validateTarMembers([{ name: 'cas-seed/tasks', kind: 'directory' }], 'cas-seed'), true);
  assert.throws(() => validateTarMembers([{ name: '../outside', kind: 'file' }]), /unsafe path/);
  assert.throws(() => validateTarMembers([{ name: '/absolute', kind: 'file' }]), /unsafe path/);
  assert.throws(() => validateTarMembers([{ name: 'dist/link', kind: 'symlink' }]), /link or special/);
  assert.throws(() => validateTarMembers([{ name: 'unexpected/file', kind: 'file' }], 'cas-seed'), /unexpected root/);
});
