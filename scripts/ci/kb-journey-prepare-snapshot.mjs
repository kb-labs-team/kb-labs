#!/usr/bin/env node
/**
 * Pure Node ESM helper for the parallel OS-sharded kb-journey live-snapshot gate.
 * Zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_SHARDS_YAML_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../tools/kb-journey/shards.yaml',
);

const DEFAULT_PLATFORM_RELEASE_CONFIG_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../tools/kb-create/config/platform-release.jsonc',
);

const DEFAULT_PLATFORM_LAYOUT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../tools/kb-create/v2/contracts/platform-layout.json',
);

export function loadExcludedPlugins(configPath = DEFAULT_PLATFORM_RELEASE_CONFIG_PATH) {
  if (!fs.existsSync(configPath)) {
    return new Set();
  }
  const raw = fs.readFileSync(configPath, 'utf8');
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  const data = JSON.parse(stripped);
  const list = data?.marketplace?.excludedPlugins;
  if (!Array.isArray(list)) {
    return new Set();
  }
  return new Set(list.filter((entry) => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim()));
}

export function loadShardsManifest(shardsYamlPath = DEFAULT_SHARDS_YAML_PATH) {
  const raw = fs.readFileSync(shardsYamlPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const names = [];
  const tiers = {};
  const plugins = {};
  const seen = new Set();
  let inShards = false;
  let current = null;

  const commitCurrent = () => {
    if (!current) return;
    if (!current.name) {
      throw new Error(`Shard entry missing name in ${shardsYamlPath}`);
    }
    if (seen.has(current.name)) {
      throw new Error(`Duplicate shard "${current.name}" in ${shardsYamlPath}`);
    }
    if (current.tier !== 'core' && current.tier !== 'plugin' && current.tier !== 'harness') {
      throw new Error(
        `Shard "${current.name}" has missing or invalid tier "${current.tier ?? ''}" in ${shardsYamlPath}`,
      );
    }
    seen.add(current.name);
    names.push(current.name);
    tiers[current.name] = current.tier;
    if (current.plugin) {
      plugins[current.name] = current.plugin;
    }
    current = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^shards\s*:\s*$/.test(trimmed)) {
      inShards = true;
      continue;
    }
    if (!inShards) continue;
    if (/^\S/.test(line)) {
      commitCurrent();
      inShards = false;
      continue;
    }
    const nameMatch = /^\s*-\s*name\s*:\s*(.+?)\s*$/.exec(line);
    if (nameMatch) {
      commitCurrent();
      current = { name: nameMatch[1].replace(/^['"]|['"]$/g, '').trim(), tier: null, plugin: null };
      continue;
    }
    const tierMatch = /^\s+tier\s*:\s*(.+?)\s*$/.exec(line);
    if (tierMatch && current) {
      current.tier = tierMatch[1].replace(/^['"]|['"]$/g, '').trim();
      continue;
    }
    const pluginMatch = /^\s+plugin\s*:\s*(.+?)\s*$/.exec(line);
    if (pluginMatch && current) {
      current.plugin = pluginMatch[1].replace(/^['"]|['"]$/g, '').trim();
    }
  }
  commitCurrent();

  if (names.length === 0) {
    throw new Error(`No shards declared in ${shardsYamlPath}`);
  }

  return {
    allShards: Object.freeze(names),
    shardTiers: Object.freeze(tiers),
    shardPlugins: Object.freeze(plugins),
  };
}

const DEFAULT_SHARDS_MANIFEST = loadShardsManifest();

export const ALL_SHARDS = DEFAULT_SHARDS_MANIFEST.allShards;

export const SHARD_TIERS = DEFAULT_SHARDS_MANIFEST.shardTiers;

export const SHARD_PLUGINS = DEFAULT_SHARDS_MANIFEST.shardPlugins;

export const MACOS_RELEASE1_SHARDS = Object.freeze([
  'foundation',
  'platform',
  'platform-cli',
  'foreign-repo-smoke',
  'studio-live-agents',
  'studio-live-ui',
  'studio-live-ui-extended',
]);

export const DEFAULT_BASELINE_SECONDS = 6000;

const CROSS_COMPILE_TARGETS = Object.freeze([
  Object.freeze({ goos: 'linux', goarch: 'amd64', artifactDir: 'linux' }),
  Object.freeze({ goos: 'darwin', goarch: 'arm64', artifactDir: 'darwin' }),
]);

const CROSS_COMPILE_BINARIES = Object.freeze([
  Object.freeze({
    name: 'kb-journey',
    workDir: 'tools/kb-journey',
    packagePath: './cmd/kb-journey',
  }),
  Object.freeze({
    name: 'kb-create',
    workDir: 'tools/kb-create',
    packagePath: '.',
  }),
]);

function normalizeOutDir(outDir) {
  if (typeof outDir !== 'string' || outDir.trim().length === 0) {
    throw new Error('outDir must be a non-empty string');
  }
  return outDir.trim().replaceAll('\\', '/').replace(/\/+$/, '');
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/**
 * Returns Go cross-compile command specs for kb-journey and kb-create targeting
 * linux/amd64 and darwin/arm64 with CGO_ENABLED=0 and -trimpath.
 *
 * Verified main package roots:
 * - tools/kb-journey (./cmd/kb-journey)
 * - tools/kb-create (., which wraps github.com/kb-labs/create/v2/cmd/kb-create-v2)
 */
export function buildCrossCompileCommands(outDir) {
  const cleanOutDir = normalizeOutDir(outDir);
  const commands = [];

  for (const target of CROSS_COMPILE_TARGETS) {
    for (const binary of CROSS_COMPILE_BINARIES) {
      const outputPath = `${cleanOutDir}/${target.artifactDir}/${binary.name}`;
      const env = {
        CGO_ENABLED: '0',
        GOOS: target.goos,
        GOARCH: target.goarch,
      };
      const args = ['build', '-trimpath', '-o', outputPath, binary.packagePath];
      const command = `CGO_ENABLED=0 GOOS=${target.goos} GOARCH=${target.goarch} go build -trimpath -o ${shellQuote(outputPath)} ${binary.packagePath}`;

      commands.push({
        name: binary.name,
        goos: target.goos,
        goarch: target.goarch,
        target: `${target.goos}/${target.goarch}`,
        artifactDir: target.artifactDir,
        workDir: binary.workDir,
        packagePath: binary.packagePath,
        outputPath,
        env,
        args,
        command,
      });
    }
  }

  return commands;
}

/**
 * Parses a `--shard-filter` value into a deduplicated list of shard IDs.
 * Returns null when omitted, empty/whitespace, or "all" (case-insensitive).
 */
export function parseShardFilter(shardFilter) {
  if (shardFilter === undefined || shardFilter === null) {
    return null;
  }
  if (typeof shardFilter !== 'string') {
    throw new Error('--shard-filter requires a string value (<csv|all>).');
  }

  const trimmed = shardFilter.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'all') {
    return null;
  }

  const seen = new Set();
  const shards = [];
  for (const raw of trimmed.split(',')) {
    const id = raw.trim();
    if (id.length === 0 || seen.has(id)) {
      continue;
    }
    seen.add(id);
    shards.push(id);
  }

  return shards.length === 0 ? null : shards;
}

/**
 * Normalizes and validates `--os-filter` ("linux", "macos", or "all").
 * Defaults to "all" when omitted.
 */
export function normalizeOsFilter(osFilter) {
  if (osFilter === undefined || osFilter === null) {
    return 'all';
  }
  if (typeof osFilter !== 'string') {
    throw new Error('--os-filter requires a string value (<linux|macos|all>).');
  }

  const normalized = osFilter.trim().toLowerCase();
  if (normalized === 'all' || normalized === 'linux' || normalized === 'macos') {
    return normalized;
  }

  throw new Error(
    `Unsupported --os-filter "${osFilter}". Expected "linux", "macos", or "all".`,
  );
}

/**
 * Normalizes and validates `--tier-filter` ("core", "plugin", "harness", or "all").
 * Defaults to "all" when omitted.
 */
export function normalizeTierFilter(tierFilter) {
  if (tierFilter === undefined || tierFilter === null) {
    return 'all';
  }
  if (typeof tierFilter !== 'string') {
    throw new Error('--tier-filter requires a string value (<core|plugin|harness|all>).');
  }

  const normalized = tierFilter.trim().toLowerCase();
  if (normalized === 'all' || normalized === 'core' || normalized === 'plugin' || normalized === 'harness') {
    return normalized;
  }

  throw new Error(
    `Unsupported --tier-filter "${tierFilter}". Expected "core", "plugin", "harness", or "all".`,
  );
}

function applyTierFilter(allShards, tierFilter, shardTiers = SHARD_TIERS, { includeHarness = true } = {}) {
  const normalizedTier = normalizeTierFilter(tierFilter);
  if (normalizedTier === 'all') {
    if (includeHarness) {
      return [...allShards];
    }
    return allShards.filter((shard) => shardTiers[shard] !== 'harness');
  }
  return allShards.filter((shard) => shardTiers[shard] === normalizedTier);
}

function applyShardFilter(candidatesByOs, requestedShards, scopeLabel) {
  if (requestedShards === null) {
    return candidatesByOs;
  }

  const available = new Set();
  for (const list of Object.values(candidatesByOs)) {
    for (const shard of list) {
      available.add(shard);
    }
  }

  const unknown = requestedShards.filter((shard) => !available.has(shard));
  if (unknown.length > 0) {
    const validList = [...available].sort().join(', ');
    throw new Error(
      `Unknown shard ID(s) for ${scopeLabel}: ${unknown.join(', ')}. Valid shards: ${validList || 'none'}.`,
    );
  }

  const requestedSet = new Set(requestedShards);
  const filtered = {};
  for (const [osName, list] of Object.entries(candidatesByOs)) {
    filtered[osName] = list.filter((shard) => requestedSet.has(shard));
  }
  return filtered;
}

/**
 * Computes the { linux, macos } shard matrix applying optional OS and shard filters.
 * Fails closed when osFilter is invalid or any requested shard ID is absent from the
 * active OS shard list(s).
 */
export function selectMatrix({
  osFilter = 'all',
  shardFilter,
  tierFilter = 'all',
  allShards = ALL_SHARDS,
  shardTiers = SHARD_TIERS,
  shardPlugins = SHARD_PLUGINS,
  excludeExcludedPlugins = false,
  excludeHarness = false,
  excludedPlugins = null,
} = {}) {
  const normalizedOs = normalizeOsFilter(osFilter);
  const requested = parseShardFilter(shardFilter);
  let tierShards = applyTierFilter(allShards, tierFilter, shardTiers, {
    includeHarness: !excludeHarness,
  });
  if (excludeExcludedPlugins) {
    const excluded = excludedPlugins instanceof Set ? excludedPlugins : loadExcludedPlugins();
    tierShards = tierShards.filter((shard) => {
      const pluginId = shardPlugins[shard];
      return !(shardTiers[shard] === 'plugin' && pluginId && excluded.has(pluginId));
    });
  }

  const active = {};
  if (normalizedOs === 'all' || normalizedOs === 'linux') {
    active.linux = selectShardsForOS('linux', tierShards);
  }
  if (normalizedOs === 'all' || normalizedOs === 'macos') {
    active.macos = selectShardsForOS('macos', tierShards);
  }

  const scopeLabel =
    normalizedOs === 'all' ? 'manifest (linux, macos)' : `OS "${normalizedOs}"`;
  const filtered = applyShardFilter(active, requested, scopeLabel);

  return {
    linux: filtered.linux ?? [],
    macos: filtered.macos ?? [],
  };
}

/**
 * Selects the journey shards to run for the given OS.
 * - linux: all shards (21 by default)
 * - macos: Release 1 subset (foundation, platform, platform-cli, foreign-repo-smoke, studio-live-agents, studio-live-ui, studio-live-ui-extended)
 */
export function selectShardsForOS(os, allShards = ALL_SHARDS) {
  if (!Array.isArray(allShards)) {
    throw new TypeError('allShards must be an array');
  }

  const normalized = typeof os === 'string' ? os.trim().toLowerCase() : '';
  if (normalized === 'linux') {
    return [...allShards];
  }
  if (normalized === 'macos') {
    const present = new Set(allShards);
    return MACOS_RELEASE1_SHARDS.filter((shard) => present.has(shard));
  }

  throw new Error(`Unsupported OS "${String(os)}". Expected "linux" or "macos".`);
}

function toNonNegativeNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

function normalizeReport(report) {
  const raw = report && typeof report === 'object' ? report : {};
  const provisionMs = toNonNegativeNumber(raw.provisionMs, 0);
  const bootMs = toNonNegativeNumber(raw.bootMs, 0);
  const executeMs = toNonNegativeNumber(raw.executeMs, 0);
  const teardownMs = toNonNegativeNumber(raw.teardownMs, 0);
  const computedTotalMs = provisionMs + bootMs + executeMs + teardownMs;
  const totalMs =
    raw.totalMs !== undefined && raw.totalMs !== null && Number.isFinite(Number(raw.totalMs)) && Number(raw.totalMs) >= 0
      ? Number(raw.totalMs)
      : computedTotalMs;

  return {
    os: typeof raw.os === 'string' && raw.os.trim() ? raw.os.trim() : 'unknown',
    shard: typeof raw.shard === 'string' && raw.shard.trim() ? raw.shard.trim() : 'unknown',
    status: typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : 'unknown',
    mode: typeof raw.mode === 'string' && raw.mode.trim() ? raw.mode.trim() : 'unknown',
    provisionMs,
    bootMs,
    executeMs,
    teardownMs,
    totalMs,
  };
}

/**
 * Aggregates per-shard timing reports into critical path and speedup metrics.
 */
export function aggregateTimingReports(
  reports,
  baselineSeconds = DEFAULT_BASELINE_SECONDS,
  prepareSeconds = 0,
) {
  const safeBaselineSeconds = toNonNegativeNumber(baselineSeconds, DEFAULT_BASELINE_SECONDS);
  const safePrepareSeconds = toNonNegativeNumber(prepareSeconds, 0);
  const items = Array.isArray(reports) ? reports.filter((r) => r && typeof r === 'object') : [];

  const shards = items
    .map(normalizeReport)
    .sort((a, b) => a.os.localeCompare(b.os) || a.shard.localeCompare(b.shard));

  let maxShardMs = 0;
  let sumShardMs = 0;
  let slowestShard = null;
  let failedShards = 0;

  for (const shard of shards) {
    sumShardMs += shard.totalMs;
    if (shard.status === 'failure' || shard.status === 'failed') {
      failedShards += 1;
    }
    if (!slowestShard || shard.totalMs > maxShardMs) {
      maxShardMs = shard.totalMs;
      slowestShard = {
        os: shard.os,
        shard: shard.shard,
        totalMs: shard.totalMs,
      };
    }
  }

  const maxShardSeconds = maxShardMs / 1000;
  const sumShardSeconds = sumShardMs / 1000;
  const criticalPathSeconds = safePrepareSeconds + maxShardSeconds;
  const speedupFactor =
    criticalPathSeconds > 0 && safeBaselineSeconds > 0
      ? safeBaselineSeconds / criticalPathSeconds
      : null;

  return {
    shards,
    shardCount: shards.length,
    failedShards,
    prepareSeconds: safePrepareSeconds,
    baselineSeconds: safeBaselineSeconds,
    maxShardMs,
    maxShardSeconds,
    sumShardMs,
    sumShardSeconds,
    criticalPathSeconds,
    speedupFactor,
    slowestShard,
  };
}

function formatSeconds(seconds) {
  return `${Number(seconds).toFixed(2)}s`;
}

/**
 * Formats an aggregated timing summary as a Markdown report for GITHUB_STEP_SUMMARY.
 */
export function formatMarkdownSummary(summary) {
  const s = summary ?? aggregateTimingReports([]);
  const speedupText =
    typeof s.speedupFactor === 'number' && Number.isFinite(s.speedupFactor)
      ? `${s.speedupFactor.toFixed(1)}x faster`
      : 'n/a';
  const slowestText = s.slowestShard
    ? `\`${s.slowestShard.os}/${s.slowestShard.shard}\` (${formatSeconds(s.slowestShard.totalMs / 1000)})`
    : 'none';

  const lines = [
    '## kb-journey live-snapshot gate timing',
    '',
    `- **Shards reported:** ${s.shardCount} (failed: ${s.failedShards})`,
    `- **Prepare duration:** ${formatSeconds(s.prepareSeconds)}`,
    `- **Slowest shard:** ${slowestText}`,
    `- **Critical path** (\`prepare + max shard\`): **${formatSeconds(s.criticalPathSeconds)}**`,
    `- **Sum of shard durations:** ${formatSeconds(s.sumShardSeconds)}`,
    `- **Baseline comparison:** **${formatSeconds(s.criticalPathSeconds)}** vs ${formatSeconds(s.baselineSeconds)} (**${speedupText}**)`,
    '',
    '| OS | Shard | Status | Mode | Provision (ms) | Boot (ms) | Execute (ms) | Teardown (ms) | Total (ms) | Total (s) |',
    '| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];

  if (s.shards.length === 0) {
    lines.push('| _none_ | _no timing reports found_ | - | - | 0 | 0 | 0 | 0 | 0 | 0.00 |');
  } else {
    for (const shard of s.shards) {
      lines.push(
        `| ${shard.os} | ${shard.shard} | ${shard.status} | ${shard.mode} | ${Math.round(shard.provisionMs)} | ${Math.round(shard.bootMs)} | ${Math.round(shard.executeMs)} | ${Math.round(shard.teardownMs)} | ${Math.round(shard.totalMs)} | ${(shard.totalMs / 1000).toFixed(2)} |`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

function parseFlags(argv) {
  const flags = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }

  return { flags, positionals };
}

function collectJsonFiles(targetPath) {
  if (!fs.existsSync(targetPath)) {
    return [];
  }
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    return targetPath.endsWith('.json') ? [targetPath] : [];
  }
  const files = [];
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const fullPath = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectJsonFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

function loadTimingReportsFromPaths(paths) {
  const reports = [];
  for (const entryPath of paths) {
    for (const file of collectJsonFiles(entryPath)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(raw)) {
        reports.push(...raw);
      } else if (raw && typeof raw === 'object') {
        reports.push(raw);
      }
    }
  }
  return reports;
}

function runMatrixCli(flags) {
  if (flags['shard-filter'] === true) {
    throw new Error('--shard-filter requires a value (<csv|all>).');
  }
  if (flags['os-filter'] === true) {
    throw new Error('--os-filter requires a value (<linux|macos|all>).');
  }
  if (flags['tier-filter'] === true) {
    throw new Error('--tier-filter requires a value (<core|plugin|all>).');
  }

  if (flags.os !== undefined) {
    const osName = String(flags.os).trim().toLowerCase();
    // Validate --os before comparing against --os-filter.
    let tierShards = applyTierFilter(ALL_SHARDS, flags['tier-filter'], SHARD_TIERS, {
      includeHarness: !flags['exclude-harness'],
    });
    if (flags['exclude-excluded-plugins']) {
      const excluded = loadExcludedPlugins();
      tierShards = tierShards.filter((shard) => {
        const pluginId = SHARD_PLUGINS[shard];
        return !(SHARD_TIERS[shard] === 'plugin' && pluginId && excluded.has(pluginId));
      });
    }
    const osShards = selectShardsForOS(String(flags.os), tierShards);
    if (flags['os-filter'] !== undefined) {
      const osFilter = normalizeOsFilter(flags['os-filter']);
      if (osFilter !== 'all' && osFilter !== osName) {
        throw new Error(`Conflicting --os "${osName}" and --os-filter "${osFilter}".`);
      }
    }
    const requested = parseShardFilter(flags['shard-filter']);
    const filtered = applyShardFilter({ [osName]: osShards }, requested, `OS "${osName}"`);
    process.stdout.write(`${JSON.stringify(filtered[osName])}\n`);
    return;
  }

  const matrix = selectMatrix({
    osFilter: flags['os-filter'],
    shardFilter: flags['shard-filter'],
    tierFilter: flags['tier-filter'],
    excludeExcludedPlugins: Boolean(flags['exclude-excluded-plugins']),
    excludeHarness: Boolean(flags['exclude-harness']),
  });

  if (flags['github-output']) {
    process.stdout.write(`linux_shards=${JSON.stringify(matrix.linux)}\n`);
    process.stdout.write(`macos_shards=${JSON.stringify(matrix.macos)}\n`);
    return;
  }

  process.stdout.write(`${JSON.stringify(matrix, null, 2)}\n`);
}

function runCrossCompilePlanCli(flags) {
  const outDir = typeof flags['out-dir'] === 'string' ? flags['out-dir'] : '';
  if (!outDir) {
    throw new Error('Missing required flag --out-dir <path>');
  }
  const plan = buildCrossCompileCommands(outDir);
  const format = typeof flags.format === 'string' ? flags.format.toLowerCase() : 'json';

  if (format === 'shell') {
    const lines = ['set -euo pipefail'];
    const dirs = [...new Set(plan.map((item) => path.posix.dirname(item.outputPath)))];
    for (const dir of dirs) {
      lines.push(`mkdir -p ${shellQuote(dir)}`);
    }
    for (const item of plan) {
      lines.push(`(cd ${shellQuote(item.workDir)} && ${item.command})`);
    }
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  if (format !== 'json') {
    throw new Error(`Unsupported format "${format}". Expected "json" or "shell".`);
  }
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
}

function runSummarizeCli(flags, positionals) {
  const inputPaths = [];
  if (typeof flags.dir === 'string' && flags.dir.trim()) {
    inputPaths.push(flags.dir.trim());
  }
  if (typeof flags.files === 'string' && flags.files.trim()) {
    inputPaths.push(...flags.files.split(',').map((p) => p.trim()).filter(Boolean));
  }
  inputPaths.push(...positionals);

  const baselineSeconds =
    flags['baseline-seconds'] !== undefined
      ? Number(flags['baseline-seconds'])
      : DEFAULT_BASELINE_SECONDS;
  const prepareSeconds =
    flags['prepare-seconds'] !== undefined ? Number(flags['prepare-seconds']) : 0;
  const format = typeof flags.format === 'string' ? flags.format.toLowerCase() : 'markdown';

  const reports = loadTimingReportsFromPaths(inputPaths);
  const summary = aggregateTimingReports(reports, baselineSeconds, prepareSeconds);

  if (format === 'json') {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }
  if (format === 'markdown') {
    process.stdout.write(formatMarkdownSummary(summary));
    return;
  }
  throw new Error(`Unsupported format "${format}". Expected "markdown" or "json".`);
}

const SINGLE_LABEL_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function normalizeSourceUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid pinned Marketplace source URL: "${String(value)}".`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported pinned Marketplace source protocol "${url.protocol}" in "${String(value)}".`);
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '');
}

const VALID_PLATFORM_CHANNELS = new Set(['stable', 'canary', 'experimental']);
const PLATFORM_CHANNEL_PREFERENCE = ['stable', 'canary', 'experimental'];

/**
 * Resolves the `--platform-channel` value to pass to `kb-create install` for a
 * sealed release-index.json (optionally guided by sibling provenance.json).
 */
export function resolveCandidatePlatformChannel(indexData, provenanceData = null) {
  if (!indexData || typeof indexData !== 'object' || Array.isArray(indexData)) {
    throw new Error('release-index.json must be a JSON object.');
  }

  const available = new Set();
  const channels = indexData.channels;
  if (channels && typeof channels === 'object' && !Array.isArray(channels)) {
    for (const [key, value] of Object.entries(channels)) {
      if (VALID_PLATFORM_CHANNELS.has(key) && typeof value === 'string' && value.trim().length > 0) {
        available.add(key);
      }
    }
  }

  const provChannel = provenanceData
    && typeof provenanceData === 'object'
    && !Array.isArray(provenanceData)
    && typeof provenanceData.channel === 'string'
    ? provenanceData.channel.trim()
    : '';
  if (VALID_PLATFORM_CHANNELS.has(provChannel) && (available.size === 0 || available.has(provChannel))) {
    return provChannel;
  }

  for (const candidate of PLATFORM_CHANNEL_PREFERENCE) {
    if (available.has(candidate)) {
      return candidate;
    }
  }

  return 'stable';
}

/**
 * Extracts the pinned Marketplace npm source configuration from a sealed
 * release-index.json object so `kb-create install` matches the pin bit-for-bit.
 *
 * Only single-label HTTP service aliases (e.g. `http://verdaccio:4873`) with an
 * explicit unprivileged port (`1024..65535`) receive a `registryHostsAlias` for
 * ephemeral loopback `/etc/hosts` mapping; public domains and HTTPS origins
 * are never aliased.
 */
export function resolveCandidateInstallConfig(indexData, provenanceData = null) {
  if (!indexData || typeof indexData !== 'object' || Array.isArray(indexData)) {
    throw new Error('release-index.json must be a JSON object.');
  }

  const defaults = Array.isArray(indexData.marketplaceDefaults) ? indexData.marketplaceDefaults : [];
  const npmUrls = new Set();
  const nonNpmSourceKinds = new Set();

  for (const pin of defaults) {
    const source = pin && typeof pin === 'object' ? pin.source : undefined;
    if (!source || typeof source !== 'object') {
      continue;
    }
    if (source.kind === 'npm') {
      if (typeof source.url === 'string' && source.url.trim().length > 0) {
        npmUrls.add(normalizeSourceUrl(source.url.trim()));
      }
    } else if (typeof source.kind === 'string' && source.kind.trim().length > 0) {
      nonNpmSourceKinds.add(source.kind.trim());
    }
  }

  if (npmUrls.size > 1) {
    throw new Error(
      `Multiple distinct pinned Marketplace npm source URLs found in release-index.json: ${[...npmUrls].sort().join(', ')}.`,
    );
  }

  const base = {
    marketplaceNpmUrl: '',
    registryBindHost: '127.0.0.1',
    registryBindPort: 0,
    registryHostsAlias: '',
    registryPublicOrigin: '',
    platformChannel: resolveCandidatePlatformChannel(indexData, provenanceData),
    nonNpmSourceKinds: [...nonNpmSourceKinds].sort(),
  };

  if (npmUrls.size === 0) {
    return base;
  }

  const [marketplaceNpmUrl] = [...npmUrls];
  const parsed = new URL(marketplaceNpmUrl);
  const hostname = parsed.hostname.toLowerCase();
  const hasExplicitPort = parsed.port.length > 0;
  const effectivePort = hasExplicitPort ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost';
  const isPlainOrigin = parsed.pathname === '/' || parsed.pathname === '';

  if (parsed.protocol === 'http:' && isPlainOrigin && isLoopback && Number.isInteger(effectivePort) && effectivePort >= 1024 && effectivePort <= 65535) {
    return {
      ...base,
      marketplaceNpmUrl,
      registryBindPort: effectivePort,
      registryPublicOrigin: parsed.origin,
    };
  }

  if (
    parsed.protocol === 'http:'
    && isPlainOrigin
    && hasExplicitPort
    && Number.isInteger(effectivePort)
    && effectivePort >= 1024
    && effectivePort <= 65535
    && SINGLE_LABEL_HOST_RE.test(hostname)
    && hostname !== 'localhost'
  ) {
    return {
      ...base,
      marketplaceNpmUrl,
      registryBindPort: effectivePort,
      registryHostsAlias: hostname,
      registryPublicOrigin: parsed.origin,
    };
  }

  return {
    ...base,
    marketplaceNpmUrl,
  };
}

function runCandidateInstallConfigCli(flags) {
  const indexPath = typeof flags.index === 'string' ? flags.index.trim() : '';
  if (!indexPath) {
    throw new Error('Missing required flag --index <path>');
  }
  const indexData = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const provenancePath = typeof flags.provenance === 'string' ? flags.provenance.trim() : '';
  const provenanceData = provenancePath && fs.existsSync(provenancePath)
    ? JSON.parse(fs.readFileSync(provenancePath, 'utf8'))
    : null;
  const config = resolveCandidateInstallConfig(indexData, provenanceData);
  const format = typeof flags.format === 'string' ? flags.format.toLowerCase() : 'json';

  if (format === 'github-output') {
    process.stdout.write(`marketplace_npm_url=${config.marketplaceNpmUrl}\n`);
    process.stdout.write(`registry_bind_host=${config.registryBindHost}\n`);
    process.stdout.write(`registry_bind_port=${config.registryBindPort}\n`);
    process.stdout.write(`registry_hosts_alias=${config.registryHostsAlias}\n`);
    process.stdout.write(`registry_public_origin=${config.registryPublicOrigin}\n`);
    process.stdout.write(`platform_channel=${config.platformChannel}\n`);
    return;
  }

  if (format !== 'json') {
    throw new Error(`Unsupported format "${format}". Expected "json" or "github-output".`);
  }
  process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
}

function writeFileAtomic(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, content, { mode });
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function extractPlanRequest(rawText, planPath) {
  try {
    const parsed = JSON.parse(rawText);
    if (isPlainObject(parsed?.data?.plan?.request)) {
      return parsed.data.plan.request;
    }
  } catch {
    // Fall through to NDJSON scanning below.
  }

  let lastRequest = null;
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed?.data?.plan?.request)) {
        lastRequest = parsed.data.plan.request;
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }

  if (!lastRequest) {
    throw new Error(`No JSON object containing data.plan.request found in ${planPath}.`);
  }
  return lastRequest;
}

/**
 * Converts a `kb-create plan --json` envelope into a `kb.create/v2` InstallRequest
 * JSON file whose `values["marketplace.sources"]` contains only the loopback npm
 * candidate source and omits `marketplaceSources` so `render.go` drops manifest
 * default `registry` sources during candidate installation.
 */
export function buildNpmOnlyInstallRequest({ planPath, npmUrl, outPath }) {
  if (typeof planPath !== 'string' || !planPath.trim()) {
    throw new Error('planPath is required.');
  }
  if (typeof npmUrl !== 'string' || !npmUrl.trim()) {
    throw new Error('npmUrl is required.');
  }
  if (typeof outPath !== 'string' || !outPath.trim()) {
    throw new Error('outPath is required.');
  }

  const normalizedNpmUrl = normalizeSourceUrl(npmUrl.trim());
  const rawPlan = fs.readFileSync(planPath, 'utf8');
  const sourceRequest = extractPlanRequest(rawPlan, planPath);
  const request = structuredClone(sourceRequest);
  request.schema = typeof request.schema === 'string' && request.schema.trim()
    ? request.schema
    : 'kb.create/v2';
  delete request.marketplaceSources;
  const existingValues = isPlainObject(request.values) ? request.values : {};
  request.values = {
    ...existingValues,
    'marketplace.sources': JSON.stringify([{ kind: 'npm', url: normalizedNpmUrl }]),
  };

  writeFileAtomic(outPath, `${JSON.stringify(request, null, 2)}\n`, 0o600);
  return request;
}

function marketplaceSourceKey(entry) {
  if (!isPlainObject(entry)) return '';
  const kind = typeof entry.kind === 'string' ? entry.kind.trim() : '';
  const url = typeof entry.url === 'string' ? entry.url.trim() : '';
  return `${kind}\0${url}`;
}

function extractCandidateRegistryEntries(indexData) {
  const platforms = Array.isArray(indexData?.platforms) ? indexData.platforms : [];
  const entries = [];
  const seen = new Set();

  for (const platform of platforms) {
    const config = Array.isArray(platform?.config) ? platform.config : [];
    for (const requirement of config) {
      if (!isPlainObject(requirement)) continue;
      if (requirement.id !== 'marketplace.sources' && requirement.path !== '/marketplace/sources') {
        continue;
      }
      let parsedDefault = requirement.default;
      if (typeof parsedDefault === 'string') {
        if (!parsedDefault.trim()) continue;
        parsedDefault = JSON.parse(parsedDefault);
      }
      if (!Array.isArray(parsedDefault)) continue;
      for (const entry of parsedDefault) {
        if (!isPlainObject(entry) || entry.kind !== 'registry') continue;
        if (typeof entry.url !== 'string' || !entry.url.trim()) continue;
        const key = marketplaceSourceKey(entry);
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push(structuredClone(entry));
      }
    }
  }

  return entries;
}

/**
 * Restores canonical `kind: "registry"` entries declared in `release-index.json`
 * ahead of existing `marketplace.sources` entries inside the installed platform's
 * generated runtime config (and `state/kb.config.json` when present with
 * `marketplace.sources`). Fails closed if registry entries are declared but no
 * matching config file with `marketplace.sources` exists under `platformRoot`.
 */
export function restoreCandidateRegistrySources({
  indexPath,
  platformRoot,
  layoutPath = DEFAULT_PLATFORM_LAYOUT_PATH,
}) {
  if (typeof indexPath !== 'string' || !indexPath.trim()) {
    throw new Error('indexPath is required.');
  }
  if (typeof platformRoot !== 'string' || !platformRoot.trim()) {
    throw new Error('platformRoot is required.');
  }

  const indexData = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const registryEntries = extractCandidateRegistryEntries(indexData);
  if (registryEntries.length === 0) {
    return { restored: 0, filesUpdated: [] };
  }

  const layout = JSON.parse(fs.readFileSync(layoutPath, 'utf8'));
  const generatedRuntimeConfig = typeof layout?.generatedRuntimeConfig === 'string'
    ? layout.generatedRuntimeConfig.trim()
    : '';
  if (!generatedRuntimeConfig) {
    throw new Error(`Missing generatedRuntimeConfig in ${layoutPath}.`);
  }

  const candidates = [
    path.join(platformRoot, 'current', generatedRuntimeConfig),
    path.join(platformRoot, 'state', 'kb.config.json'),
  ];

  let matchedFiles = 0;
  let restored = 0;
  const filesUpdated = [];

  for (const configPath of candidates) {
    if (!fs.existsSync(configPath)) continue;
    const doc = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!isPlainObject(doc) || !isPlainObject(doc.marketplace) || !Array.isArray(doc.marketplace.sources)) {
      continue;
    }
    matchedFiles += 1;
    const existing = doc.marketplace.sources;
    const existingKeys = new Set(existing.map(marketplaceSourceKey));
    const missing = registryEntries.filter((entry) => !existingKeys.has(marketplaceSourceKey(entry)));
    if (missing.length > 0) {
      doc.marketplace.sources = [...missing, ...existing];
      writeFileAtomic(configPath, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
      restored += missing.length;
      filesUpdated.push(configPath);
    }
  }

  if (matchedFiles === 0) {
    throw new Error(
      `release-index.json declares ${registryEntries.length} registry marketplace source(s), but no config file containing marketplace.sources was found under ${platformRoot}.`,
    );
  }

  return { restored, filesUpdated };
}

function runBuildNpmOnlyInstallRequestCli(flags) {
  const planPath = typeof flags.plan === 'string' ? flags.plan.trim() : '';
  const npmUrl = typeof flags['npm-url'] === 'string' ? flags['npm-url'].trim() : '';
  const outPath = typeof flags.out === 'string' ? flags.out.trim() : '';
  if (!planPath) throw new Error('Missing required flag --plan <path>');
  if (!npmUrl) throw new Error('Missing required flag --npm-url <url>');
  if (!outPath) throw new Error('Missing required flag --out <path>');
  buildNpmOnlyInstallRequest({ planPath, npmUrl, outPath });
}

function runRestoreCandidateRegistrySourcesCli(flags) {
  const indexPath = typeof flags.index === 'string' ? flags.index.trim() : '';
  const platformRoot = typeof flags['platform-root'] === 'string' ? flags['platform-root'].trim() : '';
  const layoutPath = typeof flags.layout === 'string' && flags.layout.trim()
    ? flags.layout.trim()
    : DEFAULT_PLATFORM_LAYOUT_PATH;
  if (!indexPath) throw new Error('Missing required flag --index <path>');
  if (!platformRoot) throw new Error('Missing required flag --platform-root <path>');
  const result = restoreCandidateRegistrySources({ indexPath, platformRoot, layoutPath });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

export function main(argv = process.argv.slice(2)) {
  const [subcommand, ...rest] = argv;
  const { flags, positionals } = parseFlags(rest);

  switch (subcommand) {
    case 'matrix':
      runMatrixCli(flags);
      break;
    case 'cross-compile-plan':
      runCrossCompilePlanCli(flags);
      break;
    case 'summarize':
      runSummarizeCli(flags, positionals);
      break;
    case 'candidate-install-config':
      runCandidateInstallConfigCli(flags);
      break;
    case 'build-npm-only-install-request':
      runBuildNpmOnlyInstallRequestCli(flags);
      break;
    case 'restore-candidate-registry-sources':
      runRestoreCandidateRegistrySourcesCli(flags);
      break;
    default:
      throw new Error(
        `Usage: kb-journey-prepare-snapshot.mjs <matrix|cross-compile-plan|summarize|candidate-install-config|build-npm-only-install-request|restore-candidate-registry-sources> [options]`,
      );
  }
}

const isDirectExecution =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
