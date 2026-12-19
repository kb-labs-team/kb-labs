#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { readPlatformReleaseConfig } from './platform-release-config.mjs';
import { configuredAdapterPackageNames, readMarketplaceReleaseManifest } from './marketplace-release-manifest.mjs';
import { readMarketplacePackageJSON } from './marketplace-release-artifact.mjs';

export async function deliverMarketplaceCandidate({
  artifactsDir,
  platformArtifactsDir,
  candidate,
  tag,
  expectedRegistry,
  allowLoopbackRegistry = false,
  releaseConfig,
  fetchImpl = fetch,
  publishPackage = publishWithNpm,
  retryDelayMs = 1000,
  maxAttempts = 6,
}) {
  if (!/^candidate-[a-z0-9][a-z0-9._-]{0,127}$/.test(tag ?? '')) {
    throw new Error('Marketplace delivery requires a candidate-* dist-tag; release channel tags are promoted separately');
  }
  const stageDirectory = resolve(artifactsDir);
  const manifestPath = join(stageDirectory, 'marketplace-release-manifest.json');
  const verified = readMarketplaceReleaseManifest({
    path: manifestPath,
    artifactsDir: stageDirectory,
    platformArtifactsDir,
    expectedCandidate: candidate,
    expectedMarketplacePackages: releaseConfig.marketplacePackages,
    expectedMarketplacePlugins: releaseConfig.marketplacePlugins,
    configuredAdapters: configuredAdapterPackageNames(releaseConfig.adapters),
    marketplaceSources: releaseConfig.marketplaceSources,
  });
  const registry = selectedMarketplaceRegistry(releaseConfig, expectedRegistry, allowLoopbackRegistry);
  const stageEntries = JSON.parse(readFileSync(join(stageDirectory, 'manifest.json'), 'utf8'));
  const stageByName = new Map(stageEntries.map(item => [item.name, item]));
  const pinsByPackage = new Map(verified.marketplaceDefaults.map(pin => [pin.package, pin]));
  const marketplacePackages = verifiedMarketplacePackageSet(verified, stageEntries);
  const platformDependencies = await verifyMarketplacePlatformRuntimeDependencies({
    artifactsDir: stageDirectory,
    platformArtifactsDir,
    candidate,
    releaseConfig,
    registry,
    fetchImpl,
    retryDelayMs,
    maxAttempts,
  });
  const publishPlan = [];

  // Validate every local archive and inspect every existing registry version
  // before the first npm publish can move the candidate dist-tag.
  for (const packageRecord of marketplacePackages) {
    const staged = stageByName.get(packageRecord.package);
    if (!staged) throw new Error(`verified Marketplace stage is missing owned package ${packageRecord.package}`);
    const tarballPath = join(stageDirectory, staged.tarball);
    const bytes = readFileSync(tarballPath);
    const expectedSHA = createHash('sha256').update(bytes).digest('hex');
    const expectedIntegrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    if (expectedSHA !== packageRecord.sha256.toLowerCase()) throw new Error(`Marketplace bytes changed after verification for ${packageRecord.package}`);
    if (packageRecord.integrity && packageRecord.integrity !== expectedIntegrity) {
      throw new Error(`Marketplace runtime dependency integrity does not match verified bytes for ${packageRecord.package}`);
    }
    const pin = pinsByPackage.get(packageRecord.package);
    if (pin && (pin.sha256.toLowerCase() !== expectedSHA || pin.integrity !== expectedIntegrity)) {
      throw new Error(`Marketplace default pin does not match verified bytes for ${packageRecord.package}`);
    }

    const existing = await registryDigest({ registry, packageName: packageRecord.package, version: packageRecord.version, fetchImpl });
    if (existing) assertSameRegistryBytes(packageRecord.package, expectedSHA, expectedIntegrity, existing);
    publishPlan.push({ ...packageRecord, tarballPath, expectedSHA, expectedIntegrity, alreadyPublished: Boolean(existing) });
  }

  const results = [];
  for (const packageRecord of publishPlan) {
    if (packageRecord.alreadyPublished) {
      results.push({ package: packageRecord.package, version: packageRecord.version, status: 'already-published' });
      continue;
    }

    // Recheck immediately before publishing to catch a version written after
    // preflight. npm publishes one package at a time, so concurrent writes
    // cannot be made transactional; the stable release tag is never set here.
    const racedBeforePublish = await registryDigest({ registry, packageName: packageRecord.package, version: packageRecord.version, fetchImpl });
    if (racedBeforePublish) {
      assertSameRegistryBytes(packageRecord.package, packageRecord.expectedSHA, packageRecord.expectedIntegrity, racedBeforePublish);
      results.push({ package: packageRecord.package, version: packageRecord.version, status: 'already-published' });
      continue;
    }

    try {
      await publishPackage({ tarballPath: packageRecord.tarballPath, packageName: packageRecord.package, version: packageRecord.version, registry: registry.href, tag });
    } catch (error) {
      const raced = await retryRegistryDigest({ registry, packageName: packageRecord.package, version: packageRecord.version, fetchImpl, retryDelayMs, maxAttempts });
      if (!raced) throw error;
      assertSameRegistryBytes(packageRecord.package, packageRecord.expectedSHA, packageRecord.expectedIntegrity, raced);
      results.push({ package: packageRecord.package, version: packageRecord.version, status: 'already-published' });
      continue;
    }

    const published = await retryRegistryDigest({ registry, packageName: packageRecord.package, version: packageRecord.version, fetchImpl, retryDelayMs, maxAttempts });
    if (!published) throw new Error(`Marketplace registry did not expose ${packageRecord.package}@${packageRecord.version} after publish`);
    assertSameRegistryBytes(packageRecord.package, packageRecord.expectedSHA, packageRecord.expectedIntegrity, published);
    results.push({ package: packageRecord.package, version: packageRecord.version, status: 'published' });
  }
  return { candidate: candidate.id, platformVersion: candidate.platformVersion, registry: registry.href, adapters: verified.adapters, plugins: verified.plugins ?? [], platformDependencies, results };
}

export function marketplacePromotionArtifacts(verified, platformArtifacts) {
  const artifacts = [...platformArtifacts];
  const existingNames = new Set(artifacts.map(artifact => artifact.name));
  for (const root of [...(verified.adapters ?? []), ...(verified.plugins ?? [])]) {
    if (!root || typeof root.package !== 'string' || typeof root.version !== 'string') {
      throw new Error('verified Marketplace promotion root has an incomplete package identity');
    }
    if (existingNames.has(root.package)) {
      throw new Error(`Marketplace root ${root.package} is also present in the platform candidate bundle`);
    }
    artifacts.push({ name: root.package, version: root.version });
    existingNames.add(root.package);
  }
  return artifacts;
}

export async function verifyPlatformCandidateRegistry({ candidate, registry, fetchImpl = fetch, retryDelayMs = 1000, maxAttempts = 6 }) {
  for (const artifact of candidate.artifacts) {
    const bytes = readFileSync(join(candidate.artifactsDir, artifact.tarball));
    const expectedIntegrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    const actual = await retryRegistryDigest({ registry, packageName: artifact.name, version: artifact.version, fetchImpl, retryDelayMs, maxAttempts });
    if (!actual) throw new Error(`Platform candidate package is missing from its registry: ${artifact.name}@${artifact.version}`);
    assertSameRegistryBytes(artifact.name, artifact.sha256, expectedIntegrity, actual);
  }
}

export async function verifyMarketplaceCandidateRegistry({
  artifactsDir,
  platformArtifactsDir,
  candidate,
  releaseConfig,
  expectedRegistry,
  allowLoopbackRegistry = false,
  fetchImpl = fetch,
  retryDelayMs = 1000,
  maxAttempts = 6,
}) {
  const stageDirectory = resolve(artifactsDir);
  const verified = readMarketplaceReleaseManifest({
    path: join(stageDirectory, 'marketplace-release-manifest.json'),
    artifactsDir: stageDirectory,
    platformArtifactsDir,
    expectedCandidate: candidate,
    expectedMarketplacePackages: releaseConfig.marketplacePackages,
    expectedMarketplacePlugins: releaseConfig.marketplacePlugins,
    configuredAdapters: configuredAdapterPackageNames(releaseConfig.adapters),
    marketplaceSources: releaseConfig.marketplaceSources,
  });
  const registry = selectedMarketplaceRegistry(releaseConfig, expectedRegistry, allowLoopbackRegistry);
  const platformDependencies = await verifyMarketplacePlatformRuntimeDependencies({
    artifactsDir: stageDirectory,
    platformArtifactsDir,
    candidate,
    releaseConfig,
    registry,
    fetchImpl,
    retryDelayMs,
    maxAttempts,
  });
  const stageEntries = JSON.parse(readFileSync(join(stageDirectory, 'manifest.json'), 'utf8'));
  const stageByName = new Map(stageEntries.map(item => [item.name, item]));
  const marketplacePackages = verifiedMarketplacePackageSet(verified, stageEntries);
  const results = [];
  for (const packageRecord of marketplacePackages) {
    const staged = stageByName.get(packageRecord.package);
    if (!staged) throw new Error(`verified Marketplace stage is missing owned package ${packageRecord.package}`);
    const bytes = readFileSync(join(stageDirectory, staged.tarball));
    const expectedSHA = createHash('sha256').update(bytes).digest('hex');
    const expectedIntegrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    if (expectedSHA !== packageRecord.sha256.toLowerCase() || (packageRecord.integrity && packageRecord.integrity !== expectedIntegrity)) {
      throw new Error(`Marketplace candidate package bytes differ from verified runtime dependency evidence for ${packageRecord.package}`);
    }
    const actual = await retryRegistryDigest({ registry, packageName: packageRecord.package, version: packageRecord.version, fetchImpl, retryDelayMs, maxAttempts });
    if (!actual) throw new Error(`Marketplace candidate package is missing from its registry: ${packageRecord.package}@${packageRecord.version}`);
    assertSameRegistryBytes(packageRecord.package, expectedSHA, expectedIntegrity, actual);
    results.push({ package: packageRecord.package, version: packageRecord.version, status: 'verified' });
  }
  return { candidate: candidate.id, platformVersion: candidate.platformVersion, registry: registry.href, adapters: verified.adapters, plugins: verified.plugins ?? [], platformDependencies, results };
}

function verifiedMarketplacePackageSet(verified, stageEntries) {
  if (!Array.isArray(stageEntries)) throw new Error('verified Marketplace stage manifest must be an array');
  const expected = new Map();
  const runtimeEdges = [];
  const add = row => {
    if (!row || typeof row.package !== 'string' || typeof row.version !== 'string' || !/^[a-f0-9]{64}$/i.test(row.sha256 ?? '')) {
      throw new Error('verified Marketplace package projection contains incomplete exact package identity');
    }
    const identity = { package: row.package, version: row.version, sha256: row.sha256.toLowerCase(), integrity: row.integrity, owner: row.owner ?? 'marketplace' };
    const previous = expected.get(row.package);
    if (previous && (previous.version !== identity.version || previous.sha256 !== identity.sha256 ||
        (previous.integrity && identity.integrity && previous.integrity !== identity.integrity))) {
      throw new Error(`verified Marketplace package projection has conflicting exact identities for ${row.package}`);
    }
    if (previous) {
      if (previous.owner === 'platform' || identity.owner === 'platform') identity.owner = 'platform';
      identity.integrity ??= previous.integrity;
    }
    expected.set(row.package, identity);
  };
  const roots = [...verified.adapters, ...(verified.plugins ?? [])];
  for (const root of roots) {
    add({ package: root.package, version: root.version, sha256: root.sha256, owner: 'marketplace' });
    if (!Array.isArray(root.runtimeDependencies)) throw new Error(`verified Marketplace root ${root.package} is missing runtime dependency projection`);
    for (const dependency of root.runtimeDependencies) {
      if (typeof dependency.from !== 'string' || dependency.from.length === 0) {
        throw new Error(`verified Marketplace dependency ${dependency.package} is missing its source package`);
      }
      if (!['platform', 'marketplace'].includes(dependency.owner)) {
        throw new Error(`verified Marketplace dependency ${dependency.package} has an invalid owner`);
      }
      if (dependency.owner === 'marketplace' && !dependency.source) {
        throw new Error(`Marketplace-owned runtime dependency ${dependency.package} is missing its verified source`);
      }
      if (dependency.owner === 'platform' && dependency.source !== undefined) {
        throw new Error(`platform-owned runtime dependency ${dependency.package} must not declare a Marketplace source`);
      }
      runtimeEdges.push(dependency);
      add(dependency);
    }
  }
  for (const dependency of runtimeEdges) {
    if (!expected.has(dependency.from)) {
      throw new Error(`verified Marketplace dependency edge has an unknown owner package ${dependency.from}`);
    }
  }

  const stageByName = new Map();
  for (const row of stageEntries) {
    if (!row || typeof row.name !== 'string' || stageByName.has(row.name)) {
      throw new Error('verified Marketplace stage manifest contains an invalid or duplicate package');
    }
    stageByName.set(row.name, row);
  }
  if (stageByName.size !== expected.size || [...stageByName.keys()].some(packageName => !expected.has(packageName))) {
    throw new Error('Marketplace stage package set contains an extra or missing package outside the verified runtime dependency projection');
  }
  for (const [packageName, identity] of expected) {
    const staged = stageByName.get(packageName);
    if (staged.version !== identity.version || staged.sha256?.toLowerCase() !== identity.sha256) {
      throw new Error(`Marketplace stage package ${packageName} differs from its verified runtime dependency identity`);
    }
  }
  return [...expected.values()].filter(row => row.owner !== 'platform').sort((a, b) => a.package.localeCompare(b.package));
}

export async function verifyMarketplacePlatformRuntimeDependencies({
  artifactsDir,
  platformArtifactsDir,
  candidate,
  releaseConfig,
  registry = new URL(releaseConfig.marketplaceSources[0].url),
  fetchImpl = fetch,
  retryDelayMs = 1000,
  maxAttempts = 6,
}) {
  if (!platformArtifactsDir) throw new Error('verified platform candidate npm artifacts are required before Marketplace delivery');
  const marketplaceDir = resolve(artifactsDir);
  const platformDir = resolve(platformArtifactsDir);
  const verified = readMarketplaceReleaseManifest({
    path: join(marketplaceDir, 'marketplace-release-manifest.json'),
    artifactsDir: marketplaceDir,
    platformArtifactsDir: platformDir,
    expectedCandidate: candidate,
    expectedMarketplacePackages: releaseConfig.marketplacePackages,
    expectedMarketplacePlugins: releaseConfig.marketplacePlugins,
    configuredAdapters: configuredAdapterPackageNames(releaseConfig.adapters),
    marketplaceSources: releaseConfig.marketplaceSources,
  });
  const marketplaceStage = readJSON(join(marketplaceDir, 'manifest.json'), 'Marketplace stage manifest');
  const platformStage = readJSON(join(platformDir, 'manifest.json'), 'platform candidate npm manifest');
  if (!Array.isArray(marketplaceStage) || !Array.isArray(platformStage)) throw new Error('candidate package manifests must be arrays');
  const marketplaceRows = new Map(marketplaceStage.map(row => [row.name, row]));
  const platformRows = new Map();
  const platformJSON = new Map();
  for (const row of platformStage) {
    verifyArtifactBytes(platformDir, row, 'platform candidate');
    platformRows.set(row.name, row);
    const packageJSON = readMarketplacePackageJSON(join(platformDir, row.tarball), row.name);
    if (packageJSON.name !== row.name || packageJSON.version !== row.version) {
      throw new Error(`platform candidate artifact identity/version differs from its manifest for ${row.name}`);
    }
    platformJSON.set(row.name, packageJSON);
  }
  const marketplaceJSON = new Map();
  for (const row of marketplaceStage) marketplaceJSON.set(row.name, readMarketplacePackageJSON(join(marketplaceDir, row.tarball), row.name));
  const requiredPlatform = new Set();
  const visitedPlatform = new Set();
  const checkDependencies = (owner, packageJSON) => {
    const optionalPeers = new Set(Object.entries(packageJSON.peerDependenciesMeta ?? {})
      .filter(([, metadata]) => metadata?.optional === true).map(([name]) => name));
    const sections = ['dependencies', 'optionalDependencies', 'peerDependencies'];
    for (const section of sections) {
      for (const [name, range] of Object.entries(packageJSON[section] ?? {})) {
        if (section === 'peerDependencies' && optionalPeers.has(name)) continue;
        if (!name.startsWith('@kb-labs/')) continue;
        if (typeof range !== 'string' || range.startsWith('workspace:') || range.startsWith('link:') || !semver.validRange(range)) {
          throw new Error(`${owner} has an unresolved internal ${section} range for ${name}: ${String(range)}`);
        }
        const platform = platformRows.get(name);
        if (platform) {
          if (!semver.satisfies(platform.version, range, { includePrerelease: true })) {
            throw new Error(`${owner} requires ${name}@${range}, but candidate platform provides ${platform.version}`);
          }
          requiredPlatform.add(name);
          if (!visitedPlatform.has(name)) {
            visitedPlatform.add(name);
            checkDependencies(name, platformJSON.get(name));
          }
          continue;
        }
        const marketplace = marketplaceRows.get(name);
        if (marketplace) {
          if (!semver.satisfies(marketplace.version, range, { includePrerelease: true })) {
            throw new Error(`${owner} requires Marketplace package ${name}@${range}, but candidate provides ${marketplace.version}`);
          }
          continue;
        }
        throw new Error(`${owner} requires internal package ${name}, which is absent from both candidate package sets`);
      }
    }
  };
  for (const root of [...verified.adapters, ...(verified.plugins ?? [])]) {
    const row = marketplaceRows.get(root.package);
    if (!row) throw new Error(`Marketplace stage is missing Marketplace root package ${root.package}`);
    checkDependencies(root.package, marketplaceJSON.get(root.package));
  }
  const checked = [];
  for (const packageName of [...requiredPlatform].sort()) {
    const row = platformRows.get(packageName);
    const expectedSHA = row.sha256.toLowerCase();
    const expectedIntegrity = `sha512-${createHash('sha512').update(readFileSync(join(platformDir, row.tarball))).digest('base64')}`;
    const actual = await retryRegistryDigest({ registry, packageName, version: row.version, fetchImpl, retryDelayMs, maxAttempts });
    if (!actual) throw new Error(`Marketplace runtime dependency is missing from target registry: ${packageName}@${row.version}`);
    assertSameRegistryBytes(packageName, expectedSHA, expectedIntegrity, actual);
    checked.push({ package: packageName, version: row.version, sha256: expectedSHA });
  }
  return checked;
}

function verifyArtifactBytes(artifactsDir, artifact, label) {
  if (!artifact || typeof artifact.name !== 'string' || typeof artifact.version !== 'string' ||
      typeof artifact.tarball !== 'string' || !/^[a-f0-9]{64}$/i.test(artifact.sha256 ?? '')) {
    throw new Error(`${label} manifest contains an incomplete artifact identity`);
  }
  if (artifact.tarball.includes('\\') || artifact.tarball.startsWith('/')) throw new Error(`${label} tarball path is invalid for ${artifact.name}`);
  const path = resolve(artifactsDir, artifact.tarball);
  const relativePath = relative(artifactsDir, path);
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${sep}`) || basename(path) !== artifact.tarball.split('/').at(-1)) {
    throw new Error(`${label} tarball path escapes its artifact directory for ${artifact.name}`);
  }
  const bytes = readFileSync(path);
  if (createHash('sha256').update(bytes).digest('hex') !== artifact.sha256.toLowerCase()) {
    throw new Error(`${label} artifact bytes differ from manifest for ${artifact.name}@${artifact.version}`);
  }
}

function readJSON(path, label) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { throw new Error(`cannot read ${label}: ${error.message}`); }
}

function isTransientRegistryError(error) {
  if (error?.retryable === false) return false;
  if (error?.retryable === true) return true;
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return true;
  if (error instanceof TypeError) return true;
  const code = error?.code ?? error?.cause?.code ?? '';
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH'].includes(code)) return true;
  return false;
}

export async function retryRegistryDigest({ registry, packageName, version, fetchImpl, retryDelayMs, maxAttempts }) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const result = await registryDigest({ registry, packageName, version, fetchImpl });
      if (result) return result;
    } catch (error) {
      if (!isTransientRegistryError(error) || attempt + 1 >= maxAttempts) throw error;
    }
    if (attempt + 1 < maxAttempts) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
  }
  return undefined;
}

async function registryDigest({ registry, packageName, version, fetchImpl }) {
  const packagePath = packageName.startsWith('@') ? packageName.replace('/', '%2f') : packageName;
  const metadataURL = new URL(`${packagePath}/${encodeURIComponent(version)}`, ensureTrailingSlash(registry.href));
  const metadataResponse = await fetchImpl(metadataURL, { signal: AbortSignal.timeout(30_000) });
  if (metadataResponse.status === 404) return undefined;
  if (!metadataResponse.ok) {
    const retryable = metadataResponse.status === 429 || (metadataResponse.status >= 500 && metadataResponse.status < 600);
    throw Object.assign(new Error(`Marketplace registry metadata request failed for ${packageName}@${version}: HTTP ${metadataResponse.status}`), { retryable });
  }
  const metadata = await metadataResponse.json();
  const tarball = metadata?.dist?.tarball;
  if (typeof tarball !== 'string') throw Object.assign(new Error(`Marketplace registry metadata has no tarball for ${packageName}@${version}`), { retryable: false });
  const tarballURL = new URL(tarball);
  if (tarballURL.origin !== registry.origin || tarballURL.username || tarballURL.password) {
    throw Object.assign(new Error(`Marketplace registry tarball URL is outside the configured source for ${packageName}@${version}`), { retryable: false });
  }
  const bytesResponse = await fetchImpl(tarballURL, { signal: AbortSignal.timeout(30_000) });
  if (!bytesResponse.ok) {
    const retryable = bytesResponse.status === 429 || (bytesResponse.status >= 500 && bytesResponse.status < 600);
    throw Object.assign(new Error(`Marketplace registry tarball fetch failed for ${packageName}@${version}: HTTP ${bytesResponse.status}`), { retryable });
  }
  const bytes = Buffer.from(await bytesResponse.arrayBuffer());
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  };
}

function assertSameRegistryBytes(packageName, expectedSHA, expectedIntegrity, actual) {
  if (actual.sha256 !== expectedSHA || actual.integrity !== expectedIntegrity) {
    throw new Error(`Marketplace registry bytes conflict with candidate for ${packageName}; refusing to publish or promote a different digest`);
  }
}

function ensureTrailingSlash(value) {
  return value.endsWith('/') ? value : `${value}/`;
}

export function verifyMarketplaceBundleBinding(bundleDir, artifactsDir) {
  for (const filename of ['manifest.json', 'marketplace-release-manifest.json']) {
    const bound = readFileSync(join(bundleDir, 'marketplace', filename));
    const downloaded = readFileSync(join(artifactsDir, filename));
    if (!bound.equals(downloaded)) {
      throw new Error(`Marketplace artifact ${filename} differs from its manifest in the trusted candidate bundle`);
    }
  }
}

function selectedMarketplaceRegistry(releaseConfig, expectedRegistry, allowLoopbackRegistry) {
  const configured = normalizeRegistry(releaseConfig.marketplaceSources[0].url);
  const target = new URL(expectedRegistry ? normalizeRegistry(expectedRegistry) : configured);
  const loopback = allowLoopbackRegistry && target.protocol === 'http:' && target.hostname === '127.0.0.1';
  if (normalizeRegistry(target.href) !== configured && !loopback) {
    throw new Error('Marketplace source does not match the selected release channel registry');
  }
  return target;
}

function normalizeRegistry(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Marketplace delivery registry must be an absolute HTTP(S) URL without credentials, query, or fragment');
  }
  return url.href.replace(/\/$/, '');
}

function isTransientNpmPublishResult(result) {
  if (result?.error?.code === 'ETIMEDOUT' || result?.signal === 'SIGTERM' || result?.signal === 'SIGKILL') return true;
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH'].includes(result?.error?.code)) return true;
  const output = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`;
  if (/\b(?:E401|E403|E404|E409|EPUBLISHCONFLICT|ENEEDAUTH)\b/i.test(output)) return false;
  return /\b(?:E429|E500|E502|E503|E504|429|500|502|503|504|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN)\b|too many requests|bad gateway|service unavailable|gateway timeout|socket hang up/i.test(output);
}

export async function publishWithNpm({ tarballPath, packageName, version, registry, tag, spawnImpl = spawnSync, maxAttempts = 3, retryDelayMs = 2000 }) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const result = spawnImpl('npm', ['publish', tarballPath, '--registry', registry, '--tag', tag, '--access', 'public'], {
      encoding: 'utf8',
      timeout: 120_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.status === 0 && !result.error) return;
    if (attempt >= maxAttempts || !isTransientNpmPublishResult(result)) {
      throw new Error(`npm publish failed for ${packageName}@${version} (exit ${result.status ?? 'unknown'})`);
    }
    const delayMs = retryDelayMs * (2 ** (attempt - 1));
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
  }
}

function argument(args, name) {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

async function main(argv) {
  const required = name => {
    const result = argument(argv, name);
    if (!result) throw new Error(`${name} is required`);
    return result;
  };
  const configPath = resolve(argument(argv, '--release-config') ?? 'tools/kb-create/config/platform-release.jsonc');
  const releaseConfig = readPlatformReleaseConfig(configPath);
  const artifactsDir = required('--artifacts-dir');
  const bundleDir = required('--bundle-dir');
  verifyMarketplaceBundleBinding(bundleDir, artifactsDir);
  const result = await deliverMarketplaceCandidate({
    artifactsDir,
    platformArtifactsDir: join(bundleDir, 'npm'),
    candidate: {
      id: required('--candidate-id'),
      commitSha: required('--commit-sha'),
      runId: required('--run-id'),
      platformVersion: required('--platform-version'),
    },
    tag: required('--tag'),
    expectedRegistry: required('--expected-registry'),
    allowLoopbackRegistry: argv.includes('--allow-loopback-registry'),
    releaseConfig,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
