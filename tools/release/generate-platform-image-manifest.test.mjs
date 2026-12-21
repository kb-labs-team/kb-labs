import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGE_NAMES, createImageManifest } from './generate-platform-image-manifest.mjs';

const generatorPath = fileURLToPath(new URL('./generate-platform-image-manifest.mjs', import.meta.url));

const expectedImages = [
  'kb-state-daemon',
  'kb-gateway',
  'kb-marketplace',
  'kb-rest-api',
  'kb-studio',
  'kb-workflow',
  'kb-mcp',
  'kb-marketplace-registry',
];

const validIdentity = {
  repository: 'kb-labs-team/kb-labs',
  commit: 'a'.repeat(40),
  candidateId: 'candidate-123.rc_1',
  candidateRunId: '987654',
  bundleDigest: 'b'.repeat(64),
  version: '1.2.3-canary.1',
};

const validEntries = IMAGE_NAMES.map((image, index) => ({
  image,
  digest: `sha256:${String(index).repeat(64).slice(0, 64)}`,
}));

test('exports the exact 8-image matrix in canonical order', () => {
  assert.deepEqual([...IMAGE_NAMES], expectedImages);
});

test('creates a deterministic digest-pinned manifest matching kb-labs-infra contract', () => {
  const reversed = [...validEntries].reverse();
  const manifest = createImageManifest(validIdentity, reversed);
  assert.deepEqual(manifest, {
    schemaVersion: 1,
    source: {
      repository: validIdentity.repository,
      commit: validIdentity.commit,
    },
    candidateId: validIdentity.candidateId,
    candidateRunId: validIdentity.candidateRunId,
    bundleDigest: validIdentity.bundleDigest,
    version: validIdentity.version,
    images: Object.fromEntries(validEntries.map(({ image, digest }) => [image, `ghcr.io/kb-labs-team/${image}@${digest}`])),
  });
  assert.deepEqual(Object.keys(manifest.images), expectedImages);
});

test('rejects invalid identity fields', () => {
  const invalidIdentities = [
    { ...validIdentity, repository: 'other/repo' },
    { ...validIdentity, repository: '' },
    { ...validIdentity, commit: 'a'.repeat(39) },
    { ...validIdentity, commit: 'A'.repeat(40) },
    { ...validIdentity, commit: 'main' },
    { ...validIdentity, candidateId: '' },
    { ...validIdentity, candidateId: '-leading-dash' },
    { ...validIdentity, candidateId: 'has space' },
    { ...validIdentity, candidateId: 'x'.repeat(129) },
    { ...validIdentity, candidateRunId: '' },
    { ...validIdentity, candidateRunId: '123abc' },
    { ...validIdentity, candidateRunId: 123 },
    { ...validIdentity, bundleDigest: 'b'.repeat(63) },
    { ...validIdentity, bundleDigest: 'B'.repeat(64) },
    { ...validIdentity, version: 'v1.2.3' },
    { ...validIdentity, version: '1.2' },
    { ...validIdentity, version: '1.2.3+build' },
  ];
  for (const identity of invalidIdentities) {
    assert.throws(() => createImageManifest(identity, validEntries));
  }
  assert.throws(() => createImageManifest(null, validEntries));
});

test('rejects missing, extra, duplicate, and invalid image entries', () => {
  assert.throws(() => createImageManifest(validIdentity, validEntries.slice(1)));
  assert.throws(() => createImageManifest(validIdentity, [...validEntries, validEntries[0]]));
  assert.throws(() => createImageManifest(validIdentity, [...validEntries, { image: 'kb-extra', digest: validEntries[0].digest }]));
  assert.throws(() => createImageManifest(validIdentity, [...validEntries.slice(1), { image: 'kb-extra', digest: validEntries[0].digest }]));
  assert.throws(() => createImageManifest(validIdentity, [{ image: IMAGE_NAMES[0], digest: 'latest' }, ...validEntries.slice(1)]));
  assert.throws(() => createImageManifest(validIdentity, [{ image: IMAGE_NAMES[0], digest: `sha256:${'A'.repeat(64)}` }, ...validEntries.slice(1)]));
  assert.throws(() => createImageManifest(validIdentity, [{ image: IMAGE_NAMES[0], digest: `sha256:${'a'.repeat(63)}` }, ...validEntries.slice(1)]));
  assert.throws(() => createImageManifest(validIdentity, 'not-an-array'));
  assert.throws(() => createImageManifest(validIdentity, [null, ...validEntries.slice(1)]));
});

test('CLI reads --digests-dir and emits deterministic manifest and exact sha256', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'kb-platform-image-manifest-'));
  try {
    const digestsDir = path.join(tempRoot, 'digests');
    const nestedDir = path.join(digestsDir, 'platform-image-digest-kb-studio');
    await mkdir(nestedDir, { recursive: true });
    for (const entry of validEntries) {
      const targetDir = entry.image === 'kb-studio' ? nestedDir : digestsDir;
      await writeFile(path.join(targetDir, `${entry.image}.json`), `${JSON.stringify(entry)}\n`, 'utf8');
    }

    const outPath = path.join(tempRoot, 'out', 'platform-images.json');
    const sha256Path = path.join(tempRoot, 'out', 'platform-images.sha256');
    execFileSync(process.execPath, [
      generatorPath,
      '--repository', validIdentity.repository,
      '--commit', validIdentity.commit,
      '--candidate-id', validIdentity.candidateId,
      '--candidate-run-id', validIdentity.candidateRunId,
      '--bundle-digest', validIdentity.bundleDigest,
      '--version', validIdentity.version,
      '--digests-dir', digestsDir,
      '--out', outPath,
      '--sha256-out', sha256Path,
    ]);

    const rawBytes = await readFile(outPath);
    const rawText = rawBytes.toString('utf8');
    assert.ok(rawText.endsWith('\n'));
    const parsed = JSON.parse(rawText);
    assert.deepEqual(parsed, createImageManifest(validIdentity, validEntries));

    const expectedSha = createHash('sha256').update(rawBytes).digest('hex');
    const actualSha = await readFile(sha256Path, 'utf8');
    assert.equal(actualSha, `${expectedSha}\n`);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('CLI rejects incomplete digests directory and unknown flags', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'kb-platform-image-manifest-fail-'));
  try {
    const digestsDir = path.join(tempRoot, 'digests');
    await mkdir(digestsDir, { recursive: true });
    await writeFile(path.join(digestsDir, `${validEntries[0].image}.json`), JSON.stringify(validEntries[0]), 'utf8');
    const outPath = path.join(tempRoot, 'platform-images.json');

    assert.throws(() => execFileSync(process.execPath, [
      generatorPath,
      '--repository', validIdentity.repository,
      '--commit', validIdentity.commit,
      '--candidate-id', validIdentity.candidateId,
      '--candidate-run-id', validIdentity.candidateRunId,
      '--bundle-digest', validIdentity.bundleDigest,
      '--version', validIdentity.version,
      '--digests-dir', digestsDir,
      '--out', outPath,
    ], { stdio: 'pipe' }));

    assert.throws(() => execFileSync(process.execPath, [
      generatorPath,
      '--unknown-flag', 'value',
    ], { stdio: 'pipe' }));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
