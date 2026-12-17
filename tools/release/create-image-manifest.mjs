import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

export const IMAGE_NAMES = Object.freeze([
  'kb-state-daemon', 'kb-gateway', 'kb-marketplace', 'kb-rest-api',
  'kb-studio', 'kb-workflow', 'kb-mcp', 'kb-marketplace-registry',
]);

export function createImageManifest({ repository, commit, candidateId, version, candidateRunId, bundleDigest }, entries) {
  if (repository !== 'kb-labs-team/kb-labs' || !/^[a-f0-9]{40}$/.test(commit ?? '') ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(candidateId ?? '') ||
      !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version ?? '') ||
      !/^\d+$/.test(candidateRunId ?? '') || !/^[a-f0-9]{64}$/.test(bundleDigest ?? '')) {
    throw new Error('Invalid release identity');
  }
  const images = {};
  for (const { image, digest } of entries) {
    if (!IMAGE_NAMES.includes(image) || Object.hasOwn(images, image) || !/^sha256:[a-f0-9]{64}$/.test(digest ?? '')) {
      throw new Error('Invalid or duplicate image entry');
    }
    images[image] = `ghcr.io/kb-labs-team/${image}@${digest}`;
  }
  if (Object.keys(images).length !== IMAGE_NAMES.length) throw new Error('Incomplete image matrix');
  return { schemaVersion: 1, source: { repository, commit }, candidateId, candidateRunId, bundleDigest, version,
    images: Object.fromEntries(IMAGE_NAMES.map((name) => [name, images[name]])) };
}

// The caller must obtain trusted identity from the approved release intent and
// verify the candidate bundle separately. Provenance alone is not a trust root.
export function verifyImageManifest(manifest, trusted) {
  const expected = createImageManifest(trusted, IMAGE_NAMES.map((image) => {
    const reference = manifest?.images?.[image];
    const prefix = `ghcr.io/kb-labs-team/${image}@`;
    if (typeof reference !== 'string' || !reference.startsWith(prefix)) throw new Error('Invalid image reference');
    return { image, digest: reference.slice(prefix.length) };
  }));
  if (manifest.schemaVersion !== expected.schemaVersion || manifest.source?.repository !== expected.source.repository ||
      manifest.source?.commit !== expected.source.commit || manifest.candidateId !== expected.candidateId ||
      manifest.candidateRunId !== expected.candidateRunId || manifest.bundleDigest !== expected.bundleDigest ||
      manifest.version !== expected.version || Object.keys(manifest.images).length !== IMAGE_NAMES.length) {
    throw new Error('Image manifest does not match trusted candidate');
  }
  return expected;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [directory, output] = process.argv.slice(2);
  if (!directory || !output) throw new Error('Usage: create-image-manifest.mjs <entries-dir> <output>');
  const entries = readdirSync(directory).sort().map((file) => JSON.parse(readFileSync(join(directory, file), 'utf8')));
  const manifest = createImageManifest({ repository: process.env.RELEASE_REPOSITORY,
    commit: process.env.RELEASE_COMMIT, candidateId: process.env.RELEASE_CANDIDATE_ID,
    version: process.env.RELEASE_VERSION, candidateRunId: process.env.RELEASE_CANDIDATE_RUN_ID,
    bundleDigest: process.env.RELEASE_BUNDLE_DIGEST }, entries);
  writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`);
}
