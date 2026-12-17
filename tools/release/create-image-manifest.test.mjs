import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageManifest, verifyImageManifest, IMAGE_NAMES } from './create-image-manifest.mjs';

const identity = { repository: 'kb-labs-team/kb-labs', commit: 'a'.repeat(40), candidateId: 'abc', version: '1.2.3', candidateRunId: '123', bundleDigest: 'c'.repeat(64) };
const entries = IMAGE_NAMES.map((image) => ({ image, digest: `sha256:${'b'.repeat(64)}` }));

test('creates a digest-pinned manifest bound to the candidate', () => {
  const manifest = createImageManifest(identity, entries);
  assert.equal(manifest.source.commit, identity.commit);
  assert.equal(manifest.candidateId, identity.candidateId);
  assert.equal(manifest.images['kb-gateway'], `ghcr.io/kb-labs-team/kb-gateway@sha256:${'b'.repeat(64)}`);
});

test('rejects an image manifest for a different candidate or registry', () => {
  const manifest = createImageManifest(identity, entries);
  assert.deepEqual(verifyImageManifest(manifest, identity), manifest);
  assert.throws(() => verifyImageManifest(manifest, { ...identity, candidateRunId: '456' }));
  assert.throws(() => verifyImageManifest(manifest, { ...identity, bundleDigest: 'd'.repeat(64) }));
  assert.throws(() => verifyImageManifest({ ...manifest, images: { ...manifest.images, 'kb-gateway': 'example:latest' } }, identity));
});

test('rejects incomplete, duplicate, unexpected and invalid images', () => {
  for (const invalid of [entries.slice(1), [...entries, entries[0]], [...entries.slice(1), { image: 'other', digest: entries[0].digest }], [{ ...entries[0], digest: 'latest' }, ...entries.slice(1)]]) {
    assert.throws(() => createImageManifest(identity, invalid));
  }
  assert.throws(() => createImageManifest({ ...identity, commit: 'main' }, entries));
  assert.throws(() => createImageManifest({ ...identity, bundleDigest: '' }, entries));
});
