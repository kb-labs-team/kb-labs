import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep, join } from 'node:path';
import {
  computeSha256Integrity,
  computeSha512Integrity,
  createMarketplaceReleaseManifest,
  computeMarketplaceArtifactClosure,
  readMarketplacePackageJSON,
  selectMarketplaceCandidateSource,
  verifyIntegrity,
} from './marketplace-release-artifact.mjs';
import { isDeepStrictEqual } from 'node:util';
import semver from 'semver';

const SCHEMA = 'kb.create.marketplace-release-manifest/v3';
const EXACT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const SRI_TOKEN = /^(?:sha1|sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/;

export function readMarketplaceReleaseManifest({ path, artifactsDir, platformArtifactsDir, expectedCandidate, configuredAdapters, expectedMarketplacePackages, expectedMarketplacePlugins = [], marketplaceSources }) {
  if (!path) throw new Error('verified Marketplace release manifest is required');

  let input;
  try {
    input = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read verified Marketplace release manifest: ${error.message}`);
  }
  if (input?.schema !== SCHEMA) {
    throw new Error(`verified Marketplace release manifest must use schema ${SCHEMA}`);
  }
  if (!Array.isArray(input.adapters) || !Array.isArray(input.plugins) || !Array.isArray(input.marketplaceDefaults)) {
    throw new Error('verified Marketplace release manifest must provide adapters, plugins, and marketplaceDefaults arrays');
  }
  verifyCandidateIdentity(input.candidate, expectedCandidate);
  const expectedRoots = [...expectedMarketplacePackages, ...expectedMarketplacePlugins];
  const stagePackages = verifyStageEvidence(input.stage, artifactsDir, expectedRoots);

  const expectedPackages = new Set(configuredAdapters);
  if (expectedPackages.size === 0) {
    throw new Error('platform release config declares no Marketplace default adapters');
  }

  const adaptersByPackage = new Map();
  for (const [index, adapter] of input.adapters.entries()) {
    validateAdapterMetadata(adapter, index);
    const staged = stagePackages.get(adapter.package);
    if (!staged || staged.version !== adapter.version || staged.sha256 !== adapter.sha256.toLowerCase()) {
      throw new Error(`verified Marketplace adapter metadata does not match staged package evidence for ${adapter.package}`);
    }
    if (adaptersByPackage.has(adapter.package)) {
      throw new Error(`verified Marketplace release manifest repeats adapter package ${adapter.package}`);
    }
    adaptersByPackage.set(adapter.package, adapter);
  }
  if (adaptersByPackage.size !== expectedMarketplacePackages.length || expectedMarketplacePackages.some(packageName => !adaptersByPackage.has(packageName))) {
    throw new Error('verified Marketplace adapter metadata package set does not match configured Marketplace roots');
  }
  const pluginsByPackage = new Map();
  const pluginIDs = new Set();
  for (const [index, plugin] of input.plugins.entries()) {
    validatePluginMetadata(plugin, index);
    const staged = stagePackages.get(plugin.package);
    if (!staged || staged.version !== plugin.version || staged.sha256 !== plugin.sha256.toLowerCase()) {
      throw new Error(`verified Marketplace plugin metadata does not match staged package evidence for ${plugin.package}`);
    }
    if (pluginsByPackage.has(plugin.package) || pluginIDs.has(plugin.id)) {
      throw new Error(`verified Marketplace release manifest repeats plugin ${plugin.id}/${plugin.package}`);
    }
    pluginsByPackage.set(plugin.package, plugin);
    pluginIDs.add(plugin.id);
  }
  if (pluginsByPackage.size !== expectedMarketplacePlugins.length || expectedMarketplacePlugins.some(packageName => !pluginsByPackage.has(packageName))) {
    throw new Error('verified Marketplace plugin metadata package set does not match configured product plugin roots');
  }

  const defaultsByPackage = new Map();
  const defaultIDs = new Set();
  for (const [index, pin] of input.marketplaceDefaults.entries()) {
    validateMarketplacePin(pin, index, marketplaceSources);
    if (pin.platformVersion !== input.candidate.platformVersion) {
      throw new Error(`verified Marketplace default pin platformVersion does not match candidate for ${pin.package}`);
    }
    const staged = stagePackages.get(pin.package);
    if (!staged || staged.version !== pin.version || staged.sha256 !== pin.sha256.toLowerCase()) {
      throw new Error(`verified Marketplace default pin does not match staged package evidence for ${pin.package}`);
    }
    if (defaultsByPackage.has(pin.package) || defaultIDs.has(pin.id)) {
      throw new Error(`verified Marketplace release manifest repeats default adapter ${pin.id}/${pin.package}`);
    }
    defaultsByPackage.set(pin.package, pin);
    defaultIDs.add(pin.id);
  }

  for (const [packageName, adapter] of adaptersByPackage) {
    if (adapter.defaultFor?.length) expectedPackages.add(packageName);
  }
  for (const packageName of expectedPackages) {
    if (!adaptersByPackage.has(packageName) || !defaultsByPackage.has(packageName)) {
      throw new Error(`verified Marketplace release manifest is missing metadata or pin for configured Marketplace default ${packageName}`);
    }
  }
  for (const packageName of defaultsByPackage.keys()) {
    if (!expectedPackages.has(packageName)) {
      throw new Error(`verified Marketplace defaults contain unconfigured adapter package ${packageName}`);
    }
  }

  const adapters = [...adaptersByPackage.values()].sort((left, right) => left.package.localeCompare(right.package));
  const plugins = [...pluginsByPackage.values()].sort((left, right) => left.package.localeCompare(right.package));
  const marketplaceDefaults = [];
  for (const packageName of [...expectedPackages].sort()) {
    const adapter = adaptersByPackage.get(packageName);
    const pin = defaultsByPackage.get(packageName);
    if (adapter.id !== pin.id || adapter.version !== pin.version || adapter.package !== pin.package) {
      throw new Error(`Marketplace default pin does not match adapter metadata for ${packageName}`);
    }
    marketplaceDefaults.push(pin);
  }
  const derived = createMarketplaceReleaseManifest({
    artifactsDir,
    config: {
      marketplacePackages: expectedMarketplacePackages,
      marketplacePlugins: expectedMarketplacePlugins,
      marketplaceSources,
      adapters: Object.fromEntries(configuredAdapters.map((packageName, index) => [`binding-${index}`, packageName])),
    },
    candidate: input.candidate,
  });
  const stageDir = resolve(artifactsDir);
  const stageEntriesByName = new Map(
    JSON.parse(readFileSync(join(stageDir, 'manifest.json'), 'utf8')).map(entry => [entry.name, entry]),
  );
  const normalizedDefaults = marketplaceDefaults.map((pin, index) => {
    const derivedPin = derived.marketplaceDefaults[index];
    if (!derivedPin) return pin;
    const allowSha512 = pin.source?.kind === 'npm';
    const stagedEntry = stageEntriesByName.get(pin.package);
    if (pin.integrity !== derivedPin.integrity) {
      if (!allowSha512 || !stagedEntry) return pin;
      const tarballBytes = readFileSync(stageTarballPath(stageDir, stagedEntry.tarball, pin.package));
      if (!verifyIntegrity(tarballBytes, pin.integrity, { allowSha512: true })) return pin;
      // Accept verified sha256 or sha512 npm integrity while comparing all other fields strictly.
      return { ...pin, integrity: derivedPin.integrity };
    }
    return pin;
  });
  if (!isDeepStrictEqual(adapters, derived.adapters) || !isDeepStrictEqual(plugins, derived.plugins) || !isDeepStrictEqual(normalizedDefaults, derived.marketplaceDefaults)) {
    throw new Error('verified Marketplace metadata and pins are not derived from verified Marketplace tarball bytes');
  }
  const runtimeDependencies = platformArtifactsDir
    ? deriveRuntimeDependencies({ platformArtifactsDir, marketplaceArtifactsDir: artifactsDir, roots: [...adapters, ...plugins], marketplaceSource: selectMarketplaceCandidateSource(marketplaceSources) })
    : undefined;
  if (!runtimeDependencies) throw new Error('verified platform candidate artifacts are required to resolve Marketplace runtime dependencies');
  for (const adapter of adapters) adapter.runtimeDependencies = runtimeDependencies.get(adapter.package);
  for (const plugin of plugins) plugin.runtimeDependencies = runtimeDependencies.get(plugin.package);
  return { adapters, plugins, marketplaceDefaults };
}

function deriveRuntimeDependencies({ platformArtifactsDir, marketplaceArtifactsDir, roots, marketplaceSource }) {
  const platformTargets = new Map();
  const marketplaceTargets = new Map();
  const targets = new Map();
  const platformNames = new Set();
  const packageJSONByName = new Map();
  const readTargets = (directory, label, destination, integrityFn) => {
    const manifestPath = join(directory, 'manifest.json');
    let rows;
    try { rows = JSON.parse(readFileSync(manifestPath, 'utf8')); }
    catch (error) { throw new Error(`cannot read ${label} artifact manifest: ${error.message}`); }
    if (!Array.isArray(rows)) throw new Error(`${label} artifact manifest must contain an array`);
    for (const row of rows) {
      if (!row || typeof row.name !== 'string' || typeof row.version !== 'string' || typeof row.tarball !== 'string' || !SHA256.test(row.sha256 ?? '')) {
        throw new Error(`${label} artifact manifest contains an incomplete package identity`);
      }
      const tarballPath = stageTarballPath(directory, row.tarball, row.name);
      const bytes = readFileSync(tarballPath);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (sha256 !== row.sha256.toLowerCase()) throw new Error(`${label} package ${row.name} sha256 does not match artifact bytes`);
      const packageJSON = readMarketplacePackageJSON(tarballPath, row.name);
      if (packageJSON.name !== row.name || packageJSON.version !== row.version) {
        throw new Error(`${label} package ${row.name} identity/version does not match artifact bytes`);
      }
      const target = {
        version: row.version,
        sha256,
        integrity: integrityFn(bytes),
        packageJSON,
      };
      const previous = destination.get(row.name);
      if (previous && (previous.version !== target.version || previous.sha256 !== target.sha256 || previous.integrity !== target.integrity)) {
        throw new Error(`${label} contains conflicting exact artifacts for ${row.name}`);
      }
      destination.set(row.name, target);
    }
  };
  const marketplaceIntegrityFn = marketplaceSource?.kind === 'registry'
    ? computeSha256Integrity
    : computeSha512Integrity;
  readTargets(resolve(platformArtifactsDir), 'platform candidate', platformTargets, computeSha512Integrity);
  readTargets(resolve(marketplaceArtifactsDir), 'Marketplace candidate', marketplaceTargets, marketplaceIntegrityFn);
  for (const [name, platformTarget] of platformTargets) {
    const marketplaceTarget = marketplaceTargets.get(name);
    if (marketplaceTarget && platformTarget.version === marketplaceTarget.version &&
        platformTarget.sha256 !== marketplaceTarget.sha256) {
      throw new Error(`candidate package sets contain conflicting exact artifacts for ${name}`);
    }
    // Platform candidates intentionally version their shared runtime closure
    // for Journey update indexes. When the same package name occurs in both
    // sets at different versions, the active platform artifact is the sole
    // install identity; Marketplace packages must resolve against that exact
    // candidate rather than treating the two candidate sets as a collision.
    targets.set(name, platformTarget);
    platformNames.add(name);
    packageJSONByName.set(name, platformTarget.packageJSON);
  }
  for (const [name, marketplaceTarget] of marketplaceTargets) {
    if (targets.has(name)) continue;
    targets.set(name, marketplaceTarget);
    packageJSONByName.set(name, marketplaceTarget.packageJSON);
  }

  const result = new Map();
  for (const adapter of roots) {
    const rows = new Map();
    const visited = new Set();
    const visit = owner => {
      if (visited.has(owner)) return;
      visited.add(owner);
      const ownerPackageJSON = packageJSONByName.get(owner);
      if (!ownerPackageJSON) throw new Error(`verified Marketplace package bytes are missing for runtime dependency owner ${owner}`);
      const optionalPeers = new Set(Object.entries(ownerPackageJSON.peerDependenciesMeta ?? {})
        .filter(([, metadata]) => metadata?.optional === true).map(([name]) => name));
      for (const [section, dependencyType] of [['dependencies', 'dependency'], ['optionalDependencies', 'optional'], ['peerDependencies', 'peer']]) {
        for (const [name, range] of Object.entries(ownerPackageJSON[section] ?? {})) {
          if (section === 'peerDependencies' && optionalPeers.has(name)) continue;
          if (!name.startsWith('@kb-labs/')) continue;
          if (typeof range !== 'string' || range.startsWith('workspace:') || range.startsWith('link:') || !semver.validRange(range)) {
            throw new Error(`${owner} has an unresolved internal ${section} range for ${name}: ${String(range)}`);
          }
          const target = targets.get(name);
          if (!target) throw new Error(`${owner} requires internal package ${name}, which is absent from both verified candidate package sets`);
          if (!semver.satisfies(target.version, range, { includePrerelease: true })) {
            throw new Error(`${owner} requires ${name}@${range}, but candidate provides ${target.version}`);
          }
          const key = `${owner}\0${name}\0${range}\0${dependencyType}`;
          const ownerType = platformNames.has(name) ? 'platform' : 'marketplace';
          if (ownerType === 'marketplace' && dependencyType === 'peer' && !['npm', 'registry'].includes(marketplaceSource?.kind)) {
            throw new Error(`Marketplace-owned peer ${name} required by ${owner} cannot be materialized from the configured ${marketplaceSource?.kind ?? 'unknown'} source; use a source that supports exact runtime providers or remove the required peer edge.`);
          }
          rows.set(key, {
            from: owner,
            package: name,
            range,
            version: target.version,
            sha256: target.sha256,
            integrity: target.integrity,
            dependencyType,
            owner: ownerType,
            ...(ownerType === 'marketplace' ? { source: marketplaceSource } : {}),
          });
          visit(name);
        }
      }
    };
    visit(adapter.package);
    result.set(adapter.package, [...rows.values()].sort((a, b) => a.package.localeCompare(b.package) || a.range.localeCompare(b.range) || a.dependencyType.localeCompare(b.dependencyType)));
  }
  return result;
}

function verifyCandidateIdentity(actual, expected) {
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) throw new Error('verified Marketplace release manifest is missing candidate identity');
  if (!expected || typeof expected !== 'object') throw new Error('expected Marketplace candidate identity is required');
  for (const field of ['id', 'commitSha', 'runId', 'platformVersion']) {
    if (typeof actual[field] !== 'string' || actual[field] !== expected[field]) {
      throw new Error(`Marketplace candidate ${field} does not match the active candidate workflow`);
    }
  }
}

function verifyStageEvidence(stage, artifactsDir, expectedPackages) {
  if (!stage || typeof stage !== 'object' || !Array.isArray(stage.packages) || typeof stage.manifestSha256 !== 'string') {
    throw new Error('verified Marketplace release manifest is missing stage evidence');
  }
  if (!artifactsDir || !Array.isArray(expectedPackages) || expectedPackages.length === 0) {
    throw new Error('Marketplace stage artifact directory and exact expected package set are required');
  }
  const stageDirectory = resolve(artifactsDir);
  const stageManifestPath = join(stageDirectory, 'manifest.json');
  if (!existsSync(stageManifestPath)) throw new Error('Marketplace stage artifact is missing manifest.json');
  const stageBytes = readFileSync(stageManifestPath);
  const manifestDigest = createHash('sha256').update(stageBytes).digest('hex');
  if (manifestDigest !== stage.manifestSha256.toLowerCase()) throw new Error('Marketplace stage manifest digest does not match candidate evidence');
  let entries;
  try { entries = JSON.parse(stageBytes.toString('utf8')); }
  catch (error) { throw new Error(`Marketplace stage manifest is invalid JSON: ${error.message}`); }
  if (!Array.isArray(entries)) throw new Error('Marketplace stage manifest must contain an artifact array');
  const expected = new Set(expectedPackages);
  const actual = new Map();
  const packageJSONByName = new Map();
  for (const [index, item] of entries.entries()) {
    if (!item || typeof item.name !== 'string' || typeof item.version !== 'string' || typeof item.tarball !== 'string' || typeof item.sha256 !== 'string') {
      throw new Error(`Marketplace stage entry ${index} has incomplete artifact identity`);
    }
    if (actual.has(item.name)) throw new Error(`duplicate Marketplace stage package ${item.name}`);
    if (!SHA256.test(item.sha256)) throw new Error(`Marketplace stage package ${item.name} has an invalid sha256`);
    const tarballPath = stageTarballPath(stageDirectory, item.tarball, item.name);
    const digest = createHash('sha256').update(readFileSync(tarballPath)).digest('hex');
    if (digest !== item.sha256.toLowerCase()) throw new Error(`Marketplace stage package ${item.name} sha256 does not match artifact bytes`);
    const packageJSON = readMarketplacePackageJSON(tarballPath, item.name);
    if (packageJSON.name !== item.name || packageJSON.version !== item.version) {
      throw new Error(`Marketplace stage package ${item.name} package.json identity/version does not match stage manifest`);
    }
    packageJSONByName.set(item.name, packageJSON);
    actual.set(item.name, { version: item.version, sha256: digest });
  }
  for (const packageName of expected) if (!actual.has(packageName)) throw new Error(`Marketplace stage is missing configured package ${packageName}`);
  const closure = computeMarketplaceArtifactClosure(expected, packageJSONByName);
  if (actual.size !== closure.size || [...actual.keys()].some(packageName => !closure.has(packageName))) {
    throw new Error('Marketplace stage package set does not match the runtime workspace dependency closure');
  }
  const declared = new Map();
  for (const [index, item] of stage.packages.entries()) {
    if (!item || typeof item.package !== 'string' || typeof item.version !== 'string' || typeof item.sha256 !== 'string') {
      throw new Error(`Marketplace stage evidence package ${index} is incomplete`);
    }
    if (declared.has(item.package)) throw new Error(`Marketplace stage evidence repeats package ${item.package}`);
    declared.set(item.package, { version: item.version, sha256: item.sha256.toLowerCase() });
  }
  if (declared.size !== actual.size || [...actual].some(([name, row]) => {
    const declaredRow = declared.get(name);
    return !declaredRow || declaredRow.version !== row.version || declaredRow.sha256 !== row.sha256;
  })) throw new Error('Marketplace stage evidence does not match verified stage artifact bytes');
  return actual;
}

function stageTarballPath(stageDirectory, relativePath, packageName) {
  if (isAbsolute(relativePath) || relativePath.includes('\\')) throw new Error(`Marketplace stage package ${packageName} tarball path must be relative`);
  const absolute = resolve(stageDirectory, relativePath);
  const rel = relative(stageDirectory, absolute);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || basename(absolute) !== relativePath.split('/').at(-1)) {
    throw new Error(`Marketplace stage package ${packageName} tarball path escapes the stage directory`);
  }
  if (!existsSync(absolute)) throw new Error(`Marketplace stage package ${packageName} tarball is missing`);
  return absolute;
}

export function configuredAdapterPackageNames(bindings) {
  const names = new Set();
  for (const [slot, specifier] of Object.entries(bindings ?? {})) {
    if (typeof specifier !== 'string' || specifier.length === 0) {
      throw new Error(`platform adapter binding ${slot} must be a package specifier`);
    }
    const segments = specifier.split('/');
    const rootSegments = specifier.startsWith('@') ? 2 : 1;
    if (segments.length < rootSegments || segments.slice(0, rootSegments).some(segment => segment.length === 0)) {
      throw new Error(`platform adapter binding ${slot} has an invalid package specifier: ${specifier}`);
    }
    names.add(segments.slice(0, rootSegments).join('/'));
  }
  return [...names].sort();
}

function validateAdapterMetadata(adapter, index) {
  const label = `verified Marketplace adapter metadata at index ${index}`;
  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) throw new Error(`${label} must be an object`);
  for (const field of ['id', 'package', 'version', 'tarball', 'sha256']) {
    if (typeof adapter[field] !== 'string' || adapter[field].length === 0) throw new Error(`${label} is missing ${field}`);
  }
  if (!EXACT_VERSION.test(adapter.version)) throw new Error(`${label} version must be exact SemVer`);
  if (!SHA256.test(adapter.sha256)) throw new Error(`${label} sha256 must be a 64-character hexadecimal digest`);
  if (!Array.isArray(adapter.provides) || adapter.provides.length === 0 || adapter.provides.some(value => typeof value !== 'string' || value.length === 0)) {
    throw new Error(`${label} provides must be a non-empty string array`);
  }
  if (adapter.defaultFor !== undefined && (!Array.isArray(adapter.defaultFor) || adapter.defaultFor.some(value => typeof value !== 'string' || value.length === 0))) {
    throw new Error(`${label} defaultFor must be a string array`);
  }
  if (adapter.config !== undefined && !Array.isArray(adapter.config)) throw new Error(`${label} config must be an array`);
  validateURL(adapter.tarball, `${label} tarball`);
}

function validatePluginMetadata(plugin, index) {
  const label = `verified Marketplace plugin metadata at index ${index}`;
  if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) throw new Error(`${label} must be an object`);
  for (const field of ['id', 'package', 'version', 'tarball', 'sha256']) {
    if (typeof plugin[field] !== 'string' || plugin[field].length === 0) throw new Error(`${label} is missing ${field}`);
  }
  if (!EXACT_VERSION.test(plugin.version)) throw new Error(`${label} version must be exact SemVer`);
  if (!SHA256.test(plugin.sha256)) throw new Error(`${label} sha256 must be a 64-character hexadecimal digest`);
  validateURL(plugin.tarball, `${label} tarball`);
}

function validateMarketplacePin(pin, index, marketplaceSources) {
  const label = `verified Marketplace default pin at index ${index}`;
  if (!pin || typeof pin !== 'object' || Array.isArray(pin)) throw new Error(`${label} must be an object`);
  for (const field of ['id', 'package', 'version', 'platformVersion', 'sha256', 'integrity']) {
    if (typeof pin[field] !== 'string' || pin[field].length === 0) throw new Error(`${label} is missing ${field}`);
  }
  if (!EXACT_VERSION.test(pin.version)) throw new Error(`${label} version must be exact SemVer`);
  if (!EXACT_VERSION.test(pin.platformVersion)) throw new Error(`${label} platformVersion must be exact SemVer`);
  if (!SHA256.test(pin.sha256)) throw new Error(`${label} sha256 must be a 64-character hexadecimal digest`);
  if (!pin.integrity.split(/\s+/).every(token => SRI_TOKEN.test(token))) throw new Error(`${label} integrity must contain valid SRI tokens`);
  if (!pin.source || typeof pin.source !== 'object' || Array.isArray(pin.source) ||
    !['npm', 'registry'].includes(pin.source.kind) || typeof pin.source.url !== 'string') {
    throw new Error(`${label} source must declare kind npm or registry and an absolute HTTP(S) URL`);
  }
  const sourceURL = validateURL(pin.source.url, `${label} source URL`);
  const sourceMatches = marketplaceSources.some(source =>
    source?.kind === pin.source.kind && normalizeURL(source?.url) === normalizeURL(sourceURL.href));
  if (!sourceMatches) throw new Error(`${label} source is not declared in platform marketplace.sources`);
}

function validateURL(value, label) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} must be an absolute HTTP(S) URL`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname ||
    parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${label} must be an absolute HTTP(S) URL without credentials, query, or fragment`);
  }
  return parsed;
}

function normalizeURL(value) {
  try {
    const url = new URL(value);
    url.pathname = url.pathname.replace(/\/$/, '');
    return url.href.replace(/\/$/, '');
  } catch {
    return '';
  }
}
