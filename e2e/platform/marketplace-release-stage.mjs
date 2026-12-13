import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  computeMarketplaceArtifactClosure,
  createMarketplaceReleaseManifest,
} from './marketplace-release-artifact.mjs';

export function prepareMarketplaceReleaseStage({ artifacts, config, candidate, outputDir }) {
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
  const root = resolve(outputDir);
  mkdirSync(root, { recursive: true });
  if (readdirSync(root).length > 0) throw new Error(`Journey Marketplace stage directory is not empty: ${root}`);

  const packages = [];
  for (const packageName of [...closure].sort()) {
    const artifact = sourceByName.get(packageName);
    if (!artifact) throw new Error(`Journey Marketplace stage is missing internal runtime dependency ${packageName}`);
    const filename = basename(artifact.filename);
    if (filename !== artifact.filename || !filename.endsWith('.tgz')) {
      throw new Error(`Journey Marketplace artifact has an invalid tarball filename for ${packageName}`);
    }
    const target = join(root, filename);
    copyFileSync(artifact.artifactPath, target, 0);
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
