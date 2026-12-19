#!/usr/bin/env node
// Prints the exact workspace runtime package closure a release flow ships as
// one comma-separated line. The same canonical list scopes build and package
// discovery; DevKit may expand it again but cannot add unrelated packages.
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readPlatformReleaseConfig, readWorkspaceAdapterPackages, releaseFlowRootPackages, shippedPlatformPackageSet } from './platform-release-config.mjs';
import { computeMarketplaceArtifactClosure } from './marketplace-release-artifact.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const DEFAULT_CONFIG = `${repoRoot}tools/kb-create/config/platform-release.jsonc`;

export function releaseFlowRoots({ configPath = DEFAULT_CONFIG, flow, workspacePackages }) {
  if (flow === 'workspace-adapters') {
    const workspaceConfigPath = `${repoRootFor(configPath)}.kb/kb.config.jsonc`;
    const releaseAdapters = readPlatformReleaseConfig(configPath).marketplacePackages;
    return [...new Set([
      ...readWorkspaceAdapterPackages(workspaceConfigPath),
      ...releaseAdapters,
    ])].sort();
  }
  const config = readPlatformReleaseConfig(configPath);
  const packageManifests = workspacePackages ?? discoverWorkspacePackages(repoRootFor(configPath));
  if (flow === 'platform') return [...shippedPlatformPackageSet(releaseFlowRootPackages(config), packageManifests)].sort();
  if (flow === 'marketplace') return [...computeMarketplaceArtifactClosure(new Set([
    ...config.marketplacePackages,
    ...config.marketplacePlugins,
  ]), packageManifests)].sort();
  throw new Error(`release flow "${flow}" is not declared; declared flows: marketplace, platform, workspace-adapters`);
}

function repoRootFor(configPath) {
  return configPath === DEFAULT_CONFIG
    ? fileURLToPath(new URL('../../../', import.meta.url))
    : fileURLToPath(new URL('../../../', new URL(configPath, `file://${process.cwd()}/`)));
}

function discoverWorkspacePackages(repoRoot) {
  let packages;
  try {
    packages = JSON.parse(execFileSync('pnpm', ['-r', 'list', '--depth', '-1', '--json'], { cwd: repoRoot, encoding: 'utf8' }));
  } catch (error) {
    throw new Error(`cannot discover release workspace packages: ${error.message}`);
  }
  return new Map(packages.map(item => {
    const manifest = JSON.parse(readFileSync(`${item.path}/package.json`, 'utf8'));
    if (!manifest.name) throw new Error(`workspace package has no name: ${item.path}`);
    return [manifest.name, manifest];
  }));
}

function main(argv) {
  const [flow, ...extra] = argv;
  if (!flow || extra.length > 0) {
    process.stderr.write('usage: release-flow-roots.mjs <platform|marketplace|workspace-adapters>\n');
    return 2;
  }
  try {
    process.stdout.write(`${releaseFlowRoots({ flow }).join(',')}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
