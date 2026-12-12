import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep, join } from 'node:path';
import { createMarketplaceReleaseManifest, computeMarketplaceArtifactClosure, readMarketplacePackageJSON } from './marketplace-release-artifact.mjs';
import { isDeepStrictEqual } from 'node:util';

const SCHEMA = 'kb.create.marketplace-release-manifest/v2';
const EXACT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const SRI_TOKEN = /^(?:sha1|sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/;

export function readMarketplaceReleaseManifest({ path, artifactsDir, expectedCandidate, configuredAdapters, expectedMarketplacePackages, marketplaceSources }) {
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
  if (!Array.isArray(input.adapters) || !Array.isArray(input.marketplaceDefaults)) {
    throw new Error('verified Marketplace release manifest must provide adapters and marketplaceDefaults arrays');
  }
  verifyCandidateIdentity(input.candidate, expectedCandidate);
  const stagePackages = verifyStageEvidence(input.stage, artifactsDir, expectedMarketplacePackages);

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
      marketplaceSources,
      adapters: Object.fromEntries(configuredAdapters.map((packageName, index) => [`binding-${index}`, packageName])),
    },
    candidate: input.candidate,
  });
  if (!isDeepStrictEqual(adapters, derived.adapters) || !isDeepStrictEqual(marketplaceDefaults, derived.marketplaceDefaults)) {
    throw new Error('verified Marketplace metadata and pins are not derived from verified Marketplace tarball bytes');
  }
  return { adapters, marketplaceDefaults };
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
