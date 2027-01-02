#!/usr/bin/env node

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';

const packagesDirectory = resolve(process.argv[2] ?? '');
const candidateDirectory = resolve(process.argv[3] ?? '');
const upstreamRegistry = process.argv[5];
const offline = process.env.KB_CANDIDATE_OFFLINE === '1';
const rawPublicOrigin = process.env.KB_CANDIDATE_REGISTRY_PUBLIC_ORIGIN?.trim() ?? '';
let publicOrigin = '';
let publicOriginExpectedPort = 0;
if (rawPublicOrigin) {
  let parsed;
  try {
    parsed = new URL(rawPublicOrigin);
  } catch {
    console.error('KB_CANDIDATE_REGISTRY_PUBLIC_ORIGIN must be a valid http:// URL');
    process.exit(2);
  }
  const hostnameValid = parsed.hostname === '127.0.0.1'
    || parsed.hostname === 'localhost'
    || /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(parsed.hostname);
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password
      || parsed.pathname !== '/' || parsed.search || parsed.hash || !hostnameValid) {
    console.error('KB_CANDIDATE_REGISTRY_PUBLIC_ORIGIN must be an http:// origin without credentials, path, query, or fragment');
    process.exit(2);
  }
  publicOrigin = parsed.origin;
  publicOriginExpectedPort = Number(parsed.port || 80);
}
if (!process.argv[2] || !process.argv[3] || (offline ? Boolean(upstreamRegistry) : !upstreamRegistry)) {
  console.error('package directory, candidate directory, and cached upstream registry URL are required');
  process.exit(2);
}
const offlineDependencies = offline ? (await import('./offline-candidate-dependencies.mjs')).loadOfflineDependencies({
  directory: process.env.KB_OFFLINE_DIRECTORY,
  manifestPath: process.env.KB_OFFLINE_MANIFEST,
  manifestSha256: process.env.KB_OFFLINE_MANIFEST_SHA256,
  lockPath: process.env.KB_OFFLINE_LOCK,
  lockSha256: process.env.KB_OFFLINE_LOCK_SHA256,
}) : undefined;
let packagesByDigest;
let packagesByName;
let packagesByPath;

function packageArtifacts() {
  if (packagesByDigest) return;
  packagesByDigest = new Map();
  packagesByName = new Map();
  packagesByPath = new Map();
  for (const filename of readdirSync(packagesDirectory).filter(name => name.endsWith('.tgz'))) {
    const path = join(packagesDirectory, filename);
    const data = readFileSync(path);
    const digest = createHash('sha256').update(data).digest('hex');
    packagesByDigest.set(digest, path);
    const manifest = JSON.parse(execFileSync('tar', ['-xOzf', path, 'package/package.json'], { encoding: 'utf8' }));
    const packagePath = `/${manifest.name}/-/${manifest.name.split('/').at(-1)}-${manifest.version}.tgz`;
    const versionEntry = {
      ...manifest,
      name: manifest.name,
      version: manifest.version,
      dist: {
        tarball: packagePath,
        shasum: createHash('sha1').update(data).digest('hex'),
        integrity: `sha512-${createHash('sha512').update(data).digest('base64')}`,
      },
    };
    const versions = packagesByName.get(manifest.name) ?? new Map();
    versions.set(manifest.version, versionEntry);
    packagesByName.set(manifest.name, versions);
    packagesByPath.set(packagePath, path);
  }
}

function releaseArtifacts(value, entries = []) {
  if (Array.isArray(value)) {
    for (const item of value) releaseArtifacts(item, entries);
  } else if (value && typeof value === 'object') {
    if (typeof value.tarball === 'string' ||
        (typeof value.url === 'string' && typeof value.filename === 'string' && typeof value.sha256 === 'string')) {
      entries.push(value);
    }
    for (const child of Object.values(value)) releaseArtifacts(child, entries);
  }
  return entries;
}

const server = createServer(async (request, response) => {
  const registryOrigin = () => publicOrigin || `http://127.0.0.1:${server.address().port}`;
  const requestUrl = new URL(request.url, 'http://127.0.0.1');
  const requestedPath = requestUrl.pathname;
  // Corepack provisions pnpm into the install-owned cache. The smoke image
  // supplies the pinned npm metadata and original tarball for this route.
  if (offline && ['/pnpm', '/pnpm/11.4.0', '/offline-toolchain/pnpm.tgz'].includes(requestedPath)) {
    const metadataPath = process.env.KB_RC_PNPM_METADATA;
    const tarballPath = process.env.KB_RC_PNPM_TARBALL;
    if (!metadataPath || !tarballPath) { response.writeHead(404).end(); return; }
    if (requestedPath === '/offline-toolchain/pnpm.tgz') {
      response.writeHead(200, {'content-type':'application/octet-stream'}).end(readFileSync(tarballPath));
      return;
    }
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
    metadata.dist.tarball = `${registryOrigin()}/offline-toolchain/pnpm.tgz`;
    const body = requestedPath === '/pnpm' ? {name:'pnpm', 'dist-tags':{latest:'11.4.0'}, versions:{'11.4.0':metadata}} : metadata;
    response.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(body));
    return;
  }
  const decodedPath = decodeURIComponent(requestedPath);
  if (request.method !== 'GET') {
    response.writeHead(404).end();
    return;
  }
  // Binary source URLs retain only the release tag and asset filename.
  if (offline && /^\/v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?-binaries\/[A-Za-z0-9][A-Za-z0-9.+_-]*$/.test(requestedPath)) {
    const indexPath = join(candidateDirectory, 'release-index.json');
    if (!existsSync(indexPath)) { response.writeHead(404).end(); return; }
    const matches = releaseArtifacts(JSON.parse(readFileSync(indexPath, 'utf8'))).filter(item => {
      if (!item.url || !item.filename || !item.sha256) return false;
      const parts = new URL(item.url).pathname.split('/').filter(Boolean);
      return requestedPath === '/' + parts.slice(-2).join('/') && parts.at(-1) === item.filename;
    });
    if (matches.length !== 1 || !/^[a-f0-9]{64}$/.test(matches[0].sha256)) {
      response.writeHead(404).end(); return;
    }
    const file = join(candidateDirectory, 'binaries', matches[0].filename);
    if (!existsSync(file)) { response.writeHead(404).end(); return; }
    const bytes = readFileSync(file);
    if (createHash('sha256').update(bytes).digest('hex') !== matches[0].sha256) {
      response.writeHead(404).end(); return;
    }
    response.writeHead(200, {'content-type':'application/octet-stream'}).end(bytes);
    return;
  }
  const releaseIndex = join(candidateDirectory, 'release-index.json');
  if (!existsSync(releaseIndex)) {
    response.writeHead(404).end();
    return;
  }
  const entries = releaseArtifacts(JSON.parse(readFileSync(releaseIndex, 'utf8')));
  packageArtifacts();
  const packageName = decodedPath.replace(/^\//, '');
  const versions = packagesByName.get(packageName);
  if (versions) {
    const sortedVersions = [...versions.keys()].sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
    const latest = sortedVersions.at(-1);
    const canary = sortedVersions.filter((version) => version.includes('-canary.')).at(-1);
    const distTags = canary ? { latest, canary } : { latest };
    const metadata = {
      name: packageName,
      'dist-tags': distTags,
      versions: Object.fromEntries([...versions].map(([version, entry]) => [version, {
        ...entry,
        dist: { ...entry.dist, tarball: `${registryOrigin()}${entry.dist.tarball}` },
      }])),
    };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(metadata));
    return;
  }
  const packageArtifact = packagesByPath.get(decodedPath);
  if (packageArtifact) {
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    createReadStream(packageArtifact).pipe(response);
    return;
  }
  const entry = entries.find(item => {
    const artifactUrl = item.tarball ?? item.url;
    return typeof artifactUrl === 'string' && new URL(artifactUrl).pathname === requestedPath;
  });
  if (!entry) {
    if (offline) {
      const result = offlineDependencies.lookup(decodedPath, registryOrigin());
      if (!result) response.writeHead(404).end();
      else response.writeHead(200, { 'content-type': result.contentType }).end(result.body);
      return;
    }
    const upstreamUrl = new URL(requestUrl.pathname + requestUrl.search, upstreamRegistry);
    const upstream = await fetch(upstreamUrl);
    const headers = {};
    for (const name of ['content-type', 'cache-control', 'etag', 'last-modified']) {
      const value = upstream.headers.get(name);
      if (value) headers[name] = value;
    }
    response.writeHead(upstream.status, headers);
    if (upstream.body) {
      for await (const chunk of upstream.body) response.write(chunk);
    }
    response.end();
    return;
  }
  let artifact;
  if (!entry.tarball) {
    const artifactURL = new URL(entry.url);
    let pathSegments;
    try {
      pathSegments = decodeURIComponent(artifactURL.pathname).split('/').filter(Boolean);
    } catch {
      response.writeHead(404).end();
      return;
    }
    const tail = pathSegments.slice(-3);
    const safeRouteSegment = value => typeof value === 'string'
      && /^[A-Za-z0-9][A-Za-z0-9.+_-]*$/.test(value);
    let relativePath = basename(requestedPath);
    if (tail[0] === 'binaries' || tail[0] === 'checksum-corrupt') {
      if (!safeRouteSegment(entry.version) || !safeRouteSegment(entry.filename)
          || basename(entry.filename) !== entry.filename) {
        response.writeHead(404).end();
        return;
      }
      if (tail[0] === 'binaries'
          && tail[1] === entry.version && tail[2] === entry.filename) {
        relativePath = join('binaries', entry.version, entry.filename);
      } else if (tail[0] === 'checksum-corrupt'
          && tail[1] === `${entry.version}-bad-checksum` && tail[2] === entry.filename) {
        relativePath = join('checksum-corrupt', tail[1], entry.filename);
      } else {
        response.writeHead(404).end();
        return;
      }
    }
    const candidatePath = resolve(candidateDirectory, relativePath);
    if (candidatePath === candidateDirectory || !candidatePath.startsWith(`${candidateDirectory}${sep}`)) {
      response.writeHead(404).end();
      return;
    }
    artifact = candidatePath;
  } else {
    artifact = packagesByDigest.get(entry.sha256);
  }
  if (!artifact || !existsSync(artifact)) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'content-type': 'application/octet-stream' });
  createReadStream(artifact).pipe(response);
});
server.listen(Number(process.argv[4] ?? 0), '127.0.0.1', () => {
  const address = server.address();
  if (publicOrigin && publicOriginExpectedPort !== address.port) {
    console.error(`KB_CANDIDATE_REGISTRY_PUBLIC_ORIGIN port ${publicOriginExpectedPort} does not match bound port ${address.port}`);
    server.close(() => process.exit(2));
    return;
  }
  process.stdout.write(`${publicOrigin || `http://127.0.0.1:${address.port}`}\n`);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
