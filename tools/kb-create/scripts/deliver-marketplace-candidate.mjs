#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { configuredMarketplaceSources, readPlatformReleaseConfig } from './platform-release-config.mjs';
import { configuredAdapterPackageNames, readMarketplaceReleaseManifest } from './marketplace-release-manifest.mjs';
import { readMarketplacePackageJSON, selectMarketplaceCandidateSource, verifyIntegrity } from './marketplace-release-artifact.mjs';

const DEFAULT_VERIFY_CONCURRENCY = 8;
const PUBLIC_REGISTRY_VISIBILITY_DEADLINE_MS = 15 * 60_000;
const PUBLIC_REGISTRY_MAX_POLL_DELAY_MS = 30_000;
const PUBLISH_MAX_RETRIES = 4;
const HTTP_202_PATTERN = /\bHTTP\s+202\b|\b202\s+Accepted\b|\bstatus(?:\s+code)?\s*[:=]?\s*202\b|\baccepted\s+for\s+(?:async(?:hronous)?\s+)?processing\b|\bqueued\s+for\s+processing\b/i;
const RETRYABLE_PUBLISH_PATTERN = /\bE429\b|429 Too Many Requests|\bECONNRESET\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|socket hang up|network timeout/i;

function isLoopbackRegistry(registry) {
  return registry.hostname === '127.0.0.1' || registry.hostname === 'localhost' || registry.hostname === '::1' || registry.hostname === '[::1]';
}

function resolveVisibilityBudget(registry, { retryDelayMs, maxAttempts, visibilityDeadlineMs }) {
  if (visibilityDeadlineMs !== undefined) {
    return { deadlineMs: Date.now() + visibilityDeadlineMs, maxAttempts: undefined, retryDelayMs };
  }
  if (!isLoopbackRegistry(registry)) {
    return { deadlineMs: Date.now() + PUBLIC_REGISTRY_VISIBILITY_DEADLINE_MS, maxAttempts: undefined, retryDelayMs };
  }
  return { deadlineMs: undefined, maxAttempts, retryDelayMs };
}

async function mapWithConcurrency(items, concurrency, fn) {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.trunc(concurrency) || DEFAULT_VERIFY_CONCURRENCY, items.length));
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function deliverMarketplaceCandidate({
  artifactsDir,
  platformArtifactsDir,
  candidate,
  tag,
  expectedRegistry,
  allowLoopbackRegistry = false,
  allowCanaryRegistry = false,
  marketplaceSourceURL,
  marketplaceSourceMode,
  releaseConfig,
  fetchImpl = fetch,
  publishPackage = publishWithNpm,
  retryDelayMs = 1000,
  maxAttempts = 6,
  visibilityDeadlineMs,
  verifyConcurrency = DEFAULT_VERIFY_CONCURRENCY,
}) {
  if (!/^candidate-[a-z0-9][a-z0-9._-]{0,127}$/.test(tag ?? '')) {
    throw new Error('Marketplace delivery requires a candidate-* dist-tag; release channel tags are promoted separately');
  }
  const { registry, effectiveConfig } = await resolveDeliveryContext({
    releaseConfig,
    expectedRegistry,
    allowLoopbackRegistry,
    allowCanaryRegistry,
    marketplaceSourceURL,
    marketplaceSourceMode,
  });
  const stageDirectory = resolve(artifactsDir);
  const manifestPath = join(stageDirectory, 'marketplace-release-manifest.json');
  const verified = readMarketplaceReleaseManifest({
    path: manifestPath,
    artifactsDir: stageDirectory,
    platformArtifactsDir,
    expectedCandidate: candidate,
    expectedMarketplacePackages: effectiveConfig.marketplacePackages,
    expectedMarketplacePlugins: effectiveConfig.marketplacePlugins,
    configuredAdapters: configuredAdapterPackageNames(effectiveConfig.adapters),
    marketplaceSources: effectiveConfig.marketplaceSources,
  });
  const stageEntries = JSON.parse(readFileSync(join(stageDirectory, 'manifest.json'), 'utf8'));
  const stageByName = new Map(stageEntries.map(item => [item.name, item]));
  const pinsByPackage = new Map(verified.marketplaceDefaults.map(pin => [pin.package, pin]));
  const marketplacePackages = verifiedMarketplacePackageSet(verified, stageEntries);
  const platformDependencies = await verifyMarketplacePlatformRuntimeDependencies({
    artifactsDir: stageDirectory,
    platformArtifactsDir,
    candidate,
    releaseConfig: effectiveConfig,
    registry,
    fetchImpl,
    retryDelayMs,
    maxAttempts,
  });
  const publishPlan = [];

  // Validate every local archive and inspect every existing registry version
  // before the first npm publish can move the candidate dist-tag.
  const allowSha512 = selectMarketplaceCandidateSource(effectiveConfig.marketplaceSources).kind === 'npm';
  for (const packageRecord of marketplacePackages) {
    const staged = stageByName.get(packageRecord.package);
    if (!staged) throw new Error(`verified Marketplace stage is missing owned package ${packageRecord.package}`);
    const tarballPath = join(stageDirectory, staged.tarball);
    const bytes = readFileSync(tarballPath);
    const expectedSHA = createHash('sha256').update(bytes).digest('hex');
    const expectedIntegrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    if (expectedSHA !== packageRecord.sha256.toLowerCase()) throw new Error(`Marketplace bytes changed after verification for ${packageRecord.package}`);
    if (packageRecord.integrity && !verifyIntegrity(bytes, packageRecord.integrity, { allowSha512 })) {
      throw new Error(`Marketplace runtime dependency integrity does not match verified bytes for ${packageRecord.package}`);
    }
    const pin = pinsByPackage.get(packageRecord.package);
    if (pin && (pin.sha256.toLowerCase() !== expectedSHA || !verifyIntegrity(bytes, pin.integrity, { allowSha512 }))) {
      throw new Error(`Marketplace default pin does not match verified bytes for ${packageRecord.package}`);
    }

    const existing = await registryDigest({ registry, packageName: packageRecord.package, version: packageRecord.version, fetchImpl });
    if (existing) assertSameRegistryBytes(packageRecord.package, expectedSHA, expectedIntegrity, existing);
    publishPlan.push({ ...packageRecord, tarballPath, expectedSHA, expectedIntegrity, alreadyPublished: Boolean(existing) });
  }

  // Two-pass delivery:
  // Pass 1 submits every unpublished package (rechecking immediately before
  // each publish to catch races, with 202 acceptance and 429/transient retry
  // backoff) without blocking on per-package propagation waits.
  // Pass 2 verifies all submitted packages against the registry in bounded
  // parallel under one shared propagation budget (15 min default for public
  // registries; fast retries for loopback/unit tests).
  const results = new Array(publishPlan.length);
  const submitted = [];
  for (let i = 0; i < publishPlan.length; i += 1) {
    const packageRecord = publishPlan[i];
    if (packageRecord.alreadyPublished) {
      results[i] = { package: packageRecord.package, version: packageRecord.version, status: 'already-published' };
      continue;
    }

    // Recheck immediately before publishing to catch a version written after
    // preflight. npm publishes one package at a time, so concurrent writes
    // cannot be made transactional; the stable release tag is never set here.
    const racedBeforePublish = await registryDigest({ registry, packageName: packageRecord.package, version: packageRecord.version, fetchImpl });
    if (racedBeforePublish) {
      assertSameRegistryBytes(packageRecord.package, packageRecord.expectedSHA, packageRecord.expectedIntegrity, racedBeforePublish);
      results[i] = { package: packageRecord.package, version: packageRecord.version, status: 'already-published' };
      continue;
    }

    try {
      await publishPackage({ tarballPath: packageRecord.tarballPath, packageName: packageRecord.package, version: packageRecord.version, registry: registry.href, tag });
      submitted.push({ index: i, packageRecord });
    } catch (error) {
      const raced = await retryRegistryDigest({ registry, packageName: packageRecord.package, version: packageRecord.version, fetchImpl, retryDelayMs, maxAttempts });
      if (!raced) throw error;
      assertSameRegistryBytes(packageRecord.package, packageRecord.expectedSHA, packageRecord.expectedIntegrity, raced);
      results[i] = { package: packageRecord.package, version: packageRecord.version, status: 'already-published' };
    }
  }

  const budget = resolveVisibilityBudget(registry, { retryDelayMs, maxAttempts, visibilityDeadlineMs });
  await mapWithConcurrency(submitted, verifyConcurrency, async ({ index, packageRecord }) => {
    const published = await retryRegistryDigest({
      registry,
      packageName: packageRecord.package,
      version: packageRecord.version,
      fetchImpl,
      retryDelayMs: budget.retryDelayMs,
      maxAttempts: budget.maxAttempts,
      deadlineMs: budget.deadlineMs,
    });
    if (!published) throw new Error(`Marketplace registry did not expose ${packageRecord.package}@${packageRecord.version} after publish`);
    assertSameRegistryBytes(packageRecord.package, packageRecord.expectedSHA, packageRecord.expectedIntegrity, published);
    results[index] = { package: packageRecord.package, version: packageRecord.version, status: 'published' };
  });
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

export async function verifyPlatformCandidateRegistry({
  candidate,
  registry,
  fetchImpl = fetch,
  retryDelayMs = 1000,
  maxAttempts = 6,
  visibilityDeadlineMs,
  verifyConcurrency = DEFAULT_VERIFY_CONCURRENCY,
}) {
  const budget = resolveVisibilityBudget(registry, { retryDelayMs, maxAttempts, visibilityDeadlineMs });
  await mapWithConcurrency(candidate.artifacts, verifyConcurrency, async artifact => {
    const bytes = readFileSync(join(candidate.artifactsDir, artifact.tarball));
    const expectedIntegrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    const actual = await retryRegistryDigest({
      registry,
      packageName: artifact.name,
      version: artifact.version,
      fetchImpl,
      retryDelayMs: budget.retryDelayMs,
      maxAttempts: budget.maxAttempts,
      deadlineMs: budget.deadlineMs,
    });
    if (!actual) throw new Error(`Platform candidate package is missing from its registry: ${artifact.name}@${artifact.version}`);
    assertSameRegistryBytes(artifact.name, artifact.sha256, expectedIntegrity, actual);
  });
}

export async function verifyMarketplaceCandidateRegistry({
  artifactsDir,
  platformArtifactsDir,
  candidate,
  releaseConfig,
  expectedRegistry,
  allowLoopbackRegistry = false,
  allowCanaryRegistry = false,
  marketplaceSourceURL,
  marketplaceSourceMode,
  fetchImpl = fetch,
  retryDelayMs = 1000,
  maxAttempts = 6,
  visibilityDeadlineMs,
  verifyConcurrency = DEFAULT_VERIFY_CONCURRENCY,
}) {
  const { registry, effectiveConfig } = await resolveDeliveryContext({
    releaseConfig,
    expectedRegistry,
    allowLoopbackRegistry,
    allowCanaryRegistry,
    marketplaceSourceURL,
    marketplaceSourceMode,
  });
  const stageDirectory = resolve(artifactsDir);
  const verified = readMarketplaceReleaseManifest({
    path: join(stageDirectory, 'marketplace-release-manifest.json'),
    artifactsDir: stageDirectory,
    platformArtifactsDir,
    expectedCandidate: candidate,
    expectedMarketplacePackages: effectiveConfig.marketplacePackages,
    expectedMarketplacePlugins: effectiveConfig.marketplacePlugins,
    configuredAdapters: configuredAdapterPackageNames(effectiveConfig.adapters),
    marketplaceSources: effectiveConfig.marketplaceSources,
  });
  const platformDependencies = await verifyMarketplacePlatformRuntimeDependencies({
    artifactsDir: stageDirectory,
    platformArtifactsDir,
    candidate,
    releaseConfig: effectiveConfig,
    registry,
    fetchImpl,
    retryDelayMs,
    maxAttempts,
    visibilityDeadlineMs,
    verifyConcurrency,
  });
  const stageEntries = JSON.parse(readFileSync(join(stageDirectory, 'manifest.json'), 'utf8'));
  const stageByName = new Map(stageEntries.map(item => [item.name, item]));
  const marketplacePackages = verifiedMarketplacePackageSet(verified, stageEntries);
  const budget = resolveVisibilityBudget(registry, { retryDelayMs, maxAttempts, visibilityDeadlineMs });
  const allowSha512 = selectMarketplaceCandidateSource(effectiveConfig.marketplaceSources).kind === 'npm';
  const results = await mapWithConcurrency(marketplacePackages, verifyConcurrency, async packageRecord => {
    const staged = stageByName.get(packageRecord.package);
    if (!staged) throw new Error(`verified Marketplace stage is missing owned package ${packageRecord.package}`);
    const bytes = readFileSync(join(stageDirectory, staged.tarball));
    const expectedSHA = createHash('sha256').update(bytes).digest('hex');
    const expectedIntegrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    if (expectedSHA !== packageRecord.sha256.toLowerCase() || (packageRecord.integrity && !verifyIntegrity(bytes, packageRecord.integrity, { allowSha512 }))) {
      throw new Error(`Marketplace candidate package bytes differ from verified runtime dependency evidence for ${packageRecord.package}`);
    }
    const actual = await retryRegistryDigest({
      registry,
      packageName: packageRecord.package,
      version: packageRecord.version,
      fetchImpl,
      retryDelayMs: budget.retryDelayMs,
      maxAttempts: budget.maxAttempts,
      deadlineMs: budget.deadlineMs,
    });
    if (!actual) throw new Error(`Marketplace candidate package is missing from its registry: ${packageRecord.package}@${packageRecord.version}`);
    assertSameRegistryBytes(packageRecord.package, expectedSHA, expectedIntegrity, actual);
    return { package: packageRecord.package, version: packageRecord.version, status: 'verified' };
  });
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
  registry = new URL(selectMarketplaceCandidateSource(releaseConfig.marketplaceSources).url),
  fetchImpl = fetch,
  retryDelayMs = 1000,
  maxAttempts = 6,
  visibilityDeadlineMs,
  verifyConcurrency = DEFAULT_VERIFY_CONCURRENCY,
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
  const budget = resolveVisibilityBudget(registry, { retryDelayMs, maxAttempts, visibilityDeadlineMs });
  const checked = await mapWithConcurrency([...requiredPlatform].sort(), verifyConcurrency, async packageName => {
    const row = platformRows.get(packageName);
    const expectedSHA = row.sha256.toLowerCase();
    const expectedIntegrity = `sha512-${createHash('sha512').update(readFileSync(join(platformDir, row.tarball))).digest('base64')}`;
    const actual = await retryRegistryDigest({
      registry,
      packageName,
      version: row.version,
      fetchImpl,
      retryDelayMs: budget.retryDelayMs,
      maxAttempts: budget.maxAttempts,
      deadlineMs: budget.deadlineMs,
    });
    if (!actual) throw new Error(`Marketplace runtime dependency is missing from target registry: ${packageName}@${row.version}`);
    assertSameRegistryBytes(packageName, expectedSHA, expectedIntegrity, actual);
    return { package: packageName, version: row.version, sha256: expectedSHA };
  });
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

async function retryRegistryDigest({ registry, packageName, version, fetchImpl, retryDelayMs, maxAttempts, deadlineMs }) {
  for (let attempt = 0; deadlineMs === undefined ? attempt < maxAttempts : Date.now() <= deadlineMs; attempt += 1) {
    const result = await registryDigest({ registry, packageName, version, fetchImpl });
    if (result) return result;
    const canRetry = deadlineMs === undefined ? attempt + 1 < maxAttempts : Date.now() < deadlineMs;
    if (!canRetry) break;
    const rawDelay = deadlineMs === undefined
      ? retryDelayMs
      : Math.min(PUBLIC_REGISTRY_MAX_POLL_DELAY_MS, Math.max(retryDelayMs, retryDelayMs * (2 ** Math.min(attempt, 5))));
    const waitMs = deadlineMs === undefined ? rawDelay : Math.min(rawDelay, Math.max(0, deadlineMs - Date.now()));
    await new Promise(resolve => setTimeout(resolve, waitMs));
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
  if (bytesResponse.status === 404) return undefined;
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

export function verifyMarketplaceBundleBinding(bundleDir, artifactsDir) {
  for (const filename of ['manifest.json', 'marketplace-release-manifest.json']) {
    const bound = readFileSync(join(bundleDir, 'marketplace', filename));
    const downloaded = readFileSync(join(artifactsDir, filename));
    if (!bound.equals(downloaded)) {
      throw new Error(`Marketplace artifact ${filename} differs from its manifest in the trusted candidate bundle`);
    }
  }
}

async function resolveDeliveryContext({ releaseConfig, expectedRegistry, allowLoopbackRegistry, allowCanaryRegistry, marketplaceSourceURL, marketplaceSourceMode }) {
  const registry = await selectedMarketplaceRegistry(releaseConfig, expectedRegistry, allowLoopbackRegistry, allowCanaryRegistry);
  const configured = normalizeRegistry(selectMarketplaceCandidateSource(releaseConfig.marketplaceSources).url);
  const normalizedTarget = normalizeRegistry(registry.href);
  let canaryRegistry;
  if (allowCanaryRegistry || (allowLoopbackRegistry && marketplaceSourceURL !== undefined)) {
    const { platformFlowPolicies } = await import('@kb-labs/release/core/platform-flow-policy.mjs');
    canaryRegistry = normalizeRegistry(platformFlowPolicies.platform.deliveryTargets.canary.registry);
  }
  let effectiveMarketplaceSources = releaseConfig.marketplaceSources;
  if (marketplaceSourceURL !== undefined) {
    const normalizedOverride = normalizeRegistry(marketplaceSourceURL);
    const allowedDirectOverride = normalizedOverride === normalizedTarget;
    const allowedLoopbackOverride =
      allowLoopbackRegistry && isLoopbackRegistry(registry) &&
      (normalizedOverride === normalizedTarget || normalizedOverride === canaryRegistry);
    if (!allowedDirectOverride && !allowedLoopbackOverride) {
      throw new Error('Marketplace source override does not match the allowed release channel registry');
    }
    const mode = marketplaceSourceMode ?? 'override-npm';
    if (mode === 'preserve') {
      effectiveMarketplaceSources = configuredMarketplaceSources(releaseConfig.marketplaceSources, normalizedOverride, mode);
    } else if (normalizedOverride === configured && marketplaceSourceMode === undefined) {
      effectiveMarketplaceSources = releaseConfig.marketplaceSources;
    } else {
      effectiveMarketplaceSources = configuredMarketplaceSources(releaseConfig.marketplaceSources, normalizedOverride, mode);
    }
  } else if (marketplaceSourceMode !== undefined) {
    effectiveMarketplaceSources = configuredMarketplaceSources(releaseConfig.marketplaceSources, undefined, marketplaceSourceMode);
  } else if (allowCanaryRegistry && normalizedTarget === canaryRegistry && canaryRegistry !== configured) {
    effectiveMarketplaceSources = configuredMarketplaceSources(releaseConfig.marketplaceSources, canaryRegistry, 'override-npm');
  }
  return { registry, effectiveConfig: { ...releaseConfig, marketplaceSources: effectiveMarketplaceSources } };
}

async function selectedMarketplaceRegistry(releaseConfig, expectedRegistry, allowLoopbackRegistry, allowCanaryRegistry = false) {
  const configured = normalizeRegistry(selectMarketplaceCandidateSource(releaseConfig.marketplaceSources).url);
  const target = new URL(expectedRegistry ? normalizeRegistry(expectedRegistry) : configured);
  const normalizedTarget = normalizeRegistry(target.href);
  const loopback = allowLoopbackRegistry && target.protocol === 'http:' && target.hostname === '127.0.0.1';
  let allowedCanary = false;
  if (allowCanaryRegistry) {
    const { platformFlowPolicies } = await import('@kb-labs/release/core/platform-flow-policy.mjs');
    const canaryRegistry = normalizeRegistry(platformFlowPolicies.platform.deliveryTargets.canary.registry);
    allowedCanary = normalizedTarget === canaryRegistry;
  }
  if (normalizedTarget !== configured && !loopback && !allowedCanary) {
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

async function publishWithNpm({ tarballPath, packageName, version, registry, tag }) {
  for (let attempt = 0; attempt <= PUBLISH_MAX_RETRIES; attempt += 1) {
    const result = spawnSync('npm', ['publish', tarballPath, '--registry', registry, '--tag', tag, '--access', 'public'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    if (result.status === 0) {
      if (HTTP_202_PATTERN.test(`${stdout}\n${stderr}`)) {
        process.stderr.write(`Accepted ${packageName}@${version} (HTTP 202 — queued for async registry processing)\n`);
        return { accepted: true };
      }
      return { accepted: false };
    }
    const combined = `${stderr}\n${stdout}`;
    if (RETRYABLE_PUBLISH_PATTERN.test(combined) && attempt < PUBLISH_MAX_RETRIES) {
      const base = Math.min(30_000, 2_000 * (2 ** attempt));
      const delayMs = Math.round(base * (0.8 + Math.random() * 0.4));
      process.stderr.write(`Transient npm publish error for ${packageName}@${version} (attempt ${attempt + 1}/${PUBLISH_MAX_RETRIES}), retrying in ${(delayMs / 1000).toFixed(1)}s\n`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      continue;
    }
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
    allowCanaryRegistry: argv.includes('--allow-canary-registry'),
    marketplaceSourceURL: argument(argv, '--marketplace-source-url'),
    marketplaceSourceMode: argument(argv, '--marketplace-source-mode'),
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
