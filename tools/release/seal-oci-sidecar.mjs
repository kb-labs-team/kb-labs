import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createImageManifest, IMAGE_NAMES } from './create-image-manifest.mjs';

const dir = process.argv[2];
if (!dir) throw new Error('Usage: seal-oci-sidecar.mjs <directory>');
const entries = [];
const archives = {};
for (const image of IMAGE_NAMES) {
  const metadata = JSON.parse(readFileSync(join(dir, `${image}.metadata.json`), 'utf8'));
  const digest = metadata['containerimage.digest'];
  const hash = createHash('sha256');
  // Read in bounded chunks so large OCI archives do not exhaust runner memory.
  const { openSync, readSync, closeSync } = await import('node:fs');
  const fd = openSync(join(dir, `${image}.oci.tar`), 'r');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let bytes;
    while ((bytes = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, bytes));
  } finally { closeSync(fd); }
  archives[image] = { file: `${image}.oci.tar`, sha256: hash.digest('hex') };
  entries.push({ image, digest });
}
const manifest = createImageManifest({ repository: process.env.RELEASE_REPOSITORY,
  commit: process.env.RELEASE_COMMIT, candidateId: process.env.RELEASE_CANDIDATE_ID,
  candidateRunId: process.env.RELEASE_CANDIDATE_RUN_ID, bundleDigest: process.env.RELEASE_BUNDLE_DIGEST,
  version: process.env.RELEASE_VERSION }, entries);
const runAttempt = process.env.RELEASE_RUN_ATTEMPT;
if (!/^\d+$/.test(runAttempt ?? '')) throw new Error('Invalid workflow run attempt');
writeFileSync(join(dir, 'oci-sidecar.json'), `${JSON.stringify({ ...manifest, runAttempt, archives }, null, 2)}\n`);
