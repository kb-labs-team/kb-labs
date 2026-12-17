import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { basename, join, relative, isAbsolute } from 'node:path';
import { load } from 'js-yaml';
import semver from 'semver';

const hash = (algorithm, bytes, encoding) => createHash(algorithm).update(bytes).digest(encoding);
function fileHash(path, algorithm, encoding) {
  const digest = createHash(algorithm);
  const fd = openSync(path, 'r');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let size;
    while ((size = readSync(fd, buffer)) > 0) digest.update(buffer.subarray(0, size));
  } finally { closeSync(fd); }
  return digest.digest(encoding);
}

function utcTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z'));
}
export function latestStableVersion(versions) {
  const stable = versions.filter(version => !semver.prerelease(version));
  return (stable.length ? stable : versions).slice().sort(semver.rcompare)[0];
}

// Experimental offline fixture. The caller must independently authenticate the
// lock and manifest and review the provenance of captured registry metadata.
// This component does not obtain metadata or enforce process network isolation.
export function loadOfflineDependencies({ directory, manifestPath, manifestSha256, lockPath, lockSha256 }) {
  const checked = (path, expected) => {
    if (!/^[a-f0-9]{64}$/.test(expected ?? '')) throw new Error('Trusted SHA-256 required');
    const bytes = readFileSync(path);
    if (hash('sha256', bytes, 'hex') !== expected) throw new Error('Offline input checksum mismatch');
    return bytes;
  };
  const lock = load(checked(lockPath, lockSha256).toString());
  const manifest = JSON.parse(checked(manifestPath, manifestSha256));
  if (String(lock.lockfileVersion) !== '9.0' || !Array.isArray(manifest.packages)) throw new Error('Invalid offline dependency inputs');
  const root = realpathSync(directory);
  const names = new Map();
  const files = new Map();
  const covered = new Set();
  const localFile = filename => {
    if (typeof filename !== 'string' || basename(filename) !== filename) throw new Error('Invalid offline filename');
    const path = realpathSync(join(root, filename));
    const rel = relative(root, path);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('Dependency outside offline directory');
    return path;
  };
  for (const row of manifest.packages) {
    if (!row || typeof row.name !== 'string' || row.name.startsWith('@kb-labs/') ||
        !/^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/.test(row.name) ||
        !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(row.version ?? '') ||
        typeof row.tarball !== 'string' || basename(row.tarball) !== row.tarball ||
        !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(row.integrity ?? '') ||
        !semver.valid(row.version) || !utcTimestamp(row.publishedAt)) throw new Error('Invalid offline dependency record');
    const locked = lock.packages?.[`${row.name}@${row.version}`]?.resolution?.integrity;
    if (locked !== row.integrity) throw new Error('Dependency integrity not present in lockfile');
    const path = localFile(row.tarball);
    // Metadata is captured separately from the registry and pinned by the
    // reviewed manifest. The caller must authenticate that manifest itself.
    const metadataPath = localFile(row.metadata);
    if (!/^[a-f0-9]{64}$/.test(row.metadataSha256 ?? '') || fileHash(metadataPath, 'sha256', 'hex') !== row.metadataSha256) throw new Error('Offline metadata checksum mismatch');
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
    if (metadata.name !== row.name || metadata.time?.[row.version] !== row.publishedAt ||
        metadata.versions?.[row.version]?.dist?.integrity !== locked) throw new Error('Offline registry metadata mismatch');
    if (`sha512-${fileHash(path, 'sha512', 'base64')}` !== locked) throw new Error('Dependency tarball integrity mismatch');
    const pkg = JSON.parse(execFileSync('tar', ['-xOzf', path, 'package/package.json'], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }));
    if (pkg.name !== row.name || pkg.version !== row.version) throw new Error('Dependency package identity mismatch');
    const versions = names.get(row.name) ?? new Map();
    if (versions.has(row.version)) throw new Error('Duplicate offline dependency');
    const route = `/offline-tarballs/${fileHash(path, 'sha256', 'hex')}.tgz`;
    versions.set(row.version, { pkg, route, integrity: locked, publishedAt: row.publishedAt,
      shasum: fileHash(path, 'sha1', 'hex') });
    names.set(row.name, versions);
    files.set(route, { path, integrity: locked });
    covered.add(`${row.name}@${row.version}`);
  }
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (key.startsWith('@kb-labs/')) continue;
    if (!entry.resolution?.integrity?.startsWith('sha512-') || !covered.has(key)) {
      throw new Error(`Offline lock closure incomplete: ${key}`);
    }
  }
  return {
    // Undefined means a hard 404. There is no upstream fallback.
    lookup(path, origin) {
      if (files.has(path)) {
        const file = files.get(path);
        const body = readFileSync(file.path);
        if (`sha512-${hash('sha512', body, 'base64')}` !== file.integrity) throw new Error('Offline tarball changed');
        return { contentType: 'application/octet-stream', body };
      }
      const versions = names.get(path.replace(/^\//, ''));
      if (!versions) return undefined;
      const entries = [...versions.entries()];
      const allVersions = entries.map(([version]) => version);
      const latest = latestStableVersion(allVersions);
      return { contentType: 'application/json', body: Buffer.from(JSON.stringify({
        name: path.slice(1), 'dist-tags': { latest },
        time: Object.fromEntries(entries.map(([v, entry]) => [v, entry.publishedAt])),
        versions: Object.fromEntries(entries.map(([v, entry]) => [v, { ...entry.pkg,
          dist: { tarball: origin + entry.route, integrity: entry.integrity, shasum: entry.shasum } }])),
      })) };
    },
  };
}
