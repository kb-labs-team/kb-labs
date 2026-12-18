import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { IMAGE_NAMES } from '../../../tools/release/create-image-manifest.mjs';
import { stagePlan, stageReceipt, copyStageImages, verifyStagePackages, verifySourceLabels, parsePackageResponse } from './promote-rc-stage.mjs';

const images = Object.fromEntries(IMAGE_NAMES.map((name, i) =>
  [name, `ghcr.io/kb-labs-team/${name}@sha256:${String(i + 1).repeat(64)}`]));
const evidence = { candidateId: 'platform-1.2.3-rc.1', images };

test('S-377.11 maps only the complete authenticated matrix to stage digests', () => {
  const plan = stagePlan(evidence, '123');
  assert.equal(plan.length, 8);
  for (const item of plan) {
    assert.equal(item.source, images[item.name]);
    assert.equal(item.destination, `ghcr.io/kb-labs-team/stage-${item.name}:platform-1.2.3-rc.1-123`);
    assert.equal(item.stageImage.split('@')[1], item.source.split('@')[1]);
  }
  assert.throws(() => stagePlan({ ...evidence, images: { ...images, extra: 'bad' } }, '123'));
  assert.throws(() => stagePlan({ ...evidence, images: { ...images, 'kb-gateway': 'evil/image:latest' } }, '123'));
  assert.throws(() => stagePlan(evidence, '../stable'));
});

test('S-377.11 refuses a receipt when a copy or registry digest check fails', () => {
  const plan = stagePlan(evidence, '123');
  assert.throws(() => copyStageImages(plan, () => { throw new Error('denied'); }));
  assert.throws(() => copyStageImages(plan, (_cmd, args) => args[0] === 'inspect' ? 'wrong' : ''));
});

test('S-377.11 receipt records only exact stage image mappings', () => {
  const receipt = stageReceipt({ ...evidence, runId: '44', version: '1.2.3', artifactId: '1', marketplaceArtifactId: '2', ociArtifactId: '3', smokeArtifactId: '4', sourceRecordArtifactId: '5', archiveDigest: 'e'.repeat(64), marketplaceArchiveDigest: 'e'.repeat(64), ociArchiveDigest: 'e'.repeat(64), smokeArchiveDigest: 'e'.repeat(64), sourceRecordArchiveDigest: 'e'.repeat(64), commit: 'a'.repeat(40), bundleDigest: 'b'.repeat(64), indexDigest: 'c'.repeat(64) }, '123', stagePlan(evidence, '123'), 'd'.repeat(40));
  assert.equal(receipt.runId, '123');
  assert.equal(receipt.candidateRunId, '44');
  assert.equal(receipt.stageImages['kb-gateway'], `ghcr.io/kb-labs-team/stage-kb-gateway@${images['kb-gateway'].split('@')[1]}`);
});

test('S-377.11 requires every linked package before writing and checks raw registry manifests', () => {
  const raw = Buffer.from('manifest');
  const digest = 'sha256:' + createHash('sha256').update(raw).digest('hex');
  const matching = Object.fromEntries(IMAGE_NAMES.map(name => [name, `ghcr.io/kb-labs-team/${name}@${digest}`]));
  const plan = stagePlan({ ...evidence, images: matching }, '123');
  assert.throws(() => verifyStagePackages(plan, name => ({ name, repository: { full_name: 'other/repo' } })));
  assert.throws(() => verifyStagePackages(plan, () => { throw new Error('not granted'); }));
  verifyStagePackages(plan, name => ({ name, repository: { full_name: 'kb-labs-team/kb-labs' } }));
  const calls = [];
  copyStageImages(plan, (command, args) => { calls.push([command, args]); return raw; }, '/archives');
  assert.equal(calls.length, 16);
  assert.deepEqual(calls[0][1].slice(0, 3), ['copy', '--all', '--preserve-digests']);
});

test('S-377.11 bootstraps missing packages only with authenticated repository labels', () => {
  const plan = stagePlan(evidence, '123');
  assert.deepEqual(verifyStagePackages(plan, () => null, true), plan.map(item => item.name));
  assert.throws(() => verifyStagePackages(plan, () => null));
  assert.throws(() => verifyStagePackages(plan, name => ({ name, repository: { full_name: 'other/repo' } }), true));
  const config = { config: { Labels: { 'org.opencontainers.image.source': 'https://github.com/kb-labs-team/kb-labs' } } };
  verifySourceLabels(plan, () => JSON.stringify(config), '/archives');
  assert.throws(() => verifySourceLabels(plan, () => JSON.stringify({ config: { Labels: {} } }), '/archives'));
});

test('S-377.11 distinguishes missing package from API errors', () => {
  assert.equal(parsePackageResponse(1, 'HTTP/2.0 404 Not Found\r\n\r\n{}'), null);
  assert.throws(() => parsePackageResponse(1, 'HTTP/2.0 403 Forbidden\r\n\r\n{}'));
  assert.throws(() => parsePackageResponse(1, 'network error'));
});
