import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOfflineDependencies, latestStableVersion } from './offline-candidate-dependencies.mjs';

const hash = (bytes, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding);
test('latest uses semver and excludes prereleases when stable versions exist', () => {
  assert.equal(latestStableVersion(['1.9.0', '1.10.0', '2.0.0-rc.1']), '1.10.0');
  assert.equal(latestStableVersion(['2.0.0-rc.2', '2.0.0-rc.10']), '2.0.0-rc.10');
});
// case: S-377.2
test('offline dependencies require locked bytes and preserve publication time', t => {
  const dir = mkdtempSync(join(tmpdir(), 'offline-dependencies-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'package'));
  writeFileSync(join(dir, 'package', 'package.json'), JSON.stringify({ name: 'example', version: '1.0.0' }));
  const tarball = join(dir, 'example.tgz');
  execFileSync('tar', ['-czf', tarball, '-C', dir, 'package']);
  const integrity = 'sha512-' + hash(readFileSync(tarball), 'sha512', 'base64');
  const lockPath = join(dir, 'lock.yaml');
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(lockPath, JSON.stringify({ lockfileVersion: '9.0', packages: { 'example@1.0.0': { resolution: { integrity } } } }));
  const row = { name: 'example', version: '1.0.0', integrity, tarball: 'example.tgz', publishedAt: '2024-01-01T00:00:00Z' };
  const metadata = JSON.stringify({ name: row.name, time: { [row.version]: row.publishedAt },
    versions: { [row.version]: { dist: { integrity } } } });
  writeFileSync(join(dir, 'metadata.json'), metadata);
  row.metadata = 'metadata.json';
  row.metadataSha256 = hash(metadata);
  const options = () => ({ directory: dir, lockPath, manifestPath, lockSha256: hash(readFileSync(lockPath)),
    manifestSha256: hash(readFileSync(manifestPath)) });
  writeFileSync(manifestPath, JSON.stringify({ packages: [row] }));
  const deps = loadOfflineDependencies(options());
  const packument = JSON.parse(deps.lookup('/example', 'http://127.0.0.1:1234').body);
  assert.equal(packument.time['1.0.0'], row.publishedAt);
  assert.equal(packument.versions['1.0.0'].dist.integrity, integrity);
  assert.equal(deps.lookup('/missing', 'http://127.0.0.1:1234'), undefined);
  assert.ok(deps.lookup(new URL(packument.versions['1.0.0'].dist.tarball).pathname, '').body.equals(readFileSync(tarball)));
  assert.throws(() => loadOfflineDependencies({ ...options(), manifestSha256: '0'.repeat(64) }));
  writeFileSync(join(dir, 'metadata.json'), '{}');
  assert.throws(() => loadOfflineDependencies(options()), /metadata checksum mismatch/);
  writeFileSync(join(dir, 'metadata.json'), metadata);
  writeFileSync(manifestPath, JSON.stringify({ packages: [{ ...row, publishedAt: '01/01/2024' }] }));
  assert.throws(() => loadOfflineDependencies(options()), /Invalid offline dependency record/);
  writeFileSync(manifestPath, JSON.stringify({ packages: [row] }));
  writeFileSync(lockPath, JSON.stringify({ lockfileVersion: '9.0', packages: {
    'example@1.0.0': { resolution: { integrity } }, 'missing@1.0.0': { resolution: { integrity } } } }));
  assert.throws(() => loadOfflineDependencies(options()), /closure incomplete/);
  writeFileSync(lockPath, JSON.stringify({ lockfileVersion: '9.0', packages: { 'example@1.0.0': { resolution: { integrity } } } }));
  writeFileSync(tarball, 'changed');
  assert.throws(() => deps.lookup(new URL(packument.versions['1.0.0'].dist.tarball).pathname, ''), /tarball changed/);
  assert.throws(() => loadOfflineDependencies(options()), /integrity mismatch/);
  writeFileSync(manifestPath, JSON.stringify({ packages: [{ ...row, version: '2.0.0' }] }));
  assert.throws(() => loadOfflineDependencies(options()), /not present in lockfile/);
});
