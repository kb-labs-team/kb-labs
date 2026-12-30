#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readMarketplacePackageJSON, computeMarketplaceArtifactClosure } from '../../tools/kb-create/scripts/marketplace-release-artifact.mjs';
import { configuredMarketplaceSources, readPlatformReleaseConfig, releaseFlowRootPackages, shippedPlatformPackageSet } from '../../tools/kb-create/scripts/platform-release-config.mjs';
import { platformFlowPolicies } from '../../plugins/release/src/core/platform-flow-policy.mjs';

const EXPECTED_PLUGINS = [
  '@kb-labs/mind', '@kb-labs/agents', '@kb-labs/commit',
  '@kb-labs/release', '@kb-labs/ops', '@kb-labs/analytics', '@kb-labs/workflow-studio',
  '@kb-labs/quality',
];
const EXPECTED_NPM_REGISTRY = 'https://registry.npmjs.org';

const PRERELEASE_ID = '(?:0|[1-9]\\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)';
const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RC_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-rc\.[1-9]\d*$/;
const CANARY_VERSION = new RegExp(`^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)-canary\\.${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*$`);

export function resolveCandidateChannel({ channel, provenanceChannel, version }) {
  if (typeof version !== 'string' || version.length === 0) {
    throw new Error(`unsupported candidate version: ${String(version)}`);
  }
  let versionChannel;
  if (CANARY_VERSION.test(version)) {
    versionChannel = 'canary';
  } else if (STABLE_VERSION.test(version) || RC_VERSION.test(version)) {
    versionChannel = 'stable';
  } else {
    throw new Error(`unsupported candidate version: ${version}`);
  }
  if (channel !== undefined) {
    if (channel !== 'canary' && channel !== 'stable') {
      throw new Error(`unsupported candidate channel: ${String(channel)}`);
    }
    if (channel !== versionChannel) {
      throw new Error(`candidate channel ${channel} does not match version ${version} (${versionChannel})`);
    }
  }
  if (provenanceChannel !== undefined) {
    if (provenanceChannel !== 'canary' && provenanceChannel !== 'stable') {
      throw new Error(`unsupported provenance channel: ${String(provenanceChannel)}`);
    }
    if (provenanceChannel !== versionChannel) {
      throw new Error(`bundle provenance channel ${provenanceChannel} does not match version ${version} (${versionChannel})`);
    }
  }
  return versionChannel;
}

export function resolveCandidateRegistryContext(config, channel, marketplaceSourceMode) {
  if (channel === 'canary') {
    const rawRegistry = platformFlowPolicies.platform.deliveryTargets.canary.registry;
    if (typeof rawRegistry !== 'string' || rawRegistry.trim().length === 0) {
      throw new Error('canary delivery target registry is not declared in platformFlowPolicies');
    }
    const effectiveMode = marketplaceSourceMode ?? 'override-npm';
    const marketplaceSources = configuredMarketplaceSources(config.marketplaceSources, rawRegistry.trim(), effectiveMode);
    const npmSource = marketplaceSources.find(source => source?.kind === 'npm');
    if (!npmSource) {
      throw new Error(`canary marketplace source mode "${effectiveMode}" did not produce an npm source`);
    }
    return {
      expectedNpmRegistry: npmSource.url,
      marketplaceSources,
    };
  }
  if (channel === 'stable') {
    const effectiveMode = marketplaceSourceMode ?? 'preserve';
    const marketplaceSources = configuredMarketplaceSources(config.marketplaceSources, undefined, effectiveMode);
    return {
      expectedNpmRegistry: EXPECTED_NPM_REGISTRY,
      marketplaceSources,
    };
  }
  throw new Error(`unsupported candidate channel: ${String(channel)}`);
}

function requireValue(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} is required`);
  return value;
}

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i]?.startsWith('--') || typeof argv[i + 1] !== 'string') {
      throw new Error('expected paired --option value arguments');
    }
    result[argv[i].slice(2)] = argv[i + 1];
  }
  return result;
}

function normalizeSha256Digest(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (/^sha256:[a-f0-9]{64}$/.test(trimmed)) return trimmed;
  if (/^[a-f0-9]{64}$/.test(trimmed)) return `sha256:${trimmed}`;
  return null;
}

export function verifyArtifactAPIRecords({ records, candidateId, runId,
                                           platformArtifactId, marketplaceArtifactId,
                                           platformDigest, marketplaceDigest }) {
  const expected = [
    { name: `release-candidate-${candidateId}`, id: String(platformArtifactId), digest: normalizeSha256Digest(platformDigest) },
    { name: `marketplace-candidate-${candidateId}`, id: String(marketplaceArtifactId), digest: normalizeSha256Digest(marketplaceDigest) },
  ];
  const verified = {};
  for (const item of expected) {
    if (!item.id || item.id === 'undefined' || !item.digest) {
      throw new Error(`upload metadata is incomplete for ${item.name}`);
    }
    const matches = records.filter(record => record?.name === item.name);
    if (matches.length !== 1) throw new Error(`artifact API must return exactly one ${item.name}`);
    const [record] = matches;
    if (String(record.id) !== item.id || record.expired !== false
        || String(record.workflow_run?.id ?? '') !== String(runId)
        || String(record.digest ?? '').toLowerCase() !== item.digest) {
      throw new Error(`artifact API identity or digest differs from this run's upload for ${item.name}`);
    }
    verified[item.name] = {
      id: String(record.id),
      workflowRunId: String(record.workflow_run.id),
      digest: String(record.digest).toLowerCase(),
    };
  }
  return verified;
}

export function verifyCandidateRunIdentity({ platformProvenance, marketplaceCandidate,
                                             candidateId, commitSha, runId, version }) {
  if (platformProvenance?.candidateId !== candidateId
      || platformProvenance?.commit !== commitSha
      || platformProvenance?.flow !== 'platform'
      || platformProvenance?.version !== version
      || String(platformProvenance?.workflowRunId ?? '') !== String(runId)) {
    throw new Error('downloaded platform bundle provenance does not match the candidate workflow run');
  }
  if (marketplaceCandidate?.id !== candidateId
      || marketplaceCandidate?.commitSha !== commitSha
      || String(marketplaceCandidate?.runId ?? '') !== String(runId)
      || marketplaceCandidate?.platformVersion !== version) {
    throw new Error('downloaded Marketplace manifest does not match the candidate workflow run');
  }
}

export function verifyPlanPackageSet(plan, manifestRows) {
  if (plan?.flow !== 'platform' || !Array.isArray(plan.packages) || !Array.isArray(manifestRows)) {
    throw new Error('release plan or platform artifact manifest has an unsupported shape');
  }
  const planPackages = plan.packages.map(row => row?.name);
  const artifactPackages = manifestRows.map(row => row?.name);
  if (planPackages.some(name => typeof name !== 'string')
      || artifactPackages.some(name => typeof name !== 'string')
      || new Set(planPackages).size !== planPackages.length
      || new Set(artifactPackages).size !== artifactPackages.length
      || [...planPackages].sort().join('\0') !== [...artifactPackages].sort().join('\0')) {
    throw new Error('platform candidate npm package manifest differs from the same-run platform release plan');
  }
  return new Set(artifactPackages);
}

export function buildS3531Evidence({ candidate, artifactRecords, platformDigest, marketplaceDigest,
                                    platformData, marketplaceData, marketplaceSourceUrl }) {
  return {
    schema: 'kb.journey.release-candidate-artifact-evidence/v1',
    status: 'PASS',
    ...candidate,
    artifacts: Object.fromEntries(Object.entries(artifactRecords).map(([name, record]) => [name, {
      ...record, uploadedDigest: name.startsWith('release-candidate-') ? platformDigest : marketplaceDigest,
    }])),
    checks: [
      'same-run artifact API identities and upload digests',
      'candidate, commit, run, and platform version provenance',
      'release plan and platform package manifest membership',
      'sealed platform runtime inventory package versions and tarball digests',
      'Marketplace package closure, configured adapter roots, and eight product plugins',
      'Marketplace default membership and platform-owned dependency identities',
      'downloaded sealed index accepted by the installer planner',
    ],
    platformPackages: [...platformData.platformNames].sort().map(name => {
      const row = platformData.manifestRows.find(item => item.name === name);
      const artifact = platformData.runtimeArtifacts.get(name);
      return { name, version: row.version, sha256: row.sha256, integrity: artifact.integrity,
        tarballUrl: artifact.tarball };
    }),
    marketplaceAdapters: marketplaceData.adapters.map(({ id, package: packageName, version: packageVersion, sha256 }) =>
      ({ id, package: packageName, version: packageVersion, sha256 })),
    marketplacePlugins: marketplaceData.plugins.map(({ id, package: packageName, version: packageVersion, sha256 }) =>
      ({ id, package: packageName, version: packageVersion, sha256 })),
    marketplacePackages: marketplaceData.packages.map(({ name, version: packageVersion, sha256 }) =>
      ({ name, version: packageVersion, sha256 })),
    marketplaceSourceUrl: marketplaceSourceUrl ?? null,
    releaseIndexDigest: platformData.index.digest,
  };
}

async function listRunArtifacts({ apiUrl, repository, runId, token }) {
  const artifacts = [];
  for (let page = 1; ; page += 1) {
    const url = `${apiUrl.replace(/\/$/, '')}/repos/${repository}/actions/runs/${runId}/artifacts?per_page=100&page=${page}`;
    const response = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!response.ok) throw new Error(`artifact API read failed with HTTP ${response.status}`);
    const payload = await response.json();
    if (!Array.isArray(payload.artifacts)) throw new Error('artifact API response omitted its artifacts array');
    artifacts.push(...payload.artifacts);
    if (artifacts.length >= payload.total_count || payload.artifacts.length < 100) break;
  }
  return artifacts;
}

function fileDigest(path, algorithm) {
  const data = readFileSync(path);
  const hash = createHash(algorithm).update(data);
  return algorithm === 'sha512'
    ? `sha512-${hash.digest('base64')}`
    : hash.digest('hex');
}

async function loadVerifyCandidateBundle() {
  const { verifyCandidateBundle } = await import('../../plugins/release/dist/shared/candidate-bundle.js');
  return verifyCandidateBundle;
}

export function verifyConfigParity(config) {
  const plugins = config?.marketplacePlugins;
  if (!Array.isArray(plugins)
      || plugins.length !== EXPECTED_PLUGINS.length
      || [...plugins].sort().join('\0') !== [...EXPECTED_PLUGINS].sort().join('\0')) {
    const missing = EXPECTED_PLUGINS.filter(name => !Array.isArray(plugins) || !plugins.includes(name));
    const extra = Array.isArray(plugins) ? plugins.filter(name => !EXPECTED_PLUGINS.includes(name)) : [];
    const details = [
      missing.length > 0 ? `missing=[${missing.join(', ')}]` : '',
      extra.length > 0 ? `extra=[${extra.join(', ')}]` : '',
    ].filter(Boolean).join(' ');
    throw new Error(`platform release config no longer contains exactly the eight product plugin roots${details ? ` (${details})` : ''}`);
  }
  const marketplacePackages = config?.marketplacePackages;
  if (!Array.isArray(marketplacePackages) || marketplacePackages.length === 0
      || marketplacePackages.some(name => typeof name !== 'string' || name.length === 0)
      || new Set(marketplacePackages).size !== marketplacePackages.length) {
    throw new Error('platform release config must declare unique non-empty marketplacePackages');
  }
  const pluginSet = new Set(plugins);
  const overlap = marketplacePackages.filter(name => pluginSet.has(name));
  if (overlap.length > 0) {
    throw new Error(`platform release config has overlapping marketplacePackages and marketplacePlugins: ${overlap.join(', ')}`);
  }
  const packageSet = new Set(marketplacePackages);
  const configuredAdapters = [...new Set(
    Object.values(config?.adapters ?? {})
      .filter(value => typeof value === 'string' && value.length > 0)
      .map(value => value.split('/').slice(0, value.startsWith('@') ? 2 : 1).join('/')),
  )].sort();
  const missingAdapters = configuredAdapters.filter(name => !packageSet.has(name));
  if (missingAdapters.length > 0) {
    throw new Error(`configured platform adapter root(s) missing from marketplace.packages: ${missingAdapters.join(', ')}`);
  }
  return {
    schema: 'kb.journey.release-config-parity/v1',
    status: 'PASS',
    mode: 'config-parity',
    plugins: [...plugins].sort(),
    adapters: configuredAdapters,
    marketplacePackages: [...marketplacePackages].sort(),
  };
}

export function validatePlatformBundle(bundleDir, planPath, candidate, config, options = {}) {
  const verifyCandidateBundle = options.verifyCandidateBundle;
  if (typeof verifyCandidateBundle !== 'function') {
    throw new Error('verifyCandidateBundle function is required for validatePlatformBundle');
  }
  const provenancePath = join(bundleDir, 'provenance.json');
  const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'));
  verifyCandidateRunIdentity({ platformProvenance: provenance,
    marketplaceCandidate: { id: candidate.candidateId, commitSha: candidate.commitSha,
      runId: candidate.runId, platformVersion: candidate.version }, ...candidate });
  const channel = resolveCandidateChannel({
    channel: candidate.channel,
    provenanceChannel: provenance.channel,
    version: candidate.version,
  });
  const { expectedNpmRegistry } = resolveCandidateRegistryContext(config, channel, candidate.marketplaceSourceMode);
  verifyCandidateBundle(bundleDir, {
    expectedDigest: provenance.bundleDigest,
    candidateId: candidate.candidateId,
    commit: candidate.commitSha,
    flow: 'platform',
    version: candidate.version,
  }, { targetKind: 'test' });

  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  const npmDir = join(bundleDir, 'npm');
  const manifestRows = JSON.parse(readFileSync(join(npmDir, 'manifest.json'), 'utf8'));
  const platformNames = verifyPlanPackageSet(plan, manifestRows);
  const marketplaceRoots = new Set([...config.marketplacePackages, ...config.marketplacePlugins]);
  for (const name of marketplaceRoots) {
    if (platformNames.has(name)) throw new Error(`Marketplace root ${name} leaked into the platform candidate`);
  }

  const index = JSON.parse(readFileSync(join(bundleDir, 'release-index.json'), 'utf8'));
  const platform = index.platforms?.find(item => item.id === 'platform');
  if (platform?.version !== candidate.version) throw new Error('sealed release index platform version differs from candidate provenance');
  const runtimeArtifacts = new Map((platform.runtimeArtifacts ?? []).map(item => [item.package, item]));
  if (runtimeArtifacts.size !== manifestRows.length
      || [...platformNames].some(name => !runtimeArtifacts.has(name))) {
    throw new Error('sealed platform runtime inventory differs from the candidate npm artifact set');
  }
  const rows = new Map(manifestRows.map(row => [row.name, row]));
  const platformPackageJSON = new Map(manifestRows.map(row => {
    const tarballName = basename(row.tarball ?? '');
    if (!tarballName || tarballName !== row.tarball) throw new Error(`platform artifact tarball path is invalid for ${row.name}`);
    return [row.name, readMarketplacePackageJSON(join(npmDir, tarballName), row.name)];
  }));
  const computedPlatformClosure = shippedPlatformPackageSet(releaseFlowRootPackages(config), platformPackageJSON);
  if (computedPlatformClosure.size !== platformNames.size
      || [...computedPlatformClosure].some(name => !platformNames.has(name))) {
    throw new Error('platform candidate artifact set differs from the sealed platform dependency closure');
  }
  for (const [name, artifact] of runtimeArtifacts) {
    const row = rows.get(name);
    if (row.version !== artifact.version || row.sha256.toLowerCase() !== artifact.sha256.toLowerCase()) {
      throw new Error(`sealed platform runtime artifact identity differs from npm candidate bytes for ${name}`);
    }
    const packageBase = name.split('/').pop();
    const expectedTarball = `${expectedNpmRegistry}/${name}/-/${packageBase}-${artifact.version}.tgz`;
    if (artifact.tarball !== expectedTarball) {
      throw new Error(`sealed platform runtime artifact tarball URL differs from the configured release registry for ${name}`);
    }
    const tarballName = basename(row.tarball ?? '');
    if (!tarballName || tarballName !== row.tarball) throw new Error(`platform artifact tarball path is invalid for ${name}`);
    const tarballPath = join(npmDir, tarballName);
    if (fileDigest(tarballPath, 'sha256') !== row.sha256.toLowerCase()
        || fileDigest(tarballPath, 'sha512') !== artifact.integrity) {
      throw new Error(`platform artifact tarball digest or integrity differs from sealed inventory for ${name}`);
    }
  }
  const adapterRefs = new Map((platform.adapterRefs ?? []).map(row => [row.package, row]));
  const defaults = index.marketplaceDefaults ?? [];
  for (const pin of defaults.filter(row => row.platformVersion === candidate.version)) {
    const member = adapterRefs.get(pin.package);
    if (!member || member.id !== pin.id || member.version !== pin.version || member.sha256 !== pin.sha256) {
      throw new Error(`Marketplace default ${pin.package} does not match the exact selected platform adapter membership`);
    }
  }
  return { provenance, channel, platformNames, index, runtimeArtifacts, manifestRows };
}

async function loadFullModeDeps() {
  const [bundleMod, deliverMod, manifestMod] = await Promise.all([
    import('../../plugins/release/dist/shared/candidate-bundle.js'),
    import('../../tools/kb-create/scripts/deliver-marketplace-candidate.mjs'),
    import('../../tools/kb-create/scripts/marketplace-release-manifest.mjs'),
  ]);
  return {
    verifyCandidateBundle: bundleMod.verifyCandidateBundle,
    verifyMarketplaceBundleBinding: deliverMod.verifyMarketplaceBundleBinding,
    readMarketplaceReleaseManifest: manifestMod.readMarketplaceReleaseManifest,
  };
}

export function validateMarketplaceArtifact(marketplaceDir, bundleDir, candidate, config, platformNames,
                                     platformProvenance, { readMarketplaceReleaseManifest } = {}) {
  if (typeof readMarketplaceReleaseManifest !== 'function') {
    throw new Error('validateMarketplaceArtifact requires readMarketplaceReleaseManifest');
  }
  const releasePath = join(marketplaceDir, 'marketplace-release-manifest.json');
  const release = JSON.parse(readFileSync(releasePath, 'utf8'));
  verifyCandidateRunIdentity({ platformProvenance, marketplaceCandidate: release.candidate, ...candidate });
  const channel = resolveCandidateChannel({
    channel: candidate.channel,
    provenanceChannel: platformProvenance?.channel,
    version: candidate.version,
  });
  const { marketplaceSources } = resolveCandidateRegistryContext(config, channel, candidate.marketplaceSourceMode);
  if (config.marketplacePlugins.length !== EXPECTED_PLUGINS.length
      || [...config.marketplacePlugins].sort().join('\0') !== [...EXPECTED_PLUGINS].sort().join('\0')) {
    throw new Error('platform release config no longer contains exactly the eight product plugin roots');
  }
  const verified = readMarketplaceReleaseManifest({
    path: releasePath,
    artifactsDir: marketplaceDir,
    platformArtifactsDir: join(bundleDir, 'npm'),
    expectedCandidate: { id: candidate.candidateId, commitSha: candidate.commitSha,
      runId: candidate.runId, platformVersion: candidate.version },
    configuredAdapters: Object.values(config.adapters).map(value => value.split('/').slice(0, value.startsWith('@') ? 2 : 1).join('/')),
    expectedMarketplacePackages: config.marketplacePackages,
    expectedMarketplacePlugins: config.marketplacePlugins,
    marketplaceSources,
  });
  const stageRows = JSON.parse(readFileSync(join(marketplaceDir, 'manifest.json'), 'utf8'));
  const marketplacePackageJSON = new Map(stageRows.map(row => {
    const tarballName = basename(row.tarball ?? '');
    if (!tarballName || tarballName !== row.tarball) throw new Error(`Marketplace artifact tarball path is invalid for ${row.name}`);
    return [row.name, readMarketplacePackageJSON(join(marketplaceDir, tarballName), row.name)];
  }));
  const marketplaceRoots = [...config.marketplacePackages, ...config.marketplacePlugins];
  const marketplaceClosure = computeMarketplaceArtifactClosure(marketplaceRoots, marketplacePackageJSON);
  if (marketplaceClosure.size !== stageRows.length
      || [...marketplaceClosure].some(name => !marketplacePackageJSON.has(name))) {
    throw new Error('Marketplace artifact package set differs from its verified runtime dependency closure');
  }
  if ([...marketplaceRoots].some(name => platformNames.has(name))) {
    throw new Error('Marketplace adapter/plugin roots leaked into platform candidate');
  }
  const index = JSON.parse(readFileSync(join(bundleDir, 'release-index.json'), 'utf8'));
  const platform = index.platforms.find(item => item.id === 'platform');
  const adapterRefs = new Map((platform.adapterRefs ?? []).map(row => [row.package, row]));
  for (const adapter of verified.adapters) {
    const ref = adapterRefs.get(adapter.package);
    if (!ref || ref.id !== adapter.id || ref.version !== adapter.version || ref.sha256 !== adapter.sha256) {
      throw new Error(`Marketplace adapter ${adapter.package} differs from the platform sealed adapter membership`);
    }
  }
  for (const extension of [...verified.adapters, ...verified.plugins]) {
    for (const dependency of extension.runtimeDependencies ?? []) {
      if (dependency.owner === 'platform') {
        const row = JSON.parse(readFileSync(join(bundleDir, 'npm/manifest.json'), 'utf8'))
          .find(item => item.name === dependency.package);
        if (!row || row.version !== dependency.version || row.sha256 !== dependency.sha256) {
          throw new Error(`shared runtime dependency ${dependency.package} is absent or mismatched in platform candidate`);
        }
      } else if (platformNames.has(dependency.package)) {
        throw new Error(`Marketplace-only runtime dependency ${dependency.package} leaked into platform candidate`);
      }
    }
  }
  return { ...verified, packages: stageRows.map(({ name, version, sha256 }) => ({ name, version, sha256 })) };
}

export const PLAN_CHECK_MAX_BUFFER = 64 * 1024 * 1024;

function extractJsonError(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed?.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    if (parsed?.error && typeof parsed.error === 'object') return JSON.stringify(parsed.error);
  } catch {
    return null;
  }
  return null;
}

export function formatPlanCheckFailure(command) {
  const details = [];
  if (command?.error) {
    const code = command.error.code;
    const message = command.error.message;
    if (code && message && !message.includes(code)) {
      details.push(`${code}: ${message}`);
    } else if (message || code) {
      details.push(message || code);
    }
  }
  if (command?.status !== undefined) details.push(`status=${command.status}`);
  if (command?.signal) details.push(`signal=${command.signal}`);
  const stderr = typeof command?.stderr === 'string' ? command.stderr.trim() : '';
  const stdout = typeof command?.stdout === 'string' ? command.stdout.trim() : '';
  const jsonError = extractJsonError(stdout) || extractJsonError(stderr);
  if (jsonError) {
    details.push(`error=${jsonError.slice(-1200)}`);
  } else {
    const output = (stderr || stdout).slice(-1200);
    if (output) details.push(output);
  }
  const summary = details.length > 0 ? details.join('; ') : 'unknown command failure';
  return `downloaded release index failed the installed launcher seal check: ${summary}`;
}

export function runPlanSealCheck({
  workspaceRoot,
  indexPath,
  channel,
  platformRoot,
  gatewayUrl,
  xdgDataHome,
  command = 'go',
  args = ['-C', 'tools/kb-create', 'run', '.',
    'plan', '--json', '--index', indexPath,
    '--platform-channel', channel,
    '--platform-root', platformRoot, '--gateway-url', gatewayUrl],
  maxBuffer = PLAN_CHECK_MAX_BUFFER,
  timeout = 180000,
  spawn = spawnSync,
}) {
  const result = spawn(command, args, {
    cwd: workspaceRoot,
    encoding: 'utf8',
    timeout,
    maxBuffer,
    env: { ...process.env, XDG_DATA_HOME: xdgDataHome },
  });
  if (result.error || result.status !== 0) {
    throw new Error(formatPlanCheckFailure(result));
  }
  return result;
}

export async function verifyDownloadedArtifacts(options) {
  const { candidateId, commitSha, runId, version, channel, marketplaceSourceMode, platformBundleDir, marketplaceDir,
    planPath, repository, platformArtifactId, marketplaceArtifactId,
    platformDigest, marketplaceDigest, apiUrl, token } = options;
  const records = await listRunArtifacts({ apiUrl, repository, runId, token });
  const artifactRecords = verifyArtifactAPIRecords({ records, candidateId, runId,
    platformArtifactId, marketplaceArtifactId, platformDigest, marketplaceDigest });
  const workspaceRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const releaseConfigPath = join(workspaceRoot, 'tools/kb-create/config/platform-release.jsonc');
  const config = readPlatformReleaseConfig(releaseConfigPath);
  const candidate = {
    candidateId, commitSha, runId, version,
    ...(channel !== undefined ? { channel } : {}),
    ...(marketplaceSourceMode !== undefined ? { marketplaceSourceMode } : {}),
  };
  const {
    verifyCandidateBundle,
    verifyMarketplaceBundleBinding,
    readMarketplaceReleaseManifest,
  } = await loadFullModeDeps();
  const platformData = validatePlatformBundle(platformBundleDir, planPath, candidate, config, { verifyCandidateBundle });
  verifyMarketplaceBundleBinding(platformBundleDir, marketplaceDir);
  const marketplaceData = validateMarketplaceArtifact(marketplaceDir, platformBundleDir,
    candidate, config, platformData.platformNames, platformData.provenance, { readMarketplaceReleaseManifest });

  const temporary = mkdtempSync(join(tmpdir(), 's375-1-index-plan-'));
  try {
    const server = await import('node:net');
    const probe = server.createServer();
    await new Promise((resolvePromise, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', resolvePromise);
    });
    const port = probe.address().port;
    await new Promise((resolvePromise, reject) => probe.close(error => error ? reject(error) : resolvePromise()));
    runPlanSealCheck({
      workspaceRoot,
      indexPath: join(platformBundleDir, 'release-index.json'),
      channel: platformData.channel,
      platformRoot: join(temporary, 'platform'),
      gatewayUrl: `http://127.0.0.1:${port}`,
      xdgDataHome: temporary,
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  const { marketplaceSources } = resolveCandidateRegistryContext(config, platformData.channel, marketplaceSourceMode);
  const verifiedSourceUrl = marketplaceData.marketplaceDefaults?.[0]?.source?.url
    ?? marketplaceSources?.find(source => source?.kind === 'npm')?.url
    ?? marketplaceSources?.[0]?.url;
  return buildS3531Evidence({ candidate, artifactRecords, platformDigest, marketplaceDigest,
    platformData, marketplaceData, marketplaceSourceUrl: verifiedSourceUrl });
}

export function writeEvidenceFile(evidencePath, result) {
  writeFileSync(resolve(evidencePath), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = args.mode ?? 'full';
  if (mode === 'config-parity') {
    const workspaceRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
    const releaseConfigPath = args['release-config']
      ? resolve(args['release-config'])
      : join(workspaceRoot, 'tools/kb-create/config/platform-release.jsonc');
    const config = readPlatformReleaseConfig(releaseConfigPath);
    const result = verifyConfigParity(config);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (mode !== 'full') {
    throw new Error(`unsupported verification mode: ${mode}`);
  }
  const result = await verifyDownloadedArtifacts({
    candidateId: requireValue(args['candidate-id'], '--candidate-id'),
    commitSha: requireValue(args['commit-sha'], '--commit-sha'),
    runId: requireValue(args['run-id'], '--run-id'),
    version: requireValue(args.version, '--version'),
    ...(args.channel !== undefined ? { channel: args.channel } : {}),
    ...(args['marketplace-source-mode'] !== undefined ? { marketplaceSourceMode: args['marketplace-source-mode'] } : {}),
    repository: requireValue(process.env.GITHUB_REPOSITORY, 'GITHUB_REPOSITORY'),
    apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
    token: requireValue(process.env.GITHUB_TOKEN, 'GITHUB_TOKEN'),
    platformArtifactId: requireValue(args['platform-artifact-id'], '--platform-artifact-id'),
    marketplaceArtifactId: requireValue(args['marketplace-artifact-id'], '--marketplace-artifact-id'),
    platformDigest: requireValue(args['platform-digest'], '--platform-digest'),
    marketplaceDigest: requireValue(args['marketplace-digest'], '--marketplace-digest'),
    platformBundleDir: resolve(requireValue(args['platform-dir'], '--platform-dir')),
    marketplaceDir: resolve(requireValue(args['marketplace-dir'], '--marketplace-dir')),
    planPath: resolve(requireValue(args['plan-path'], '--plan-path')),
  });
  const line = JSON.stringify({ status: 'artifact-evidence-verified', ...result });
  if (args['evidence-path']) {
    writeEvidenceFile(args['evidence-path'], result);
  }
  process.stdout.write(`${line}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const summary = [
      '### S-375.1 same-run artifact evidence', '',
      '```json', line, '```', '',
    ].join('\n');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    const safeMessage = error instanceof Error ? error.message : 'candidate artifact verification failed';
    process.stderr.write(`S-375.1 artifact verification failed: ${safeMessage}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### S-375.1 same-run artifact evidence\n\n**FAILED:** ${safeMessage.replaceAll('\n', ' ')}\n`);
    }
    process.exitCode = 1;
  });
}
