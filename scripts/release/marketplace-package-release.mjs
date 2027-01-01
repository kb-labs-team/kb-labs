#!/usr/bin/env node

/**
 * Independent signed Marketplace Registry release helper.
 *
 * Implements planning, allowlist validation, unique per-package canary version
 * generation, SHA-256 SRI attestation manifests, dry-run output, unchanged-default
 * zero-publish checks, and Marketplace Registry publish/promote/rollback API
 * client contracts (matching services/marketplace-registry PR #1007).
 *
 * Signing stays strictly server-side Ed25519 inside Marketplace Registry.
 * This script never accepts, reads, writes, or embeds any private signing key.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RELEASE_MANIFEST_SCHEMA = 'kb.marketplace.package-release-manifest/v1';
export const RELEASE_PLAN_SCHEMA = 'kb.marketplace.package-release-plan/v1';
export const DEFAULT_CONFIG_PATH = fileURLToPath(
  new URL('../../tools/kb-create/config/platform-release.jsonc', import.meta.url),
);
export const DEFAULT_AUTHOR_HANDLE = 'kb-labs';

export const VALID_OPERATIONS = new Set(['build-publish', 'promote', 'rollback']);
export const VALID_CHANNELS = new Set(['canary', 'stable']);
export const REGISTRY_CHANNELS = new Set(['candidate', 'canary', 'stable']);

const FULL_SHA = /^[a-f0-9]{40}$/i;
const SHORT_SHA_PREFIX = /^[a-f0-9]{7,40}$/i;
const SAFE_RELEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const POSITIVE_INT = /^[1-9]\d*$/;
const SEMVER_EXACT = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const SHA256_HEX = /^[a-f0-9]{64}$/i;
const SHA256_SRI = /^sha256-[A-Za-z0-9+/]+={0,2}$/;
const FIXTURE_NAME_PATTERN = /(?:^|[-_/])(fixture|journey-only|e2e-only|test-only)(?:[-_/]|$)/i;

function stripJsonComments(input) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

export function loadOfficialAllowlist(configPath = DEFAULT_CONFIG_PATH) {
  const raw = readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(configPath.endsWith('.jsonc') ? stripJsonComments(raw) : raw);
  const adapters = new Set(parsed?.marketplace?.packages ?? []);
  const plugins = new Set(parsed?.marketplace?.plugins ?? []);
  const excludedPlugins = new Set(parsed?.marketplace?.excludedPlugins ?? []);
  const defaultAdapters = new Set(
    Object.values(parsed?.platform?.adapters ?? {})
      .filter((specifier) => typeof specifier === 'string' && specifier.length > 0)
      .map((specifier) => {
        const parts = specifier.split('/');
        return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
      }),
  );
  const allOfficial = new Set([...adapters, ...plugins]);
  return { adapters, plugins, excludedPlugins, allOfficial, defaultAdapters };
}

export function parseSemver(version) {
  if (typeof version !== 'string') return null;
  const match = SEMVER_EXACT.exec(version);
  if (!match) return null;
  return {
    major: match[1],
    minor: match[2],
    patch: match[3],
    core: `${match[1]}.${match[2]}.${match[3]}`,
    prerelease: match[4] ?? null,
    build: match[5] ?? null,
  };
}

export function isPrereleaseVersion(version) {
  const parsed = parseSemver(version);
  if (!parsed) throw new Error(`Invalid SemVer version: ${String(version)}`);
  return parsed.prerelease !== null;
}

export function generateCanaryVersion({ baseVersion, buildId, sourceSha }) {
  const parsed = parseSemver(baseVersion);
  if (!parsed) {
    throw new Error(`Invalid base version for canary generation: ${String(baseVersion)}`);
  }
  const buildText = String(buildId ?? '').trim();
  if (!POSITIVE_INT.test(buildText)) {
    throw new Error(`Canary buildId must be a positive monotonic integer, got: ${String(buildId)}`);
  }
  if (typeof sourceSha !== 'string' || !SHORT_SHA_PREFIX.test(sourceSha)) {
    throw new Error(`Canary sourceSha must be at least 7 hex characters, got: ${String(sourceSha)}`);
  }
  const shortSha = sourceSha.slice(0, 7).toLowerCase();
  return `${parsed.core}-canary.${buildText}.g${shortSha}`;
}

export function packageKindFor(packageName, allowlist) {
  if (allowlist.adapters.has(packageName)) return 'adapter';
  if (allowlist.plugins.has(packageName)) return 'plugin';
  throw new Error(`Package ${packageName} is not in the official Marketplace allowlist`);
}

export function packageRegistryName(packageName) {
  if (typeof packageName !== 'string' || packageName.trim().length === 0) {
    throw new Error(`Invalid package name: ${String(packageName)}`);
  }
  if (packageName.startsWith('@kb-labs/')) {
    return packageName.slice('@kb-labs/'.length);
  }
  if (packageName.startsWith('@')) {
    const [, name] = packageName.split('/');
    if (!name) throw new Error(`Invalid scoped package name: ${packageName}`);
    return name;
  }
  return packageName;
}

export function computeSha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function computeSha256Sri(bytes) {
  return `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
}

export function verifySha256Sri(bytes, integrity) {
  if (typeof integrity !== 'string' || !SHA256_SRI.test(integrity)) return false;
  return computeSha256Sri(bytes) === integrity;
}

export function validateReleaseSelection({
  packages,
  channel,
  operation,
  sourceSha,
  versions = {},
  releaseId,
  allowEmpty = false,
  allowlist = loadOfficialAllowlist(),
}) {
  if (!VALID_OPERATIONS.has(operation)) {
    throw new Error(`Invalid operation '${String(operation)}'. Expected one of: build-publish, promote, rollback`);
  }
  if (!VALID_CHANNELS.has(channel)) {
    throw new Error(`Invalid channel '${String(channel)}'. Expected one of: canary, stable`);
  }
  if (releaseId !== undefined && releaseId !== '' && !SAFE_RELEASE_ID.test(releaseId)) {
    throw new Error(`Invalid release_id '${String(releaseId)}'`);
  }
  if (operation === 'build-publish') {
    if (typeof sourceSha !== 'string' || !FULL_SHA.test(sourceSha)) {
      throw new Error('source_sha must be a full 40-character commit SHA for build-publish');
    }
  } else if (sourceSha !== undefined && sourceSha !== '' && !FULL_SHA.test(sourceSha)) {
    throw new Error('source_sha must be a full 40-character commit SHA when provided');
  }
  if (!Array.isArray(packages) || (!allowEmpty && packages.length === 0)) {
    throw new Error('packages must be a non-empty JSON array of allowlisted Marketplace package names');
  }
  const seen = new Set();
  for (const pkg of packages) {
    if (typeof pkg !== 'string' || pkg.trim().length === 0) {
      throw new Error('packages must contain only non-empty package name strings');
    }
    if (seen.has(pkg)) {
      throw new Error(`Duplicate package in selection: ${pkg}`);
    }
    seen.add(pkg);
    if (FIXTURE_NAME_PATTERN.test(pkg)) {
      throw new Error(`Fixture/test package is forbidden in official Marketplace releases: ${pkg}`);
    }
    if (allowlist.excludedPlugins.has(pkg)) {
      throw new Error(`Excluded plugin is forbidden in official Marketplace releases: ${pkg}`);
    }
    if (!allowlist.allOfficial.has(pkg)) {
      throw new Error(`Package is not in the official Marketplace allowlist: ${pkg}`);
    }
  }
  if (versions === null || typeof versions !== 'object' || Array.isArray(versions)) {
    throw new Error('versions must be a JSON object mapping package names to exact SemVer versions');
  }
  for (const [pkg, version] of Object.entries(versions)) {
    if (!seen.has(pkg)) {
      throw new Error(`versions contains package not in selected packages: ${pkg}`);
    }
    const parsed = parseSemver(version);
    if (!parsed) {
      throw new Error(`Invalid SemVer version for ${pkg}: ${String(version)}`);
    }
    if (channel === 'stable' && parsed.prerelease !== null) {
      throw new Error(
        `Prerelease version ${version} for ${pkg} cannot target or be promoted to the stable channel`,
      );
    }
  }
  return {
    packages: [...packages],
    channel,
    operation,
    sourceSha: sourceSha ? sourceSha.toLowerCase() : undefined,
    versions: { ...versions },
    releaseId: releaseId || undefined,
  };
}

export function resolveBatchVersions({
  packages,
  channel,
  operation,
  versions = {},
  packageBaseVersions = {},
  buildId,
  sourceSha,
}) {
  const resolved = {};
  const seenIdentities = new Set();
  for (const pkg of packages) {
    let version = versions[pkg];
    if (version !== undefined) {
      if (!parseSemver(version)) {
        throw new Error(`Invalid SemVer version for ${pkg}: ${String(version)}`);
      }
      if (channel === 'stable' && isPrereleaseVersion(version)) {
        throw new Error(
          `Prerelease version ${version} for ${pkg} cannot target or be promoted to the stable channel`,
        );
      }
    } else if (operation === 'build-publish' && channel === 'canary') {
      const baseVersion = packageBaseVersions[pkg];
      if (!baseVersion) {
        throw new Error(`Missing base version for canary generation of ${pkg}`);
      }
      version = generateCanaryVersion({ baseVersion, buildId, sourceSha });
    } else {
      throw new Error(`Explicit version is required for ${pkg} when operation=${operation} channel=${channel}`);
    }

    const identityKey = `${pkg}@${version}`;
    if (seenIdentities.has(identityKey)) {
      throw new Error(`Duplicate release target identity: ${identityKey}`);
    }
    seenIdentities.add(identityKey);
    resolved[pkg] = version;
  }
  return resolved;
}

export function planMarketplaceRelease({
  packages,
  channel,
  operation,
  sourceSha,
  versions = {},
  packageBaseVersions = {},
  buildId,
  releaseId,
  dryRun = false,
  allowEmpty = false,
  registryUrl = '',
  runId = '',
  authorHandle = DEFAULT_AUTHOR_HANDLE,
  allowlist = loadOfficialAllowlist(),
}) {
  const validated = validateReleaseSelection({
    packages,
    channel,
    operation,
    sourceSha,
    versions,
    releaseId,
    allowEmpty,
    allowlist,
  });

  const resolvedVersions = resolveBatchVersions({
    packages: validated.packages,
    channel: validated.channel,
    operation: validated.operation,
    versions: validated.versions,
    packageBaseVersions,
    buildId,
    sourceSha: validated.sourceSha,
  });

  // Stable builds always publish immutable bytes to the restricted `candidate`
  // channel first, then promote those exact bytes to `stable` after approval.
  const targetPublishChannel = validated.operation === 'build-publish'
    ? (validated.channel === 'stable' ? 'candidate' : 'canary')
    : validated.channel;

  const computedReleaseId = validated.releaseId
    ?? `marketplace-${validated.channel}-${validated.sourceSha ? validated.sourceSha.slice(0, 7) : 'op'}${buildId ? `-${buildId}` : ''}`;

  const entries = [...validated.packages]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      registryName: packageRegistryName(name),
      authorHandle,
      identity: name,
      kind: packageKindFor(name, allowlist),
      isPlatformDefault: allowlist.defaultAdapters.has(name),
      version: resolvedVersions[name],
      channel: validated.channel,
      publishChannel: targetPublishChannel,
    }));

  return {
    schema: RELEASE_PLAN_SCHEMA,
    releaseId: computedReleaseId,
    operation: validated.operation,
    channel: validated.channel,
    targetPublishChannel,
    sourceSha: validated.sourceSha ?? null,
    runId: runId || null,
    registryUrl: registryUrl || null,
    dryRun: Boolean(dryRun),
    zeroPublish: Boolean(dryRun) || entries.length === 0,
    selectedCount: entries.length,
    signing: {
      mode: 'server-side-ed25519',
      keyInWorkflow: false,
    },
    packages: entries,
  };
}

export function buildAttestationManifest({
  releaseId,
  operation,
  channel,
  sourceSha,
  runId,
  registryUrl = null,
  packages,
}) {
  if (!releaseId || !SAFE_RELEASE_ID.test(releaseId)) {
    throw new Error(`Invalid releaseId for attestation manifest: ${String(releaseId)}`);
  }
  if (!VALID_OPERATIONS.has(operation)) {
    throw new Error(`Invalid operation for attestation manifest: ${String(operation)}`);
  }
  if (!REGISTRY_CHANNELS.has(channel)) {
    throw new Error(`Invalid channel for attestation manifest: ${String(channel)}`);
  }
  if (typeof sourceSha !== 'string' || !FULL_SHA.test(sourceSha)) {
    throw new Error('Attestation manifest requires a full 40-character sourceSha');
  }
  if (!Array.isArray(packages) || packages.length === 0) {
    throw new Error('Attestation manifest requires a non-empty packages array');
  }

  const seen = new Set();
  const normalized = packages.map((pkg) => {
    if (!pkg || typeof pkg !== 'object') {
      throw new Error('Attestation package entry must be an object');
    }
    for (const field of ['name', 'identity', 'kind', 'version', 'tarball', 'sha256', 'integrity']) {
      if (typeof pkg[field] !== 'string' || pkg[field].length === 0) {
        throw new Error(`Attestation package entry missing required field '${field}'`);
      }
    }
    if (seen.has(pkg.name)) {
      throw new Error(`Duplicate package in attestation manifest: ${pkg.name}`);
    }
    seen.add(pkg.name);
    if (!['adapter', 'plugin'].includes(pkg.kind)) {
      throw new Error(`Invalid package kind for ${pkg.name}: ${pkg.kind}`);
    }
    if (!parseSemver(pkg.version)) {
      throw new Error(`Invalid version for ${pkg.name}: ${pkg.version}`);
    }
    if (!SHA256_HEX.test(pkg.sha256)) {
      throw new Error(`Invalid sha256 hex digest for ${pkg.name}`);
    }
    if (!SHA256_SRI.test(pkg.integrity)) {
      throw new Error(`Attestation integrity for ${pkg.name} must use sha256-<base64> SRI matching Registry signing`);
    }
    const expectedIntegrity = `sha256-${Buffer.from(pkg.sha256.toLowerCase(), 'hex').toString('base64')}`;
    if (pkg.integrity !== expectedIntegrity) {
      throw new Error(`Attestation integrity for ${pkg.name} does not match sha256 digest`);
    }
    return {
      name: pkg.name,
      identity: pkg.identity,
      kind: pkg.kind,
      version: pkg.version,
      tarball: basename(pkg.tarball),
      sha256: pkg.sha256.toLowerCase(),
      integrity: pkg.integrity,
      ...(pkg.dependencies ? { dependencies: { ...pkg.dependencies } } : {}),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));

  return {
    schema: RELEASE_MANIFEST_SCHEMA,
    releaseId,
    operation,
    channel,
    sourceSha: sourceSha.toLowerCase(),
    runId: runId ? String(runId) : null,
    registryUrl,
    signing: {
      mode: 'server-side-ed25519',
      keyInWorkflow: false,
    },
    packages: normalized,
  };
}

function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const out = {};
  for (const key of Object.keys(value).sort((a, b) => a.localeCompare(b))) {
    if (value[key] !== undefined) {
      out[key] = canonicalizeValue(value[key]);
    }
  }
  return out;
}

function stripTrainInjectedVersion(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return manifest ?? {};
  }
  const cloned = { ...manifest };
  delete cloned.version;
  if (cloned.publishConfig && typeof cloned.publishConfig === 'object' && !Array.isArray(cloned.publishConfig)) {
    const nextPublishConfig = { ...cloned.publishConfig };
    delete nextPublishConfig.canaryVersion;
    cloned.publishConfig = nextPublishConfig;
  }
  return cloned;
}

export function computePackageInputFingerprint({
  packageFiles = {},
  manifest = {},
  dependencyClosure = {},
  packagingConfig = {},
  lockfileResolutions = {},
  ignoreManifestVersion = true,
} = {}) {
  const payload = {
    packageFiles,
    manifest: ignoreManifestVersion ? stripTrainInjectedVersion(manifest) : manifest,
    dependencyClosure,
    packagingConfig,
    lockfileResolutions,
  };
  return createHash('sha256')
    .update(JSON.stringify(canonicalizeValue(payload)))
    .digest('hex');
}

function normalizeFingerprintEntry(entry) {
  if (typeof entry === 'string' && entry.length > 0) return entry.toLowerCase();
  if (entry && typeof entry === 'object') {
    if (typeof entry.fingerprint === 'string' && entry.fingerprint.length > 0) {
      return entry.fingerprint.toLowerCase();
    }
    if (typeof entry.inputFingerprint === 'string' && entry.inputFingerprint.length > 0) {
      return entry.inputFingerprint.toLowerCase();
    }
    return computePackageInputFingerprint(entry);
  }
  return null;
}

export function selectChangedMarketplacePackages({
  packages = [],
  previousFingerprints = {},
  currentFingerprints = {},
  dependencyGraph = {},
  allowlist = loadOfficialAllowlist(),
}) {
  if (!Array.isArray(packages)) {
    throw new Error('packages must be an array of allowlisted Marketplace package names');
  }
  const seen = new Set();
  for (const pkg of packages) {
    if (typeof pkg !== 'string' || pkg.trim().length === 0) {
      throw new Error('packages must contain only non-empty package name strings');
    }
    if (seen.has(pkg)) {
      throw new Error(`Duplicate package in selection: ${pkg}`);
    }
    seen.add(pkg);
    if (FIXTURE_NAME_PATTERN.test(pkg)) {
      throw new Error(`Fixture/test package is forbidden in official Marketplace releases: ${pkg}`);
    }
    if (allowlist.excludedPlugins.has(pkg)) {
      throw new Error(`Excluded plugin is forbidden in official Marketplace releases: ${pkg}`);
    }
    if (!allowlist.allOfficial.has(pkg)) {
      throw new Error(`Package is not in the official Marketplace allowlist: ${pkg}`);
    }
  }

  const changed = new Set();
  const reasons = {};

  for (const pkg of packages) {
    const current = normalizeFingerprintEntry(currentFingerprints[pkg]);
    if (!current) {
      throw new Error(`Missing current input fingerprint for ${pkg}`);
    }
    const previous = normalizeFingerprintEntry(previousFingerprints[pkg]);
    if (!previous) {
      changed.add(pkg);
      reasons[pkg] = 'no-previous-fingerprint';
    } else if (previous !== current) {
      changed.add(pkg);
      reasons[pkg] = 'input-changed';
    }
  }

  // Build reverse dependency map: dependency -> dependents inside this selection.
  const reverseDeps = new Map();
  for (const pkg of packages) {
    const deps = Array.isArray(dependencyGraph[pkg]) ? dependencyGraph[pkg] : [];
    for (const dep of deps) {
      if (!reverseDeps.has(dep)) reverseDeps.set(dep, []);
      reverseDeps.get(dep).push(pkg);
    }
  }

  // Propagate changed dependencies transitively to affected Marketplace dependents.
  const queue = [...changed];
  while (queue.length > 0) {
    const dep = queue.shift();
    for (const dependent of reverseDeps.get(dep) ?? []) {
      if (!changed.has(dependent)) {
        changed.add(dependent);
        reasons[dependent] = 'dependency-changed';
        queue.push(dependent);
      }
    }
  }

  const selectedPackages = [...packages].filter((pkg) => changed.has(pkg)).sort((a, b) => a.localeCompare(b));
  const reusedPackages = [...packages].filter((pkg) => !changed.has(pkg)).sort((a, b) => a.localeCompare(b));

  return {
    selectedPackages,
    reusedPackages,
    reasons,
    zeroPublish: selectedPackages.length === 0,
    publishCount: selectedPackages.length,
  };
}

export function stampManifestVersionText(rawText, version, { expectedName } = {}) {
  if (!parseSemver(version)) {
    throw new Error(`Invalid SemVer version for manifest stamping: ${String(version)}`);
  }
  const manifest = JSON.parse(rawText);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('package.json must contain a JSON object');
  }
  if (expectedName && manifest.name !== expectedName) {
    throw new Error(
      `Package manifest name mismatch: expected ${expectedName}, got ${manifest.name}`,
    );
  }
  manifest.version = version;
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = rawText.endsWith('\n');
  const indentMatch = /^{\r?\n([ \t]+)"/.exec(rawText);
  const indent = indentMatch ? indentMatch[1] : undefined;
  let serialized = JSON.stringify(manifest, null, indent);
  if (eol === '\r\n') {
    serialized = serialized.replace(/\n/g, '\r\n');
  }
  return hasTrailingNewline ? `${serialized}${eol}` : serialized;
}

export function withStampedPackageVersion({ packageDir, expectedName, version }, fn) {
  if (!packageDir || typeof packageDir !== 'string') {
    throw new Error('withStampedPackageVersion requires a packageDir');
  }
  const resolvedPackageDir = resolve(packageDir);
  const packageJsonPath = resolve(resolvedPackageDir, 'package.json');
  const originalBytes = readFileSync(packageJsonPath);
  const stamped = stampManifestVersionText(originalBytes.toString('utf8'), version, { expectedName });
  try {
    writeFileSync(packageJsonPath, stamped, 'utf8');
    return fn({ packageDir: resolvedPackageDir, packageJsonPath });
  } finally {
    writeFileSync(packageJsonPath, originalBytes);
  }
}

export function resolveWorkspacePackageDir(
  packageName,
  { cwd = process.cwd(), execFileSyncImpl = execFileSync } = {},
) {
  if (!packageName || typeof packageName !== 'string') {
    throw new Error('resolveWorkspacePackageDir requires a packageName');
  }
  const out = execFileSyncImpl(
    'pnpm',
    ['--filter', packageName, 'list', '--depth', '-1', '--json'],
    { cwd, encoding: 'utf8' },
  );
  const parsed = JSON.parse(String(out ?? ''));
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const match = list.find(
    (entry) => entry?.name === packageName && typeof entry?.path === 'string' && entry.path.length > 0,
  );
  if (!match) {
    throw new Error(`Could not resolve workspace directory for package ${packageName}`);
  }
  return resolve(match.path);
}

export function packMarketplacePackageWithStampedVersion({
  name,
  version,
  packageDir,
  artifactsDir,
  cwd = process.cwd(),
  execFileSyncImpl = execFileSync,
}) {
  if (!name || typeof name !== 'string') {
    throw new Error('packMarketplacePackageWithStampedVersion requires a package name');
  }
  if (!parseSemver(version)) {
    throw new Error(`Invalid SemVer version for packing ${name}: ${String(version)}`);
  }
  if (!artifactsDir || typeof artifactsDir !== 'string') {
    throw new Error('packMarketplacePackageWithStampedVersion requires an artifactsDir');
  }
  const resolvedArtifactsDir = resolve(artifactsDir);
  const resolvedPackageDir = packageDir
    ? resolve(packageDir)
    : resolveWorkspacePackageDir(name, { cwd, execFileSyncImpl });

  const out = withStampedPackageVersion(
    { packageDir: resolvedPackageDir, expectedName: name, version },
    () => execFileSyncImpl(
      'pnpm',
      ['pack', '--pack-destination', resolvedArtifactsDir],
      { cwd: resolvedPackageDir, encoding: 'utf8' },
    ),
  );

  const tarballPath = String(out ?? '').trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (!tarballPath) {
    throw new Error(`pnpm pack did not report a tarball path for ${name}@${version}`);
  }
  const tarball = basename(tarballPath);
  const fullTarballPath = resolve(resolvedArtifactsDir, tarball);
  const packedManifestRaw = execFileSyncImpl(
    'tar',
    ['-xOzf', fullTarballPath, 'package/package.json'],
    { encoding: 'utf8' },
  );
  const packedManifest = JSON.parse(packedManifestRaw);
  const actual = verifyPackedTarballIdentity({
    expectedName: name,
    expectedVersion: version,
    packedManifest,
  });
  const bytes = readFileSync(fullTarballPath);
  const sha256 = computeSha256Hex(bytes);
  const integrity = computeSha256Sri(bytes);
  return {
    name: actual.name,
    identity: actual.name,
    version: actual.version,
    tarball,
    fullTarballPath,
    sha256,
    integrity,
  };
}

export function verifyPackedTarballIdentity({ expectedName, expectedVersion, packedManifest }) {
  if (!packedManifest || typeof packedManifest !== 'object' || Array.isArray(packedManifest)) {
    const err = new Error(`Packed tarball manifest is missing or invalid for ${expectedName}@${expectedVersion}`);
    err.code = 'PACKED_IDENTITY_MISMATCH';
    throw err;
  }
  const actualName = packedManifest.name;
  const actualVersion = packedManifest.version;
  if (typeof actualName !== 'string' || actualName.trim().length === 0) {
    const err = new Error(`Packed tarball package.json is missing name (expected ${expectedName}@${expectedVersion})`);
    err.code = 'PACKED_IDENTITY_MISMATCH';
    throw err;
  }
  if (typeof actualVersion !== 'string' || actualVersion.trim().length === 0) {
    const err = new Error(`Packed tarball package.json is missing version (expected ${expectedName}@${expectedVersion})`);
    err.code = 'PACKED_IDENTITY_MISMATCH';
    throw err;
  }
  if (actualName !== expectedName || actualVersion !== expectedVersion) {
    const err = new Error(
      `Packed tarball identity mismatch: expected ${expectedName}@${expectedVersion}, got ${actualName}@${actualVersion}`,
    );
    err.code = 'PACKED_IDENTITY_MISMATCH';
    err.expected = { name: expectedName, version: expectedVersion };
    err.actual = { name: actualName, version: actualVersion };
    throw err;
  }
  for (const field of ['dependencies', 'optionalDependencies']) {
    const dependencies = packedManifest[field];
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) continue;
    const platformDependency = Object.keys(dependencies).find(name => name.startsWith('@kb-labs/'));
    if (platformDependency) {
      const err = new Error(
        `Packed Marketplace package ${actualName}@${actualVersion} declares platform runtime dependency "${platformDependency}" in ${field}; declare platform packages as peers.`,
      );
      err.code = 'PACKED_PLATFORM_RUNTIME_DEPENDENCY';
      throw err;
    }
  }
  return { name: actualName, version: actualVersion };
}

export function checkUnchangedDefaults({ previousDefaults = [], nextDefaults = [] }) {
  const index = (entries) => {
    const map = new Map();
    for (const entry of entries) {
      if (!entry || typeof entry.package !== 'string') {
        throw new Error('Default entry must include a package name');
      }
      map.set(entry.package, {
        id: entry.id ?? null,
        version: entry.version ?? null,
        sha256: typeof entry.sha256 === 'string' ? entry.sha256.toLowerCase() : null,
        integrity: entry.integrity ?? null,
        source: entry.source ? { kind: entry.source.kind, url: entry.source.url } : null,
      });
    }
    return map;
  };

  const prevMap = index(previousDefaults);
  const nextMap = index(nextDefaults);
  const allPackages = [...new Set([...prevMap.keys(), ...nextMap.keys()])].sort((a, b) => a.localeCompare(b));
  const changedPackages = [];
  const unchangedPackages = [];

  for (const pkg of allPackages) {
    const prev = prevMap.get(pkg);
    const next = nextMap.get(pkg);
    if (JSON.stringify(prev) === JSON.stringify(next)) {
      unchangedPackages.push(pkg);
    } else {
      changedPackages.push(pkg);
    }
  }

  const changed = changedPackages.length > 0;
  return {
    changed,
    unchanged: !changed,
    publishCount: changed ? changedPackages.length : 0,
    changedPackages,
    unchangedPackages,
    zeroPublishSatisfied: !changed,
  };
}

function normalizeRegistryBaseUrl(registryUrl) {
  let parsed;
  try {
    parsed = new URL(registryUrl);
  } catch {
    throw new Error(`Invalid Registry URL: ${String(registryUrl)}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error(`Registry URL must be HTTP(S) without embedded credentials: ${registryUrl}`);
  }
  return parsed.href.replace(/\/$/, '');
}

async function parseJsonResponse(response, label) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON (HTTP ${response.status})`);
  }
}

export async function resolvePackageVersion({
  registryUrl,
  identity,
  version,
  channel,
  authToken,
  fetchImpl = fetch,
}) {
  const baseUrl = normalizeRegistryBaseUrl(registryUrl);
  const url = new URL(`${baseUrl}/api/v1/resolve`);
  url.searchParams.set('identity', identity);
  if (version) url.searchParams.set('version', version);
  if (channel) url.searchParams.set('channel', channel);

  const headers = {};
  if (authToken) headers.authorization = `Bearer ${authToken}`;
  const response = await fetchImpl(url.toString(), { method: 'GET', headers });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Registry resolve failed for ${identity}@${version ?? channel ?? 'default'}: HTTP ${response.status}`);
  }
  const body = await parseJsonResponse(response, 'Registry resolve');
  if (!body || body.status !== 'found') return null;
  return body.package ?? null;
}

export async function preflightMarketplaceBatch({
  registryUrl,
  authToken,
  packages,
  fetchImpl = fetch,
}) {
  const baseUrl = normalizeRegistryBaseUrl(registryUrl);
  if (!Array.isArray(packages)) {
    throw new Error('packages must be an array for batch preflight');
  }

  const toPublish = [];
  const reused = [];
  const conflicts = [];

  for (const pkg of packages) {
    if (!pkg?.meta?.name || !pkg?.meta?.version || !pkg?.meta?.identity) {
      throw new Error('Each batch package must include meta.name, meta.version, and meta.identity');
    }
    let expectedIntegrity = pkg.integrity;
    if (pkg.tarballBytes) {
      const computed = computeSha256Sri(pkg.tarballBytes);
      if (expectedIntegrity && expectedIntegrity !== computed) {
        const err = new Error(
          `Tarball SRI mismatch during preflight for ${pkg.meta.identity}@${pkg.meta.version}`,
        );
        err.code = 'SRI_MISMATCH';
        throw err;
      }
      expectedIntegrity = computed;
    }
    if (!expectedIntegrity || !SHA256_SRI.test(expectedIntegrity)) {
      throw new Error(
        `Package ${pkg.meta.identity}@${pkg.meta.version} requires a valid sha256-<base64> integrity for preflight`,
      );
    }

    const existing = await resolvePackageVersion({
      registryUrl: baseUrl,
      identity: pkg.meta.identity,
      version: pkg.meta.version,
      authToken,
      fetchImpl,
    });
    if (existing) {
      if (existing.integrity === expectedIntegrity) {
        reused.push({ pkg, existing, integrity: expectedIntegrity });
      } else {
        conflicts.push({
          identity: pkg.meta.identity,
          version: pkg.meta.version,
          registryIntegrity: existing.integrity ?? null,
          localIntegrity: expectedIntegrity,
        });
      }
    } else {
      toPublish.push({ pkg, integrity: expectedIntegrity });
    }
  }

  if (conflicts.length > 0) {
    const summary = conflicts
      .map((c) => `${c.identity}@${c.version} (registry=${c.registryIntegrity}, local=${c.localIntegrity})`)
      .join('; ');
    const err = new Error(`Whole-batch preflight aborted due to immutable version conflict(s): ${summary}`);
    err.code = 'VERSION_CONFLICT';
    err.conflicts = conflicts;
    throw err;
  }

  return {
    checkedCount: packages.length,
    toPublish,
    reused,
    conflicts: [],
  };
}

export async function publishMarketplaceBatch({
  registryUrl,
  authToken,
  authorHandle = DEFAULT_AUTHOR_HANDLE,
  packages = [],
  channel = 'candidate',
  expectedOfficial = true,
  fetchImpl = fetch,
}) {
  if (!REGISTRY_CHANNELS.has(channel)) {
    throw new Error(`Invalid Registry publish channel '${String(channel)}'`);
  }
  if (packages.length === 0) {
    return {
      zeroPublish: true,
      publishedCount: 0,
      reusedCount: 0,
      results: [],
    };
  }
  for (const pkg of packages) {
    if (channel === 'stable' && isPrereleaseVersion(pkg?.meta?.version)) {
      throw new Error(`Prerelease version ${pkg.meta.version} cannot be published directly to stable`);
    }
  }

  // Preflight EVERY package in the batch before issuing ANY publish POST.
  const preflight = await preflightMarketplaceBatch({
    registryUrl,
    authToken,
    packages,
    fetchImpl,
  });

  const results = [];
  for (const { pkg, existing, integrity } of preflight.reused) {
    results.push({
      status: 'already-published',
      handle: pkg.authorHandle ?? authorHandle,
      name: pkg.meta.name,
      identity: pkg.meta.identity,
      version: pkg.meta.version,
      channel,
      integrity,
      trust: existing.trust ?? (expectedOfficial ? 'trusted' : 'untrusted'),
    });
  }

  let publishedCount = 0;
  for (const { pkg } of preflight.toPublish) {
    const published = await publishPackageToRegistry({
      registryUrl,
      authToken,
      authorHandle: pkg.authorHandle ?? authorHandle,
      tarballBytes: pkg.tarballBytes,
      meta: pkg.meta,
      visibility: pkg.visibility ?? 'public',
      primaryKind: pkg.primaryKind,
      channel,
      expectedOfficial,
      skipPreflight: true,
      fetchImpl,
    });
    publishedCount += 1;
    results.push(published);
  }

  return {
    zeroPublish: publishedCount === 0,
    publishedCount,
    reusedCount: preflight.reused.length,
    results,
  };
}

export async function publishPackageToRegistry({
  registryUrl,
  authToken,
  authorHandle = DEFAULT_AUTHOR_HANDLE,
  tarballBytes,
  meta,
  visibility = 'public',
  primaryKind,
  channel = 'candidate',
  expectedOfficial = true,
  skipPreflight = false,
  fetchImpl = fetch,
}) {
  const baseUrl = normalizeRegistryBaseUrl(registryUrl);
  if (!authToken || typeof authToken !== 'string') {
    throw new Error('Publishing credential is required for Registry publish');
  }
  if (!REGISTRY_CHANNELS.has(channel)) {
    throw new Error(`Invalid Registry publish channel '${String(channel)}'`);
  }
  if (!tarballBytes || tarballBytes.length === 0) {
    throw new Error(`Tarball bytes are required for ${meta?.identity ?? 'unknown package'}`);
  }
  if (!meta?.name || !meta?.version || !meta?.identity) {
    throw new Error('Publish metadata must include name, version, and identity');
  }
  if (channel === 'stable' && isPrereleaseVersion(meta.version)) {
    throw new Error(`Prerelease version ${meta.version} cannot be published directly to stable`);
  }

  const expectedIntegrity = computeSha256Sri(tarballBytes);

  // Preflight existing immutable version before publishing unless caller ran whole-batch preflight.
  if (!skipPreflight) {
    const existing = await resolvePackageVersion({
      registryUrl: baseUrl,
      identity: meta.identity,
      version: meta.version,
      authToken,
      fetchImpl,
    });
    if (existing) {
      if (existing.integrity === expectedIntegrity) {
        return {
          status: 'already-published',
          handle: authorHandle,
          name: meta.name,
          identity: meta.identity,
          version: meta.version,
          channel,
          integrity: expectedIntegrity,
          trust: existing.trust ?? (expectedOfficial ? 'trusted' : 'untrusted'),
        };
      }
      const err = new Error(
        `Version conflict for ${meta.identity}@${meta.version}: Registry holds ${existing.integrity}, local tarball is ${expectedIntegrity}`,
      );
      err.code = 'VERSION_CONFLICT';
      throw err;
    }
  }

  const form = new FormData();
  form.append(
    'tarball',
    new Blob([tarballBytes], { type: 'application/gzip' }),
    `${meta.name}-${meta.version}.tgz`,
  );
  form.append(
    'meta',
    JSON.stringify({ meta, visibility, primaryKind, channel }),
  );

  const response = await fetchImpl(`${baseUrl}/api/v1/packages/publish`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${authToken}`,
      'x-author-handle': authorHandle,
    },
    body: form,
  });
  const payload = await parseJsonResponse(response, 'Registry publish');
  if (!response.ok) {
    const err = new Error(
      `Registry publish failed for ${meta.identity}@${meta.version}: HTTP ${response.status} ${payload?.code ?? ''} ${payload?.message ?? payload?.error ?? ''}`.trim(),
    );
    err.statusCode = response.status;
    err.code = payload?.code ?? 'PUBLISH_FAILED';
    throw err;
  }
  if (expectedOfficial && (payload?.trust !== 'trusted' || !payload?.signature)) {
    const err = new Error(
      `Official release ${meta.identity}@${meta.version} was not returned with server-side Ed25519 signature and trusted status`,
    );
    err.code = 'OFFICIAL_SIGNATURE_MISSING';
    throw err;
  }

  return {
    status: 'published',
    ...payload,
    identity: meta.identity,
    integrity: expectedIntegrity,
  };
}

export async function getPackageChannels({
  registryUrl,
  authorHandle = DEFAULT_AUTHOR_HANDLE,
  name,
  authToken,
  fetchImpl = fetch,
}) {
  const baseUrl = normalizeRegistryBaseUrl(registryUrl);
  const headers = {};
  if (authToken) headers.authorization = `Bearer ${authToken}`;
  const response = await fetchImpl(
    `${baseUrl}/api/v1/packages/${encodeURIComponent(authorHandle)}/${encodeURIComponent(name)}/channels`,
    { method: 'GET', headers },
  );
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Registry channels read failed for ${authorHandle}/${name}: HTTP ${response.status}`);
  }
  return parseJsonResponse(response, 'Registry channels read');
}

export async function promotePackageChannel({
  registryUrl,
  authToken,
  authorHandle = DEFAULT_AUTHOR_HANDLE,
  name,
  channel,
  version,
  expectedRevision,
  fetchImpl = fetch,
}) {
  const baseUrl = normalizeRegistryBaseUrl(registryUrl);
  if (!authToken || typeof authToken !== 'string') {
    throw new Error('Publishing credential is required for Registry channel promotion');
  }
  if (!REGISTRY_CHANNELS.has(channel)) {
    throw new Error(`Invalid channel '${String(channel)}'. Expected one of: candidate, canary, stable`);
  }
  if (!parseSemver(version)) {
    throw new Error(`Invalid SemVer version for promotion: ${String(version)}`);
  }
  if (channel === 'stable' && isPrereleaseVersion(version)) {
    const err = new Error(
      `Prerelease version ${version} cannot be promoted to stable channel`,
    );
    err.code = 'INVALID_CHANNEL';
    throw err;
  }
  if (
    expectedRevision !== undefined &&
    (!Number.isInteger(expectedRevision) || expectedRevision < 0)
  ) {
    throw new Error(`expectedRevision must be a non-negative integer, got: ${String(expectedRevision)}`);
  }

  const body = {
    version,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  };
  const response = await fetchImpl(
    `${baseUrl}/api/v1/packages/${encodeURIComponent(authorHandle)}/${encodeURIComponent(name)}/channels/${encodeURIComponent(channel)}/promote`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${authToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  const payload = await parseJsonResponse(response, 'Registry channel promote');
  if (!response.ok) {
    const err = new Error(
      `Registry channel promote failed for ${authorHandle}/${name} -> ${channel}@${version}: HTTP ${response.status} ${payload?.code ?? ''} ${payload?.message ?? payload?.error ?? ''}`.trim(),
    );
    err.statusCode = response.status;
    err.code = payload?.code ?? 'PROMOTE_FAILED';
    throw err;
  }
  return payload;
}

export async function rollbackPackageChannel({
  registryUrl,
  authToken,
  authorHandle = DEFAULT_AUTHOR_HANDLE,
  name,
  channel,
  targetVersion,
  expectedRevision,
  fetchImpl = fetch,
}) {
  let revision = expectedRevision;
  if (revision === undefined) {
    const channels = await getPackageChannels({
      registryUrl,
      authorHandle,
      name,
      authToken,
      fetchImpl,
    });
    revision = channels?.[channel]?.revision ?? 0;
  }
  const result = await promotePackageChannel({
    registryUrl,
    authToken,
    authorHandle,
    name,
    channel,
    version: targetVersion,
    expectedRevision: revision,
    fetchImpl,
  });
  return {
    ...result,
    operation: 'rollback',
    rolledBackTo: targetVersion,
  };
}

function parseCliArgs(argv) {
  const command = argv[0];
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = 'true';
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { command, flags };
}

function parseJsonFlag(raw, name, fallback) {
  if (raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON for --${name}: ${error.message}`);
  }
}

async function runCli(argv) {
  const { command, flags } = parseCliArgs(argv);
  if (!command || command === '--help' || command === 'help') {
    process.stdout.write(
      'Usage: marketplace-package-release.mjs <plan|select-changed|verify-packed|attest|publish|promote|rollback|check-defaults> [flags]\n',
    );
    return;
  }

  if (command === 'plan') {
    const packages = parseJsonFlag(flags.packages, 'packages', []);
    const versions = parseJsonFlag(flags.versions, 'versions', {});
    const baseVersions = parseJsonFlag(flags['base-versions'], 'base-versions', {});
    if (Object.keys(baseVersions).length === 0 && flags.channel === 'canary' && flags.operation === 'build-publish') {
      for (const pkg of packages) {
        if (versions[pkg]) continue;
        const pkgPath = resolve(process.cwd(), 'plugins', pkg.replace(/^@kb-labs\//, ''), 'package.json');
        const adapterPath = resolve(process.cwd(), 'adapters', pkg.replace(/^@kb-labs\/adapters-/, ''), 'package.json');
        for (const candidatePath of [pkgPath, adapterPath]) {
          try {
            const manifest = JSON.parse(readFileSync(candidatePath, 'utf8'));
            if (manifest?.name === pkg && manifest?.version) {
              baseVersions[pkg] = manifest.version;
              break;
            }
          } catch {
            // Try next candidate path.
          }
        }
      }
    }
    const plan = planMarketplaceRelease({
      packages,
      channel: flags.channel,
      operation: flags.operation,
      sourceSha: flags['source-sha'],
      versions,
      packageBaseVersions: baseVersions,
      buildId: flags['build-id'],
      releaseId: flags['release-id'],
      dryRun: flags['dry-run'] === 'true',
      allowEmpty: flags['allow-empty'] === 'true',
      registryUrl: flags['registry-url'] ?? '',
      runId: flags['run-id'] ?? '',
    });
    const output = `${JSON.stringify(plan, null, 2)}\n`;
    if (flags.output) writeFileSync(resolve(flags.output), output);
    process.stdout.write(output);
    return;
  }

  if (command === 'select-changed') {
    const packages = parseJsonFlag(flags.packages, 'packages', []);
    const previousFingerprints = parseJsonFlag(flags['previous-fingerprints'], 'previous-fingerprints', {});
    const currentFingerprints = parseJsonFlag(flags['current-fingerprints'], 'current-fingerprints', {});
    const dependencyGraph = parseJsonFlag(flags['dependency-graph'], 'dependency-graph', {});
    const result = selectChangedMarketplacePackages({
      packages,
      previousFingerprints,
      currentFingerprints,
      dependencyGraph,
    });
    const output = `${JSON.stringify(result, null, 2)}\n`;
    if (flags.output) writeFileSync(resolve(flags.output), output);
    process.stdout.write(output);
    return;
  }

  if (command === 'verify-packed') {
    const packedManifest = JSON.parse(readFileSync(resolve(flags['tarball-manifest']), 'utf8'));
    const verified = verifyPackedTarballIdentity({
      expectedName: flags['expected-name'],
      expectedVersion: flags['expected-version'],
      packedManifest,
    });
    process.stdout.write(`${JSON.stringify(verified, null, 2)}\n`);
    return;
  }

  if (command === 'attest') {
    const plan = JSON.parse(readFileSync(resolve(flags.plan), 'utf8'));
    const artifacts = JSON.parse(readFileSync(resolve(flags.artifacts), 'utf8'));
    const manifest = buildAttestationManifest({
      releaseId: plan.releaseId,
      operation: plan.operation,
      channel: plan.targetPublishChannel,
      sourceSha: plan.sourceSha,
      runId: flags['run-id'] ?? plan.runId,
      registryUrl: flags['registry-url'] ?? plan.registryUrl,
      packages: artifacts,
    });
    const output = `${JSON.stringify(manifest, null, 2)}\n`;
    if (flags.output) writeFileSync(resolve(flags.output), output);
    process.stdout.write(output);
    return;
  }

  if (command === 'check-defaults') {
    const previousDefaults = JSON.parse(readFileSync(resolve(flags.previous), 'utf8'));
    const nextDefaults = JSON.parse(readFileSync(resolve(flags.next), 'utf8'));
    const result = checkUnchangedDefaults({ previousDefaults, nextDefaults });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === 'promote') {
    const plan = JSON.parse(readFileSync(resolve(flags.plan), 'utf8'));
    const registryUrl = flags['registry-url'] ?? process.env.KB_MARKETPLACE_REGISTRY_URL;
    const authToken = process.env.KB_MARKETPLACE_PUBLISH_TOKEN;
    if (!registryUrl) throw new Error('KB_MARKETPLACE_REGISTRY_URL or --registry-url is required');
    const results = [];
    for (const pkg of plan.packages) {
      const current = await getPackageChannels({
        registryUrl,
        authorHandle: pkg.authorHandle,
        name: pkg.registryName,
        authToken,
      });
      const expectedRevision = current?.[plan.channel]?.revision ?? 0;
      const promoted = await promotePackageChannel({
        registryUrl,
        authToken,
        authorHandle: pkg.authorHandle,
        name: pkg.registryName,
        channel: plan.channel,
        version: pkg.version,
        expectedRevision,
      });
      results.push(promoted);
    }
    process.stdout.write(`${JSON.stringify({ releaseId: plan.releaseId, operation: 'promote', results }, null, 2)}\n`);
    return;
  }

  if (command === 'rollback') {
    const plan = JSON.parse(readFileSync(resolve(flags.plan), 'utf8'));
    const registryUrl = flags['registry-url'] ?? process.env.KB_MARKETPLACE_REGISTRY_URL;
    const authToken = process.env.KB_MARKETPLACE_PUBLISH_TOKEN;
    if (!registryUrl) throw new Error('KB_MARKETPLACE_REGISTRY_URL or --registry-url is required');
    const results = [];
    for (const pkg of plan.packages) {
      const rolled = await rollbackPackageChannel({
        registryUrl,
        authToken,
        authorHandle: pkg.authorHandle,
        name: pkg.registryName,
        channel: plan.channel,
        targetVersion: pkg.version,
      });
      results.push(rolled);
    }
    process.stdout.write(`${JSON.stringify({ releaseId: plan.releaseId, operation: 'rollback', results }, null, 2)}\n`);
    return;
  }

  if (command === 'publish') {
    const manifest = JSON.parse(readFileSync(resolve(flags.manifest), 'utf8'));
    const artifactsDir = resolve(flags['artifacts-dir']);
    const registryUrl = flags['registry-url'] ?? process.env.KB_MARKETPLACE_REGISTRY_URL;
    const authToken = process.env.KB_MARKETPLACE_PUBLISH_TOKEN;
    if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) {
      process.stdout.write(`${JSON.stringify({
        releaseId: manifest.releaseId,
        operation: 'publish',
        zeroPublish: true,
        publishedCount: 0,
        reusedCount: 0,
        results: [],
      }, null, 2)}\n`);
      return;
    }
    if (!registryUrl) throw new Error('KB_MARKETPLACE_REGISTRY_URL or --registry-url is required');

    // Read all tarballs first so preflight verifies every package before ANY write.
    const batch = manifest.packages.map((pkg) => ({
      authorHandle: DEFAULT_AUTHOR_HANDLE,
      tarballBytes: readFileSync(resolve(artifactsDir, pkg.tarball)),
      integrity: pkg.integrity,
      meta: {
        name: packageRegistryName(pkg.name),
        version: pkg.version,
        identity: pkg.identity,
      },
      visibility: 'public',
      primaryKind: pkg.kind,
    }));

    const outcome = await publishMarketplaceBatch({
      registryUrl,
      authToken,
      authorHandle: DEFAULT_AUTHOR_HANDLE,
      packages: batch,
      channel: manifest.channel,
      expectedOfficial: true,
    });
    process.stdout.write(`${JSON.stringify({
      releaseId: manifest.releaseId,
      operation: 'publish',
      ...outcome,
    }, null, 2)}\n`);
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  });
}
