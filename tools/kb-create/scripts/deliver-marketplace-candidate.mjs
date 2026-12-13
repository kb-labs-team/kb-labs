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
  releaseConfig,
  fetchImpl = fetch,
  publishPackage = publishWithNpm,
  retryDelayMs = 1000,
  maxAttempts = 6,
}) {
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(tag ?? '')) throw new Error('Marketplace candidate publish tag is invalid');
  const stageDirectory = resolve(artifactsDir);
  const manifestPath = join(stageDirectory, 'marketplace-release-manifest.json');
  const verified = readMarketplaceReleaseManifest({
    path: manifestPath,
    artifactsDir: stageDirectory,
    platformArtifactsDir,
    expectedCandidate: candidate,
    expectedMarketplacePackages: releaseConfig.marketplacePackages,
    configuredAdapters: configuredAdapterPackageNames(releaseConfig.adapters),
    marketplaceSources: releaseConfig.marketplaceSources,
  });
  const source = releaseConfig.marketplaceSources[0];
  const registry = new URL(source.url);
  if (expectedRegistry && normalizeRegistry(expectedRegistry) !== normalizeRegistry(registry.href)) {
    throw new Error('Marketplace source does not match the selected release channel registry');
  }
  const stageEntries = JSON.parse(readFileSync(join(stageDirectory, 'manifest.json'), 'utf8'));
  const stageByName = new Map(stageEntries.map(item => [item.name, item]));
  const pinsByPackage = new Map(verified.marketplaceDefaults.map(pin => [pin.package, pin]));
  const platformDependencies = await verifyMarketplacePlatformRuntimeDependencies({
    artifactsDir: stageDirectory,
    platformArtifactsDir,
    candidate,
    releaseConfig,
    fetchImpl,
    retryDelayMs,
    maxAttempts,
  });
  const results = [];

  for (const adapter of verified.adapters) {
    const staged = stageByName.get(adapter.package);
    if (!staged) throw new Error(`verified Marketplace stage is missing adapter package ${adapter.package}`);
    const tarballPath = join(stageDirectory, staged.tarball);
    const bytes = readFileSync(tarballPath);
    const expectedSHA = createHash('sha256').update(bytes).digest('hex');
    const expectedIntegrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    if (expectedSHA !== adapter.sha256.toLowerCase()) throw new Error(`Marketplace bytes changed after verification for ${adapter.package}`);
    const pin = pinsByPackage.get(adapter.package);
    if (pin && (pin.sha256.toLowerCase() !== expectedSHA || pin.integrity !== expectedIntegrity)) {
      throw new Error(`Marketplace default pin does not match verified bytes for ${adapter.package}`);
    }

    const existing = await registryDigest({ registry, packageName: adapter.package, version: adapter.version, fetchImpl });
    if (existing) {
      assertSameRegistryBytes(adapter.package, expectedSHA, expectedIntegrity, existing);
      results.push({ package: adapter.package, version: adapter.version, status: 'already-published' });
      continue;
    }

    try {
      await publishPackage({ tarballPath, packageName: adapter.package, version: adapter.version, registry: registry.href, tag });
    } catch (error) {
      const raced = await retryRegistryDigest({ registry, packageName: adapter.package, version: adapter.version, fetchImpl, retryDelayMs, maxAttempts });
      if (!raced) throw error;
      assertSameRegistryBytes(adapter.package, expectedSHA, expectedIntegrity, raced);
      results.push({ package: adapter.package, version: adapter.version, status: 'already-published' });
      continue;
    }

    const published = await retryRegistryDigest({ registry, packageName: adapter.package, version: adapter.version, fetchImpl, retryDelayMs, maxAttempts });
    if (!published) throw new Error(`Marketplace registry did not expose ${adapter.package}@${adapter.version} after publish`);
    assertSameRegistryBytes(adapter.package, expectedSHA, expectedIntegrity, published);
    results.push({ package: adapter.package, version: adapter.version, status: 'published' });
  }
  return { candidate: candidate.id, platformVersion: candidate.platformVersion, registry: registry.href, platformDependencies, results };
}

export async function verifyMarketplaceCandidateRegistry({
  artifactsDir,
  platformArtifactsDir,
  candidate,
  releaseConfig,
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
    configuredAdapters: configuredAdapterPackageNames(releaseConfig.adapters),
    marketplaceSources: releaseConfig.marketplaceSources,
  });
  const platformDependencies = await verifyMarketplacePlatformRuntimeDependencies({
    artifactsDir: stageDirectory,
    platformArtifactsDir,
    candidate,
    releaseConfig,
    fetchImpl,
    retryDelayMs,
    maxAttempts,
  });
  const registry = new URL(releaseConfig.marketplaceSources[0].url);
  const stageEntries = JSON.parse(readFileSync(join(stageDirectory, 'manifest.json'), 'utf8'));
  const stageByName = new Map(stageEntries.map(item => [item.name, item]));
  const results = [];
  for (const adapter of verified.adapters) {
    const staged = stageByName.get(adapter.package);
    if (!staged) throw new Error(`verified Marketplace stage is missing adapter package ${adapter.package}`);
    const bytes = readFileSync(join(stageDirectory, staged.tarball));
    const expectedSHA = createHash('sha256').update(bytes).digest('hex');
    const expectedIntegrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    const actual = await retryRegistryDigest({ registry, packageName: adapter.package, version: adapter.version, fetchImpl, retryDelayMs, maxAttempts });
    if (!actual) throw new Error(`Marketplace candidate package is missing from its registry: ${adapter.package}@${adapter.version}`);
    assertSameRegistryBytes(adapter.package, expectedSHA, expectedIntegrity, actual);
    results.push({ package: adapter.package, version: adapter.version, status: 'verified' });
  }
  return { candidate: candidate.id, platformVersion: candidate.platformVersion, registry: registry.href, adapters: verified.adapters, platformDependencies, results };
}

export async function verifyMarketplacePlatformRuntimeDependencies({
  artifactsDir,
  platformArtifactsDir,
  candidate,
  releaseConfig,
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
  const marketplaceAdapterNames = new Set(verified.adapters.map(adapter => adapter.package));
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
        if (marketplace && marketplaceAdapterNames.has(name)) {
          if (!semver.satisfies(marketplace.version, range, { includePrerelease: true })) {
            throw new Error(`${owner} requires Marketplace package ${name}@${range}, but candidate provides ${marketplace.version}`);
          }
          continue;
        }
        throw new Error(`${owner} requires internal package ${name}, which is absent from both candidate package sets`);
      }
    }
  };
  for (const adapter of verified.adapters) {
    const row = marketplaceRows.get(adapter.package);
    if (!row) throw new Error(`Marketplace stage is missing adapter package ${adapter.package}`);
    checkDependencies(adapter.package, marketplaceJSON.get(adapter.package));
  }
  const registry = new URL(releaseConfig.marketplaceSources[0].url);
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

async function retryRegistryDigest({ registry, packageName, version, fetchImpl, retryDelayMs, maxAttempts }) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const result = await registryDigest({ registry, packageName, version, fetchImpl });
    if (result) return result;
    if (attempt + 1 < maxAttempts) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
  }
  return undefined;
}

async function registryDigest({ registry, packageName, version, fetchImpl }) {
  const packagePath = packageName.startsWith('@') ? packageName.replace('/', '%2f') : packageName;
  const metadataURL = new URL(`${packagePath}/${encodeURIComponent(version)}`, ensureTrailingSlash(registry.href));
  const metadataResponse = await fetchImpl(metadataURL);
  if (metadataResponse.status === 404) return undefined;
  if (!metadataResponse.ok) throw new Error(`Marketplace registry metadata request failed for ${packageName}@${version}: HTTP ${metadataResponse.status}`);
  const metadata = await metadataResponse.json();
  const tarball = metadata?.dist?.tarball;
  if (typeof tarball !== 'string') throw new Error(`Marketplace registry metadata has no tarball for ${packageName}@${version}`);
  const tarballURL = new URL(tarball);
  if (tarballURL.origin !== registry.origin || tarballURL.username || tarballURL.password) {
    throw new Error(`Marketplace registry tarball URL is outside the configured source for ${packageName}@${version}`);
  }
  const bytesResponse = await fetchImpl(tarballURL);
  if (!bytesResponse.ok) throw new Error(`Marketplace registry tarball fetch failed for ${packageName}@${version}: HTTP ${bytesResponse.status}`);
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

function normalizeRegistry(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Marketplace delivery registry must be an absolute HTTP(S) URL without credentials, query, or fragment');
  }
  return url.href.replace(/\/$/, '');
}

function publishWithNpm({ tarballPath, packageName, version, registry, tag }) {
  const result = spawnSync('npm', ['publish', tarballPath, '--registry', registry, '--tag', tag, '--access', 'public'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    throw new Error(`npm publish failed for ${packageName}@${version} (exit ${result.status ?? 'unknown'})`);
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
  const result = await deliverMarketplaceCandidate({
    artifactsDir: required('--artifacts-dir'),
    platformArtifactsDir: required('--platform-artifacts-dir'),
    candidate: {
      id: required('--candidate-id'),
      commitSha: required('--commit-sha'),
      runId: required('--run-id'),
      platformVersion: required('--platform-version'),
    },
    tag: required('--tag'),
    expectedRegistry: required('--expected-registry'),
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
