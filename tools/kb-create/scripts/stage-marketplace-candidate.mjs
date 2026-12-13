import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readPlatformReleaseConfig } from './platform-release-config.mjs';
import { createMarketplaceReleaseManifest, computeMarketplaceArtifactClosure, readMarketplacePackageJSON } from './marketplace-release-artifact.mjs';

export function createMarketplaceCandidateStage({ repoRoot, artifactsDir, config, packPackage = packWorkspacePackage }) {
  const root = resolve(repoRoot);
  const output = resolve(artifactsDir);
  if (!Array.isArray(config?.marketplacePackages) || config.marketplacePackages.length === 0) {
    throw new Error('release config must declare Marketplace adapter package roots');
  }
  if (config.marketplacePlugins !== undefined && (!Array.isArray(config.marketplacePlugins) ||
      config.marketplacePlugins.some(name => typeof name !== 'string' || name.length === 0) ||
      new Set(config.marketplacePlugins).size !== config.marketplacePlugins.length ||
      config.marketplacePlugins.some(name => config.marketplacePackages.includes(name)))) {
    throw new Error('release config must declare unique Marketplace plugin roots distinct from adapters');
  }
  mkdirSync(output, { recursive: true });
  const existing = new Set(readdirSync(output, { withFileTypes: true }).map(entry => entry.name));
  if (existing.size > 0) throw new Error(`Marketplace candidate stage directory is not empty: ${output}`);

  const workspacePackages = discoverWorkspacePackages(root);
  const roots = new Set([...config.marketplacePackages, ...(config.marketplacePlugins ?? [])]);
  const packageJSONByName = new Map([...workspacePackages].map(([name, item]) => [name, item.manifest]));
  const closure = computeMarketplaceArtifactClosure(roots, packageJSONByName);
  const entries = [];
  for (const packageName of [...closure].sort()) {
    const workspace = workspacePackages.get(packageName);
    const tarballName = packPackage(workspace.path, output);
    if (typeof tarballName !== 'string' || basename(tarballName) !== tarballName || !tarballName.endsWith('.tgz')) {
      throw new Error(`Marketplace candidate pack produced an invalid tarball path for ${packageName}`);
    }
    const tarballPath = join(output, tarballName);
    if (!existsSync(tarballPath)) throw new Error(`Marketplace candidate pack did not produce ${packageName} tarball ${tarballName}`);
    const actual = readMarketplacePackageJSON(tarballPath, packageName);
    if (actual.name !== packageName || actual.version !== workspace.manifest.version) {
      throw new Error(`Marketplace candidate package ${packageName} tarball identity/version differs from workspace`);
    }
    entries.push({
      name: packageName,
      version: actual.version,
      tarball: tarballName,
      sha256: createHash('sha256').update(readFileSync(tarballPath)).digest('hex'),
    });
  }
  writeFileSync(join(output, 'manifest.json'), `${JSON.stringify(entries, null, 2)}\n`, { flag: 'wx' });
  return entries;
}

export function createMarketplaceCandidateArtifact({ repoRoot, artifactsDir, config, candidate, outputPath }) {
  const entries = createMarketplaceCandidateStage({ repoRoot, artifactsDir, config });
  const manifestPath = outputPath ?? join(artifactsDir, 'marketplace-release-manifest.json');
  createMarketplaceReleaseManifest({ artifactsDir, config, candidate, outputPath: manifestPath });
  return { entries, manifestPath };
}

function discoverWorkspacePackages(repoRoot) {
  const packages = new Map();
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === 'build' || entry.name.startsWith('.')) continue;
      const target = join(directory, entry.name);
      if (!entry.isDirectory()) continue;
      const packageJSONPath = join(target, 'package.json');
      if (existsSync(packageJSONPath)) {
        const manifest = JSON.parse(readFileSync(packageJSONPath, 'utf8'));
        if (typeof manifest.name === 'string' && !manifest.private) {
          if (packages.has(manifest.name)) throw new Error(`workspace package name is duplicated: ${manifest.name}`);
          packages.set(manifest.name, { path: target, manifest });
        }
      }
      visit(target);
    }
  };
  visit(repoRoot);
  return packages;
}

function packWorkspacePackage(packagePath, outputDirectory) {
  const result = spawnSync('pnpm', ['pack', '--pack-destination', outputDirectory], { cwd: packagePath, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`pnpm pack failed for ${packagePath}: ${result.stderr || result.stdout}`);
  const lines = result.stdout.trim().split('\n').filter(Boolean);
  const last = lines.at(-1)?.trim();
  const filename = last ? basename(last) : '';
  if (!filename.endsWith('.tgz')) throw new Error(`pnpm pack did not report a tarball for ${packagePath}`);
  return filename;
}

function argument(args, name) {
  const position = args.indexOf(name);
  return position < 0 ? undefined : args[position + 1];
}

function main(argv) {
  try {
    const repoRoot = resolve(argument(argv, '--repo-root') ?? process.cwd());
    const artifactsDir = resolve(argument(argv, '--artifacts-dir') ?? '');
    const configPath = resolve(argument(argv, '--release-config') ?? join(repoRoot, 'tools/kb-create/config/platform-release.jsonc'));
    const candidate = {
      id: argument(argv, '--candidate-id'),
      commitSha: argument(argv, '--commit-sha'),
      runId: argument(argv, '--run-id'),
      platformVersion: argument(argv, '--platform-version'),
    };
    if (!argument(argv, '--artifacts-dir')) throw new Error('--artifacts-dir is required');
    const config = readPlatformReleaseConfig(configPath);
    const result = createMarketplaceCandidateArtifact({ repoRoot, artifactsDir, config, candidate });
    process.stdout.write(`${JSON.stringify({ packages: result.entries.length, manifest: relative(repoRoot, result.manifestPath) })}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
