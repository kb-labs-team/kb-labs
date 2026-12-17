import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { IMAGE_NAMES, verifyImageManifest } from './create-image-manifest.mjs';

function hashFile(path) {
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular file');
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let size;
    while ((size = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, size));
  } finally { closeSync(fd); }
  return hash.digest('hex');
}

export function verifyOciSidecar(directory, trusted) {
  // trusted must come from an independently authenticated release decision.
  if (!/^[a-f0-9]{64}$/.test(trusted?.sidecarSha256 ?? '') || !/^\d+$/.test(trusted?.runAttempt ?? '')) {
    throw new Error('Independent sidecar digest and run attempt are required');
  }
  const sidecarPath = join(directory, 'oci-sidecar.json');
  if (hashFile(sidecarPath) !== trusted.sidecarSha256) throw new Error('Sidecar checksum mismatch');
  const manifest = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  verifyImageManifest(manifest, trusted);
  if (manifest.runAttempt !== trusted.runAttempt || !manifest.archives ||
      Object.keys(manifest.archives).length !== IMAGE_NAMES.length) throw new Error('Invalid sidecar identity or archive matrix');
  const verifier = fileURLToPath(new URL('./verify-oci-archive.py', import.meta.url));
  for (const image of IMAGE_NAMES) {
    const archive = manifest.archives[image];
    if (!archive || archive.file !== `${image}.oci.tar` || !/^[a-f0-9]{64}$/.test(archive.sha256 ?? '')) {
      throw new Error('Invalid archive entry');
    }
    const path = join(directory, archive.file);
    if (hashFile(path) !== archive.sha256) throw new Error(`Archive checksum mismatch: ${image}`);
    const digest = manifest.images[image].split('@')[1];
    execFileSync('python3', [verifier, path, digest], { stdio: 'pipe' });
  }
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [directory, evidence] = process.argv.slice(2);
  if (!directory || !evidence) throw new Error('Usage: verify-oci-sidecar.mjs <directory> <independently-trusted-evidence.json>');
  const trusted = JSON.parse(readFileSync(evidence, 'utf8'));
  const manifest = verifyOciSidecar(directory, trusted);
  if (process.argv[4] === '--json') {
    // Only return fields checked against the archive bytes. Sidecar extensions
    // and request data cannot add decisions or other claims to the receipt.
    const archives = Object.fromEntries(IMAGE_NAMES.map(name => {
      const { file, sha256 } = manifest.archives[name];
      return [name, { file, sha256 }];
    }));
    console.log(JSON.stringify({ images: manifest.images, archives }));
  } else {
    console.log('OCI sidecar verified against supplied evidence');
  }
}
