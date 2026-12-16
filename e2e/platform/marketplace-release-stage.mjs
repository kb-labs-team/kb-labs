import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, copyFileSync, rmSync, mkdtempSync, existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  computeMarketplaceArtifactClosure,
  createMarketplaceReleaseManifest,
  readMarketplacePackageJSON,
} from './marketplace-release-artifact.mjs';

export function prepareMarketplaceReleaseStage({ artifacts, config, candidate, outputDir, platformArtifactsDir }) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) throw new Error('Journey Marketplace staging requires packed candidate artifacts');
  if (!Array.isArray(config?.marketplacePackages) || config.marketplacePackages.length === 0) {
    throw new Error('Journey Marketplace staging requires configured adapter package roots');
  }
  const packageJSONByName = new Map(artifacts.map(artifact => [artifact.packageJSON.name, artifact.packageJSON]));
  if (packageJSONByName.size !== artifacts.length) throw new Error('Journey package artifacts contain duplicate package names');
  const marketplaceRoots = new Set([
    ...config.marketplacePackages,
    ...(config.marketplacePlugins ?? []),
  ]);
  const closure = computeMarketplaceArtifactClosure(marketplaceRoots, packageJSONByName);
  const sourceByName = new Map(artifacts.map(artifact => [artifact.packageJSON.name, artifact]));
  const platformByName = platformArtifactsDir ? readPlatformEntries(platformArtifactsDir) : new Map();
  rejectPlatformOwnedRoots(marketplaceRoots, platformByName);
  const root = resolve(outputDir);
  mkdirSync(root, { recursive: true });
  if (readdirSync(root).length > 0) throw new Error(`Journey Marketplace stage directory is not empty: ${root}`);

  const packages = [];
  for (const packageName of [...closure].sort()) {
    const artifact = sourceByName.get(packageName);
    if (!artifact) throw new Error(`Journey Marketplace stage is missing internal runtime dependency ${packageName}`);
    const filename = basename(artifact.filename);
    if (filename !== artifact.filename || filename.includes('\\') || !filename.endsWith('.tgz')) {
      throw new Error(`Journey Marketplace artifact has an invalid tarball filename for ${packageName}`);
    }
    const target = join(root, filename);
    const shared = platformByName.get(packageName);
    if (shared) {
      copyVerifiedArtifact(platformArtifactsDir, shared, root, packageName);
      const packedDigest = createHash('sha256').update(readFileSync(artifact.artifactPath)).digest('hex');
      if (shared.version !== artifact.packageJSON.version || shared.sha256.toLowerCase() !== packedDigest || shared.tarball !== filename) {
        throw new Error(`Packed shared package ${packageName} differs from the Journey platform candidate`);
      }
    } else {
      copyFileSync(artifact.artifactPath, target);
    }
    const bytes = readFileSync(target);
    packages.push({
      name: packageName,
      version: artifact.packageJSON.version,
      tarball: filename,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }
  const stageManifestPath = join(root, 'manifest.json');
  writeFileSync(stageManifestPath, `${JSON.stringify(packages, null, 2)}\n`, { flag: 'wx' });
  const manifestPath = join(root, 'marketplace-release-manifest.json');
  createMarketplaceReleaseManifest({ artifactsDir: root, config, candidate, outputPath: manifestPath });
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  return { packages, stageManifestPath, manifestPath, manifest };
}

export function rewriteMarketplaceCandidateManifest(stageDir, config, candidate) {
  const root = resolve(stageDir);
  const manifestPath = join(root, 'marketplace-release-manifest.json');
  try { rmSync(manifestPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  createMarketplaceReleaseManifest({ artifactsDir: root, config, candidate, outputPath: manifestPath });
  return manifestPath;
}

export function clearJourneyMarketplaceStages(directory) {
  const root = resolve(directory);
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && (entry.name === 'marketplace-artifacts' || entry.name.startsWith('marketplace-artifacts-'))) {
      rmSync(join(root, entry.name), { recursive: true, force: true });
    }
  }
}

/**
 * Creates a Journey-only Marketplace package set compatible with a versioned
 * platform update. Shared packages reuse the exact platform candidate tarball;
 * Marketplace-only roots and dependencies are repacked with candidate versions
 * and exact internal dependency ranges. These artifacts are published only to
 * the isolated Journey registry.
 */
export function prepareJourneyMarketplaceReleaseStage({
  marketplaceArtifactsDir,
  platformArtifactsDir,
  config,
  candidate,
  updateVersion,
  outputDir,
  publishDir,
}) {
  const sourceRoot = resolve(marketplaceArtifactsDir);
  const platformRoot = resolve(platformArtifactsDir);
  const outputRoot = resolve(outputDir);
  if (outputRoot === sourceRoot || outputRoot === platformRoot) {
    throw new Error('Journey Marketplace candidate output must be separate from its source stages');
  }
  const sourceEntries = readJSON(join(sourceRoot, 'manifest.json'), 'base Marketplace stage manifest');
  if (!Array.isArray(sourceEntries) || new Set(sourceEntries.map(item => item.name)).size !== sourceEntries.length) {
    throw new Error('Journey Marketplace manifest must contain unique package entries');
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(updateVersion)) {
    throw new Error(`Journey Marketplace candidate version is invalid: ${updateVersion}`);
  }
  if (!Array.isArray(config?.marketplacePackages) || !Array.isArray(config?.marketplacePlugins)) {
    throw new Error('Journey Marketplace candidate requires configured adapter and plugin roots');
  }
  const platformManifestDigest = createHash('sha256').update(readFileSync(join(platformRoot, 'manifest.json'))).digest('hex').slice(0, 12);
  const marketplaceUpdateVersion = formatMarketplaceCandidateVersion(updateVersion, platformManifestDigest);
  rmSync(outputRoot, { recursive: true, force: true });
  mkdirSync(outputRoot, { recursive: true });

  const platformByName = readPlatformEntries(platformRoot);
  rejectPlatformOwnedRoots([...config.marketplacePackages, ...config.marketplacePlugins], platformByName);
  const versionByName = new Map(sourceEntries.map(item => [item.name, platformByName.get(item.name)?.version ?? marketplaceUpdateVersion]));
  const packages = [];
  const generatedFiles = [];
  for (const item of sourceEntries) {
    const shared = platformByName.get(item.name);
    if (shared) {
      copyVerifiedArtifact(platformRoot, shared, outputRoot, item.name);
      packages.push({ ...shared });
      continue;
    }
    const sourceTarball = verifiedTarball(sourceRoot, item);
    readMarketplacePackageJSON(sourceTarball, item.name);
    const unpacked = mkdtempSync(join(tmpdir(), 'journey-marketplace-update-'));
    try {
      execFileSync('tar', ['-xzf', sourceTarball, '-C', unpacked]);
      const packageRoot = join(unpacked, 'package');
      const packageJSONPath = join(packageRoot, 'package.json');
      const packageJSON = JSON.parse(readFileSync(packageJSONPath, 'utf8'));
      packageJSON.version = versionByName.get(item.name);
      for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
        for (const dependencyName of Object.keys(packageJSON[section] ?? {})) {
          const targetVersion = versionByName.get(dependencyName);
          if (targetVersion) packageJSON[section][dependencyName] = targetVersion;
        }
      }
      writeFileSync(packageJSONPath, `${JSON.stringify(packageJSON, null, 2)}\n`);
      const filename = marketplaceCandidateFilename(item.name, packageJSON.version);
      const target = join(outputRoot, filename);
      execFileSync('tar', ['-czf', target, '-C', unpacked, 'package']);
      const publishTarget = publishDir ? join(resolve(publishDir), filename) : undefined;
      if (publishTarget && existsSync(publishTarget)) {
        if (!sameTarballContents(target, publishTarget)) {
          throw new Error(`Journey registry already contains different package contents for ${item.name}@${packageJSON.version}`);
        }
        copyFileSync(publishTarget, target);
      }
      const bytes = readFileSync(target);
      const staged = {
        name: item.name,
        version: packageJSON.version,
        tarball: filename,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
      generatedFiles.push(filename);
      packages.push(staged);
    } finally {
      rmSync(unpacked, { recursive: true, force: true });
    }
  }
  const sortedPackages = packages.sort((a, b) => a.name.localeCompare(b.name));
  writeFileSync(join(outputRoot, 'manifest.json'), `${JSON.stringify(sortedPackages, null, 2)}\n`, { flag: 'wx' });
  writeFileSync(join(outputRoot, 'generated-packages.txt'), `${generatedFiles.join('\n')}\n`, { flag: 'wx' });
  const manifestPath = join(outputRoot, 'marketplace-release-manifest.json');
  createMarketplaceReleaseManifest({ artifactsDir: outputRoot, config, candidate, outputPath: manifestPath });

  if (publishDir && resolve(publishDir) !== outputRoot) {
    const packageJSONByName = new Map();
    for (const item of sortedPackages) {
      const archive = verifiedTarball(outputRoot, item);
      const packageJSON = JSON.parse(execFileSync('tar', ['-xOzf', archive, 'package/package.json'], { encoding: 'utf8' }));
      packageJSONByName.set(item.name, packageJSON);
    }
    const installClosure = computeMarketplaceArtifactClosure(config.marketplacePackages, packageJSONByName);
    const publishRoot = resolve(publishDir);
    mkdirSync(publishRoot, { recursive: true });
    for (const item of sortedPackages) {
      if (!installClosure.has(item.name)) continue;
      const source = verifiedTarball(outputRoot, item);
      const target = join(publishRoot, basename(item.tarball));
      if (existsSync(target)) {
        const existingDigest = createHash('sha256').update(readFileSync(target)).digest('hex');
        if (existingDigest !== item.sha256.toLowerCase()) {
          throw new Error(`Journey registry already contains different bytes for ${item.name}@${item.version}`);
        }
      } else {
        copyFileSync(source, target);
      }
    }
  }
  return { packages: sortedPackages, stageManifestPath: join(outputRoot, 'manifest.json'), manifestPath, manifest: JSON.parse(readFileSync(manifestPath, 'utf8')) };
}

export function formatMarketplaceCandidateVersion(platformVersion, digest) {
  if (!/^[0-9a-f]{12}$/.test(digest)) throw new Error(`Marketplace candidate digest is invalid: ${digest}`);
  const suffix = `marketplace.h${digest}`;
  return platformVersion.includes('-') ? `${platformVersion}.${suffix}` : `${platformVersion}-cand.${suffix}`;
}

function sameTarballContents(left, right) {
  const entries = path => execFileSync('tar', ['-tzf', path], { encoding: 'utf8' })
    .split(/\r?\n/).filter(name => name && !name.endsWith('/')).sort();
  const leftEntries = entries(left);
  const rightEntries = entries(right);
  if (leftEntries.length !== rightEntries.length || leftEntries.some((name, index) => name !== rightEntries[index])) return false;
  for (const entry of leftEntries) {
    const leftBytes = execFileSync('tar', ['-xOzf', left, entry]);
    const rightBytes = execFileSync('tar', ['-xOzf', right, entry]);
    if (!leftBytes.equals(rightBytes)) return false;
  }
  return true;
}

function readJSON(path, label) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { throw new Error(`cannot read ${label}: ${error.message}`); }
}

function readPlatformEntries(directory) {
  const entries = readJSON(join(directory, 'manifest.json'), 'platform candidate manifest');
  if (!Array.isArray(entries) || new Set(entries.map(item => item.name)).size !== entries.length) {
    throw new Error('Journey platform manifest must contain unique package entries');
  }
  return new Map(entries.map(item => [item.name, item]));
}

function rejectPlatformOwnedRoots(roots, platformByName) {
  for (const root of roots) {
    if (platformByName.has(root)) throw new Error(`Marketplace root ${root} is also contained in the Journey platform candidate`);
  }
}

function verifiedTarball(directory, item) {
  if (!item || typeof item.name !== 'string' || typeof item.version !== 'string' || typeof item.tarball !== 'string' || !/^[a-f0-9]{64}$/i.test(item.sha256 ?? '')) {
    throw new Error('Journey Marketplace package entry is incomplete');
  }
  const filename = basename(item.tarball);
  if (filename !== item.tarball || filename.includes('\\') || !filename.endsWith('.tgz')) throw new Error(`Journey Marketplace tarball path is invalid for ${item.name}`);
  const path = join(directory, filename);
  const bytes = readFileSync(path);
  if (createHash('sha256').update(bytes).digest('hex') !== item.sha256.toLowerCase()) throw new Error(`Journey Marketplace tarball digest differs for ${item.name}`);
  return path;
}

function copyVerifiedArtifact(sourceRoot, item, outputRoot, packageName) {
  const source = verifiedTarball(sourceRoot, item);
  const target = join(outputRoot, basename(item.tarball));
  copyFileSync(source, target);
  const bytes = readFileSync(target);
  if (createHash('sha256').update(bytes).digest('hex') !== item.sha256.toLowerCase()) throw new Error(`Journey shared platform artifact changed for ${packageName}`);
}

function marketplaceCandidateFilename(packageName, version) {
  return `${packageName.replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`;
}
