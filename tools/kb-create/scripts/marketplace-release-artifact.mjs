import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

const SCHEMA = 'kb.create.marketplace-release-manifest/v3';
const SHA256 = /^[a-f0-9]{64}$/i;
const FULL_SHA = /^[a-f0-9]{40}$/i;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const EXACT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const SRI_TOKEN = /^(?:sha1|sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/;

/** Compute canonical SHA-256 SRI matching Marketplace Registry Ed25519 signing. */
export function computeSha256Integrity(bytes) {
  return `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
}

/** Compute canonical SHA-512 SRI matching pnpm-lock.yaml integrity for npm/Verdaccio sources. */
export function computeSha512Integrity(bytes) {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

/**
 * Verify one or more whitespace-separated SRI tokens against exact tarball bytes.
 * Always accepts `sha256-<base64>`. Accepts `sha512-<base64>` only
 * when `allowSha512` is true (e.g. npm/Verdaccio entries).
 */
export function verifyIntegrity(bytes, integrity, { allowSha512 = true } = {}) {
  if (typeof integrity !== 'string' || integrity.trim().length === 0) return false;
  const tokens = integrity.trim().split(/\s+/);
  if (tokens.length === 0) return false;
  for (const token of tokens) {
    if (!SRI_TOKEN.test(token)) return false;
    const dashIndex = token.indexOf('-');
    const algorithm = token.slice(0, dashIndex);
    const expectedDigest = token.slice(dashIndex + 1);
    if (algorithm === 'sha256') {
      const actualDigest = createHash('sha256').update(bytes).digest('base64');
      if (actualDigest !== expectedDigest) return false;
    } else if (algorithm === 'sha512' && allowSha512) {
      const actualDigest = createHash('sha512').update(bytes).digest('base64');
      if (actualDigest !== expectedDigest) return false;
    } else {
      return false;
    }
  }
  return true;
}

export function createMarketplaceReleaseManifest({ artifactsDir, config, candidate, outputPath }) {
  const stageDirectory = resolve(artifactsDir);
  validateCandidate(candidate);
  if (!Array.isArray(config?.marketplacePackages) || config.marketplacePackages.length === 0) {
    throw new Error('release config must declare a non-empty marketplacePackages list');
  }
  if (config.marketplacePlugins !== undefined && (!Array.isArray(config.marketplacePlugins) ||
      config.marketplacePlugins.some(name => typeof name !== 'string' || name.length === 0) ||
      new Set(config.marketplacePlugins).size !== config.marketplacePlugins.length ||
      config.marketplacePlugins.some(name => config.marketplacePackages.includes(name)))) {
    throw new Error('release config marketplacePlugins must contain unique package roots distinct from adapters');
  }
  const source = selectMarketplaceCandidateSource(config?.marketplaceSources);
  const stageManifestPath = join(stageDirectory, 'manifest.json');
  if (!existsSync(stageManifestPath)) throw new Error(`Marketplace stage manifest is missing: ${stageManifestPath}`);
  const stageManifestBytes = readFileSync(stageManifestPath);
  let stageEntries;
  try {
    stageEntries = JSON.parse(stageManifestBytes.toString('utf8'));
  } catch (error) {
    throw new Error(`Marketplace stage manifest is invalid JSON: ${error.message}`);
  }
  if (!Array.isArray(stageEntries) || stageEntries.length === 0) {
    throw new Error('Marketplace stage does not contain configured adapter/plugin roots; no package artifacts were found');
  }

  const expectedAdapters = new Set(config.marketplacePackages);
  const expectedPlugins = new Set(config.marketplacePlugins ?? []);
  const expectedPackages = new Set([...expectedAdapters, ...expectedPlugins]);
  if ([...expectedPackages].some(name => typeof name !== 'string' || name.length === 0)) {
    throw new Error('release config marketplacePackages must contain package names');
  }
  const entries = new Map();
  const configuredDefaults = configuredAdapterPackages(config.adapters);
  for (const [index, item] of stageEntries.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`Marketplace stage entry ${index} must be an object`);
    for (const field of ['name', 'version', 'tarball', 'sha256']) {
      if (typeof item[field] !== 'string' || item[field].length === 0) throw new Error(`Marketplace stage entry ${index} is missing ${field}`);
    }
    if (entries.has(item.name)) throw new Error(`duplicate Marketplace stage package ${item.name}`);
    if (!SHA256.test(item.sha256)) throw new Error(`Marketplace stage package ${item.name} has an invalid sha256`);
    entries.set(item.name, item);
  }
  for (const name of expectedPackages) {
    if (!entries.has(name)) throw new Error(`Marketplace stage does not contain every configured Marketplace adapter/plugin root; missing ${name}`);
  }

  const stagePackages = [];
  const packageJSONByName = new Map();
  const bytesByPackage = new Map();
  for (const packageName of [...entries.keys()].sort()) {
    const item = entries.get(packageName);
    const tarballPath = resolveStageTarball(stageDirectory, item.tarball, packageName);
    const tarballBytes = readFileSync(tarballPath);
    const sha256 = createHash('sha256').update(tarballBytes).digest('hex');
    if (sha256.toLowerCase() !== item.sha256.toLowerCase()) {
      throw new Error(`Marketplace stage package ${packageName} sha256 does not match the staged tarball bytes`);
    }
    const files = readPackageFiles(tarballPath, packageName, expectedPackages.has(packageName));
    const packageJSON = parsePackageJSON(files.get('package/package.json'), packageName);
    if (packageJSON.name !== packageName || packageJSON.version !== item.version) {
      throw new Error(`Marketplace stage package ${packageName} package.json identity/version does not match stage manifest`);
    }
    packageJSONByName.set(packageName, packageJSON);
    bytesByPackage.set(packageName, { item, files, tarballBytes, sha256 });
    stagePackages.push({ package: packageName, version: item.version, sha256 });
  }
  const closure = computeMarketplaceArtifactClosure(expectedPackages, packageJSONByName);
  if (closure.size !== entries.size || [...entries.keys()].some(packageName => !closure.has(packageName))) {
    throw new Error('Marketplace stage package set does not match the runtime workspace dependency closure');
  }

  const adapters = [];
  const plugins = [];
  const marketplaceDefaults = [];
  for (const packageName of [...expectedAdapters].sort()) {
    const { item, files, tarballBytes, sha256 } = bytesByPackage.get(packageName);
    const adapterManifest = parseAdapterManifest(files.get('package/dist/manifest.json'), packageName);
    const provides = implementsToCapabilities(adapterManifest.implements, packageName);
    const defaultFor = validateDefaultFor(adapterManifest.defaultFor, provides, packageName);
    const configRequirements = parseRequirements(files, packageName);
    if (Object.keys(adapterManifest.configSchema ?? {}).length > 0 && configRequirements === undefined) {
      throw new Error(`Marketplace stage package ${packageName} has configSchema but no generated kb-create.requirements.json`);
    }
    const tarballURL = npmTarballURL(source.url, packageName, item.version);
    const metadata = {
      id: adapterManifest.id,
      package: packageName,
      version: item.version,
      sha256,
      tarball: tarballURL,
      provides,
      ...(defaultFor.length ? { defaultFor } : {}),
      ...(configRequirements !== undefined ? { config: configRequirements } : {}),
      ...(adapterManifest.compatibility?.platformRange ? { platformRange: adapterManifest.compatibility.platformRange } : {}),
      ...(adapterManifest.compatibility?.sdkRange ? { sdkRange: adapterManifest.compatibility.sdkRange } : {}),
    };
    adapters.push(metadata);
    if (defaultFor.length > 0 || configuredDefaults.has(packageName)) {
      marketplaceDefaults.push({
        id: adapterManifest.id,
        package: packageName,
        version: item.version,
        platformVersion: candidate.platformVersion,
        sha256,
        integrity: source.kind === 'registry'
          ? computeSha256Integrity(tarballBytes)
          : computeSha512Integrity(tarballBytes),
        source,
      });
    }
  }
  for (const packageName of [...expectedPlugins].sort()) {
    const { item, files, sha256 } = bytesByPackage.get(packageName);
    const pluginManifest = parsePluginManifest(files.get('package/dist/manifest.json'), packageName);
    plugins.push({
      id: pluginManifest.id,
      package: packageName,
      version: item.version,
      sha256,
      tarball: npmTarballURL(source.url, packageName, item.version),
    });
  }

  const manifest = {
    schema: SCHEMA,
    candidate: { ...candidate },
    stage: {
      manifestSha256: createHash('sha256').update(stageManifestBytes).digest('hex'),
      packages: stagePackages.sort((left, right) => left.package.localeCompare(right.package)),
    },
    adapters,
    plugins,
    marketplaceDefaults,
  };
  if (outputPath) writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
  return outputPath ? resolve(outputPath) : manifest;
}

function validateCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') throw new Error('candidate identity is required');
  for (const field of ['id', 'commitSha', 'runId', 'platformVersion']) {
    if (typeof candidate[field] !== 'string' || candidate[field].length === 0) throw new Error(`candidate identity is missing ${field}`);
  }
  if (!SAFE_ID.test(candidate.id)) throw new Error('candidate identity id is invalid');
  if (!FULL_SHA.test(candidate.commitSha)) throw new Error('candidate identity commitSha must be a full Git SHA');
  if (!EXACT_VERSION.test(candidate.platformVersion)) throw new Error('candidate platformVersion must be exact SemVer');
  if (!/^\d+$/.test(candidate.runId)) throw new Error('candidate identity runId must be a decimal workflow run id');
}

export function selectMarketplaceCandidateSource(marketplaceSources) {
  if (!Array.isArray(marketplaceSources) || marketplaceSources.length < 1 || marketplaceSources.length > 2) {
    throw new Error('Marketplace candidate release requires one configured source or [registry, npm] sources');
  }
  const validated = marketplaceSources.map(validateSource);
  if (validated.length === 1) return validated[0];
  if (validated[0].kind !== 'registry' || validated[1].kind !== 'npm') {
    throw new Error('Dual Marketplace candidate sources must be ordered as [registry, npm]');
  }
  return validated[1];
}

function validateSource(source) {
  if (!source || typeof source !== 'object' || !['npm', 'registry'].includes(source.kind)) {
    throw new Error('Marketplace candidate source must declare kind npm or registry');
  }
  let url;
  try { url = new URL(source.url); } catch { throw new Error('Marketplace candidate source URL must be absolute HTTP(S)'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Marketplace candidate source URL must be absolute HTTP(S) without credentials, query, or fragment');
  }
  return { kind: source.kind, url: url.href.replace(/\/$/, '') };
}

function configuredAdapterPackages(bindings) {
  const names = new Set();
  for (const [slot, specifier] of Object.entries(bindings ?? {})) {
    if (typeof specifier !== 'string' || specifier.length === 0) throw new Error(`platform adapter binding ${slot} must be a package specifier`);
    const rootSegments = specifier.startsWith('@') ? 2 : 1;
    const segments = specifier.split('/');
    if (segments.length < rootSegments || segments.slice(0, rootSegments).some(segment => !segment)) {
      throw new Error(`platform adapter binding ${slot} has an invalid package specifier: ${specifier}`);
    }
    names.add(segments.slice(0, rootSegments).join('/'));
  }
  return names;
}

function resolveStageTarball(stageDirectory, relativePath, packageName) {
  if (isAbsolute(relativePath) || relativePath.includes('\\')) throw new Error(`Marketplace stage package ${packageName} tarball path must be relative`);
  const absolute = resolve(stageDirectory, relativePath);
  const rel = relative(stageDirectory, absolute);
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..') throw new Error(`Marketplace stage package ${packageName} tarball path escapes the stage directory`);
  if (basename(absolute) !== relativePath.split('/').at(-1)) throw new Error(`Marketplace stage package ${packageName} tarball path is invalid`);
  if (!existsSync(absolute)) throw new Error(`Marketplace stage package ${packageName} tarball is missing`);
  return absolute;
}

function readPackageFiles(tarballPath, packageName, requireAdapterManifest = false) {
  const listing = spawnSync('tar', ['-tzf', tarballPath], { encoding: 'utf8' });
  if (listing.status !== 0) throw new Error(`Marketplace stage package ${packageName} tarball is not a readable gzip archive`);
  const names = listing.stdout.split('\n').filter(Boolean);
  const verbose = spawnSync('tar', ['-tvzf', tarballPath], { encoding: 'utf8' });
  if (verbose.status !== 0) throw new Error(`Marketplace stage package ${packageName} tarball metadata cannot be read`);
  const memberLines = verbose.stdout.split('\n').filter(Boolean);
  if (memberLines.length !== names.length || memberLines.some(line => !['-', 'd'].includes(line[0]))) {
    throw new Error(`Marketplace stage package ${packageName} tarball contains a non-regular archive entry`);
  }
  if (names.some(name => /[\r\n\0]/.test(name))) throw new Error(`Marketplace stage package ${packageName} tarball contains an invalid archive path`);
  for (const name of names) {
    const segments = name.replace(/\/$/, '').split('/');
    if (name.startsWith('/') || segments[0] !== 'package' || segments.some(segment => segment === '..' || segment === '.')) {
      throw new Error(`Marketplace stage package ${packageName} tarball contains an unsafe archive path`);
    }
  }
  const required = ['package/package.json', ...(requireAdapterManifest ? ['package/dist/manifest.json'] : [])];
  const selected = new Set([...required, 'package/kb-create.requirements.json', 'package/dist/kb-create.requirements.json']);
  const files = new Map();
  for (const name of names) {
    if (!selected.has(name)) continue;
    const result = spawnSync('tar', ['-xOzf', tarballPath, name], { encoding: 'buffer' });
    if (result.status !== 0) throw new Error(`Marketplace stage package ${packageName} cannot read ${name}`);
    if (files.has(name)) throw new Error(`Marketplace stage package ${packageName} contains duplicate ${name}`);
    files.set(name, result.stdout);
  }
  for (const name of required) if (!files.has(name)) throw new Error(`Marketplace stage package ${packageName} is missing ${name}`);
  return files;
}

export function readMarketplacePackageJSON(tarballPath, packageName) {
  const files = readPackageFiles(tarballPath, packageName, false);
  return parsePackageJSON(files.get('package/package.json'), packageName);
}

export function computeMarketplaceArtifactClosure(roots, packageJSONByName) {
  const closure = new Set();
  const visit = packageName => {
    if (closure.has(packageName)) return;
    const packageJSON = packageJSONByName.get(packageName);
    if (!packageJSON) throw new Error(`Marketplace stage is missing internal workspace package ${packageName}`);
    closure.add(packageName);
    const optionalPeers = new Set(Object.entries(packageJSON.peerDependenciesMeta ?? {})
      .filter(([, metadata]) => metadata?.optional === true)
      .map(([name]) => name));
    const dependencies = [
      ...Object.keys(packageJSON.dependencies ?? {}),
      ...Object.keys(packageJSON.optionalDependencies ?? {}),
      ...Object.keys(packageJSON.peerDependencies ?? {}).filter(name => !optionalPeers.has(name)),
    ];
    for (const dependency of dependencies) {
      if (!dependency.startsWith('@kb-labs/')) continue;
      visit(dependency);
    }
  };
  for (const root of roots) visit(root);
  return closure;
}

function parsePackageJSON(bytes, packageName) {
  try { return JSON.parse(bytes.toString('utf8')); }
  catch (error) { throw new Error(`Marketplace stage package ${packageName} package.json is invalid: ${error.message}`); }
}

function parseAdapterManifest(bytes, packageName) {
  let manifest;
  try { manifest = JSON.parse(bytes.toString('utf8')); }
  catch (error) { throw new Error(`Marketplace stage package ${packageName} dist/manifest.json is invalid: ${error.message}`); }
  if (manifest?.schema !== 'kb.adapter/1' || typeof manifest.id !== 'string' || !manifest.id || !manifest.implements) {
    throw new Error(`Marketplace stage package ${packageName} dist/manifest.json does not contain kb.adapter/1 metadata`);
  }
  return manifest;
}

function parsePluginManifest(bytes, packageName) {
  let manifest;
  try { manifest = JSON.parse(bytes.toString('utf8')); }
  catch (error) { throw new Error(`Marketplace stage package ${packageName} plugin manifest is invalid: ${error.message}`); }
  if (manifest?.schema !== 'kb.plugin/3' || typeof manifest.id !== 'string' || !manifest.id) {
    throw new Error(`Marketplace stage package ${packageName} dist/manifest.json does not contain kb.plugin/3 metadata`);
  }
  return manifest;
}

function implementsToCapabilities(implementsValue, packageName) {
  const values = Array.isArray(implementsValue) ? implementsValue : [implementsValue];
  if (values.length === 0 || values.some(value => typeof value !== 'string' || !value)) {
    throw new Error(`Marketplace stage package ${packageName} adapter manifest has invalid implements`);
  }
  return [...new Set(values.map(value => {
    const stripped = value.replace(/^I/, '');
    return stripped.replace(/^[A-Z]+/, leading => {
      if (leading.length <= 1 || leading.length === stripped.length) return leading.toLowerCase();
      return leading.slice(0, -1).toLowerCase() + leading.slice(-1);
    });
  }))].sort();
}

function validateDefaultFor(value, provides, packageName) {
  if (value === undefined) return [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Marketplace stage package ${packageName} defaultFor must be an object`);
  const slots = Object.keys(value).sort();
  for (const slot of slots) {
    if (!provides.includes(slot)) throw new Error(`Marketplace stage package ${packageName} defaultFor ${slot} is not implemented`);
    if (!Array.isArray(value[slot]) || value[slot].some(segment => typeof segment !== 'string')) {
      throw new Error(`Marketplace stage package ${packageName} defaultFor ${slot} must contain module path segments`);
    }
  }
  return slots;
}

function parseRequirements(files, packageName) {
  for (const path of ['package/kb-create.requirements.json', 'package/dist/kb-create.requirements.json']) {
    const bytes = files.get(path);
    if (!bytes) continue;
    let parsed;
    try { parsed = JSON.parse(bytes.toString('utf8')); }
    catch (error) { throw new Error(`Marketplace stage package ${packageName} requirements file is invalid JSON: ${error.message}`); }
    if (parsed?.schema !== 'kb.create.requirements/v1' || !Array.isArray(parsed.requirements)) {
      throw new Error(`Marketplace stage package ${packageName} requirements file has an invalid schema`);
    }
    return parsed.requirements.map(requirement => ({
      ...requirement,
      ...(Object.hasOwn(requirement, 'default') ? { default: JSON.stringify(requirement.default) } : {}),
    }));
  }
  return undefined;
}

function npmTarballURL(registryURL, packageName, version) {
  const registry = registryURL.replace(/\/$/, '');
  const packageBase = packageName.split('/').at(-1);
  return `${registry}/${packageName}/-/${packageBase}-${version}.tgz`;
}
