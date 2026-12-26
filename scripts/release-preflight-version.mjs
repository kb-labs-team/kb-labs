import fs from 'node:fs';
import path from 'node:path';
import { readPlatformReleaseConfig } from '../tools/kb-create/scripts/platform-release-config.mjs';
import { computeMarketplaceArtifactClosure } from '../tools/kb-create/scripts/marketplace-release-artifact.mjs';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.kb', 'reports']);

export function canaryPrereleaseSuffix(commitSha, mode) {
  const short = commitSha.slice(0, 9);
  // SHA prefixes are hexadecimal; an all-numeric prefix with a leading
  // zero is not a valid numeric SemVer pre-release identifier.
  const canaryIdentifier = /^0\d+$/.test(short) ? `sha${short}` : short;
  return mode === 'preflight' ? `-preflight.sha${short}` : `-canary.${canaryIdentifier}`;
}

export function rewriteCanaryPlanVersions(plan, commitSha, mode) {
  const suffix = canaryPrereleaseSuffix(commitSha, mode);
  for (const item of plan.packages) {
    if (item.nextVersion.includes('-canary.')) {
      item.nextVersion = item.nextVersion.replace(/-canary\.[^.]+$/, suffix);
    }
  }
  return plan;
}

export function canaryMarketplaceVersion(currentVersion, commitSha, mode) {
  if (typeof currentVersion !== 'string') {
    throw new Error(`Invalid Marketplace package version: ${String(currentVersion)}`);
  }
  const core = currentVersion.trim().replace(/-.+$/, '').replace(/\+.+$/, '');
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(core);
  if (!match) {
    throw new Error(`Invalid SemVer Marketplace package version: ${currentVersion}`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  // Bump patch + 1 so the prerelease satisfies ^major.minor.patch (with
  // includePrerelease), sorts strictly above major.minor.patch, stays below
  // major.minor.(patch+1), and never collides with stable published tarballs.
  return `${major}.${minor}.${patch + 1}${canaryPrereleaseSuffix(commitSha, mode)}`;
}

function discoverWorkspacePackageManifests(repoRoot) {
  const packages = new Map();
  const walk = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(target);
      } else if (entry.name === 'package.json') {
        const manifest = JSON.parse(fs.readFileSync(target, 'utf8'));
        if (manifest?.name) {
          packages.set(manifest.name, { path: target, manifest });
        }
      }
    }
  };
  walk(repoRoot);
  return packages;
}

export function stampCanaryMarketplacePackageVersions({
  repoRoot,
  commitSha,
  mode,
  platformPackages = new Set(),
  configPath,
}) {
  const root = path.resolve(repoRoot);
  const resolvedConfigPath = configPath ?? path.join(root, 'tools/kb-create/config/platform-release.jsonc');
  const config = readPlatformReleaseConfig(resolvedConfigPath);
  const discovered = discoverWorkspacePackageManifests(root);
  const packageJSONByName = new Map([...discovered].map(([name, item]) => [name, item.manifest]));
  const roots = new Set([
    ...(config.marketplacePackages ?? []),
    ...(config.marketplacePlugins ?? []),
  ]);
  const closure = computeMarketplaceArtifactClosure(roots, packageJSONByName);
  const platformSet = platformPackages instanceof Set ? platformPackages : new Set(platformPackages);
  const stamped = [];

  for (const packageName of [...closure].sort()) {
    if (platformSet.has(packageName)) continue;
    const entry = discovered.get(packageName);
    if (!entry) {
      throw new Error(`Marketplace package ${packageName} is absent from workspace`);
    }
    const previousVersion = entry.manifest.version;
    const nextVersion = canaryMarketplaceVersion(previousVersion, commitSha, mode);
    const updated = { ...entry.manifest, version: nextVersion };
    fs.writeFileSync(entry.path, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    stamped.push({ name: packageName, previousVersion, nextVersion, path: entry.path });
  }
  return stamped;
}
