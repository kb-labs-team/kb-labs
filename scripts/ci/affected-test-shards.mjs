#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const validSha = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const DEFERRED_TEST_PACKAGES = new Map([
  ['kb-create', 'Full kb-create test suite runs on master CI and nightly full-workspace checks; launcher-v2-contracts remains required for launcher changes.'],
]);
// Host app and CLI boundary integration fixtures symlink/spawn these packages and install Commit from a workspace tarball.
const CLI_RUNTIME_ADAPTERS = [
  '@kb-labs/adapters-analytics-sqlite',
  '@kb-labs/adapters-eventbus-cache',
  '@kb-labs/adapters-fs',
  '@kb-labs/adapters-log-document',
  '@kb-labs/adapters-log-ringbuffer',
  '@kb-labs/adapters-openai',
  '@kb-labs/adapters-pino',
  '@kb-labs/adapters-service-transport-http',
  '@kb-labs/adapters-sqlite',
  '@kb-labs/adapters-state-broker',
  '@kb-labs/adapters-vibeproxy',
];
const TEST_BUILD_PREREQUISITES = new Map([
  ['@kb-labs/host-app', [
    '@kb-labs/adapters-analytics-sqlite',
    '@kb-labs/adapters-eventbus-cache',
    '@kb-labs/adapters-fs',
    '@kb-labs/adapters-log-document',
    '@kb-labs/adapters-log-ringbuffer',
    '@kb-labs/adapters-openai',
    '@kb-labs/adapters-pino',
    '@kb-labs/adapters-service-transport-http',
    '@kb-labs/adapters-sqlite',
    '@kb-labs/adapters-state-broker',
    '@kb-labs/commit',
    '@kb-labs/qa',
  ]],
  ['github.com/kb-labs/kb-journey', [
    ...CLI_RUNTIME_ADAPTERS,
    '@kb-labs/cli-bin',
    '@kb-labs/gateway-app',
    '@kb-labs/host-app',
    '@kb-labs/marketplace-api',
    '@kb-labs/marketplace-core',
    '@kb-labs/marketplace-npm',
    '@kb-labs/marketplace-registry-api',
    '@kb-labs/marketplace-registry-app',
    '@kb-labs/marketplace-registry-core',
  ]],
  ['@kb-labs/cli-bin', [
    ...CLI_RUNTIME_ADAPTERS,
    '@kb-labs/commit',
    '@kb-labs/release',
  ]],
  ['@kb-labs/release', [
    '@kb-labs/cli-bin',
    ...CLI_RUNTIME_ADAPTERS,
  ]],
]);
const uniqueStrings = (value, label) => {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0) || new Set(value).size !== value.length) {
    throw new Error(`${label} must be a unique string array.`);
  }
  return value;
};

export function buildPrerequisitesForTestPackages(packages) {
  if (!Array.isArray(packages) || packages.some((name) => typeof name !== 'string' || name.length === 0)) {
    throw new Error('Test package list must be an array of package names.');
  }
  return [...new Set(packages.flatMap((name) => TEST_BUILD_PREREQUISITES.get(name) ?? []))].sort();
}

const DEFAULT_PACKAGE_TEST_WEIGHT = 5;
export const DEFAULT_MAX_SHARDS = 8;
const PACKAGE_TEST_WEIGHTS = new Map([
  ['github.com/kb-labs/kb-journey', 120],
  ['@kb-labs/release', 110],
  ['github.com/kb-labs/clikit', 100],
  ['@kb-labs/gateway-app', 95],
  ['@kb-labs/cli-bin', 70],
  ['@kb-labs/studio-ui-kit', 65],
  ['@kb-labs/e2e-platform', 60],
  ['@kb-labs/agents', 60],
  ['@kb-labs/host-app', 55],
  ['@kb-labs/studio-app', 50],
  ['@kb-labs/marketplace-npm', 45],
  ['@kb-labs/mind-engine', 45],
  ['@kb-labs/workflow-engine', 45],
]);
const WORKSPACE_SCAN_SKIP_DIRS = new Set([
  'node_modules', 'dist', '.git', '.worktrees', '.kb', 'coverage', 'docs', 'sites', 'tools',
]);

function collectDeclaredDistTargets(value, output = []) {
  if (typeof value === 'string') {
    const normalized = value.replace(/^\.\//, '');
    if (normalized.startsWith('dist/') && !normalized.includes('*')) {
      output.push(normalized);
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) collectDeclaredDistTargets(entry, output);
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectDeclaredDistTargets(entry, output);
  }
  return output;
}

function hasBuiltDist(pkgDir) {
  const distDir = path.join(pkgDir, 'dist');
  if (!existsSync(distDir)) return false;
  try {
    if (!statSync(distDir).isDirectory() || readdirSync(distDir).length === 0) return false;
  } catch {
    return false;
  }
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) return false;
  try {
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    const targets = [
      ...collectDeclaredDistTargets(pkgJson.main),
      ...collectDeclaredDistTargets(pkgJson.bin),
      ...collectDeclaredDistTargets(pkgJson.exports),
    ];
    for (const target of targets) {
      if (!existsSync(path.join(pkgDir, target))) return false;
    }
  } catch {
    return false;
  }
  return true;
}

function resolveWorkspacePackageDirs(root, targetNames) {
  const wanted = new Set(targetNames);
  const resolved = new Map();
  if (wanted.size === 0) return resolved;
  const walk = (dir, depth) => {
    if (depth > 4 || resolved.size === wanted.size) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || WORKSPACE_SCAN_SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const pkgJsonPath = path.join(full, 'package.json');
      if (existsSync(pkgJsonPath)) {
        try {
          const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
          if (typeof pkgJson.name === 'string' && wanted.has(pkgJson.name) && !resolved.has(pkgJson.name)) {
            resolved.set(pkgJson.name, full);
          }
        } catch {
          // ignore unreadable package.json files
        }
      }
      walk(full, depth + 1);
    }
  };
  walk(root, 0);
  return resolved;
}

export function partitionMissingBuiltPrerequisites(prerequisites, { root = process.cwd(), packageDirs } = {}) {
  const dirs = packageDirs ?? resolveWorkspacePackageDirs(root, prerequisites);
  const present = [];
  const missing = [];
  for (const name of prerequisites) {
    const pkgDir = dirs.get(name);
    if (pkgDir && hasBuiltDist(pkgDir)) {
      present.push(name);
    } else {
      missing.push(name);
    }
  }
  return { present, missing };
}

function buildTestPrerequisites(packages) {
  const prerequisites = buildPrerequisitesForTestPackages(packages);
  if (prerequisites.length === 0) return;
  const { present, missing } = partitionMissingBuiltPrerequisites(prerequisites);
  if (present.length > 0) {
    process.stdout.write(`Prerequisite dist outputs already present on disk (${present.length}): ${present.join(', ')}\n`);
  }
  if (missing.length === 0) {
    process.stdout.write('All test fixture prerequisites already have built dist outputs; skipping redundant build.\n');
    return;
  }
  const execution = spawnSync('./tools/kb-devkit/kb-devkit', [
    'run', 'build', '--packages', missing.join(','), '--concurrency', '2', '--json',
  ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (execution.error) throw execution.error;
  let envelope;
  try { envelope = JSON.parse(execution.stdout); } catch (error) {
    throw new Error(`kb-devkit test fixture build returned invalid JSON: ${error.message}\n${execution.stderr}`);
  }
  process.stdout.write(`${execution.stdout}\n`);
  const results = envelope?.data?.results;
  const summary = envelope?.data?.summary;
  if (execution.status !== 0 || envelope?.ok !== true || !Array.isArray(results)
      || !summary || summary.failed !== 0 || summary.blocked !== 0) {
    throw new Error(`kb-devkit test fixture build failed for ${missing.join(', ')}.`);
  }
  for (const name of missing) {
    if (!results.some((item) => item?.Package === name && item?.Task === 'build' && item.OK === true)) {
      throw new Error(`kb-devkit test fixture build omitted a successful build task for ${name}.`);
    }
  }
}

export function parseAffectedTestSelection(output) {
  let envelope;
  try { envelope = JSON.parse(output); } catch (error) { throw new Error(`kb-devkit affected output is invalid JSON: ${error.message}`); }
  const data = envelope?.data;
  if (envelope?.ok !== true || !data || typeof data !== 'object') throw new Error('kb-devkit affected returned an unsuccessful or missing data envelope.');
  const packages = uniqueStrings(data.packages, 'affected packages');
  const testPackages = uniqueStrings(data.testPackages, 'affected test packages');
  const testCliPackages = uniqueStrings(data.testCliPackages, 'affected test:cli packages');
  for (const [label, selected] of [['test', testPackages], ['test:cli', testCliPackages]]) {
    if (selected.some((name) => !packages.includes(name))) throw new Error(`affected ${label} packages must be a subset of the affected package closure.`);
  }
  if (typeof data.selectionReason !== 'string') throw new Error('kb-devkit affected returned no selection reason.');
  return { packages, testPackages, testCliPackages, selectionReason: data.selectionReason };
}

export function createAffectedTestPlan({ sha, baseSha, changedPaths, selection, shardLimit = DEFAULT_MAX_SHARDS }) {
  if (!validSha(sha) || !validSha(baseSha) || sha === baseSha) throw new Error('Affected test plan requires distinct immutable 40-character tested and base SHAs.');
  if (!Array.isArray(changedPaths) || changedPaths.some((file) => typeof file !== 'string' || !file) || new Set(changedPaths).size !== changedPaths.length) {
    throw new Error('Changed-path manifest must be a unique string array.');
  }
  if (!Number.isSafeInteger(shardLimit) || shardLimit < 1 || shardLimit > 8) throw new Error('Affected PR test plan requires shardLimit between 1 and 8.');
  const selected = parseAffectedTestSelection(JSON.stringify({ ok: true, data: selection }));
  if (changedPaths.length === 0 && selected.packages.length > 0) {
    throw new Error('Affected selection returned packages for an empty diff; refusing inconsistent test scope.');
  }
  const deferredTestPackages = selected.testPackages.filter((name) => DEFERRED_TEST_PACKAGES.has(name));
  if (selected.testCliPackages.some((name) => deferredTestPackages.includes(name))) {
    throw new Error('A deferred unit-test package also has CLI tests; shard tasks must be separated before selecting it.');
  }
  const testPackages = selected.testPackages.filter((name) => !DEFERRED_TEST_PACKAGES.has(name));
  const packages = [...new Set([...testPackages, ...selected.testCliPackages])].sort();
  const count = Math.min(shardLimit, Math.max(1, packages.length));
  const shards = Array.from({ length: count }, (_, index) => ({ shard: index + 1, packages: [] }));
  const shardWeights = new Array(count).fill(0);
  const weighted = [...packages].sort((a, b) => {
    const diff = (PACKAGE_TEST_WEIGHTS.get(b) ?? DEFAULT_PACKAGE_TEST_WEIGHT)
      - (PACKAGE_TEST_WEIGHTS.get(a) ?? DEFAULT_PACKAGE_TEST_WEIGHT);
    if (diff !== 0) return diff;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  for (const name of weighted) {
    let bestIndex = 0;
    for (let i = 1; i < count; i += 1) {
      if (shardWeights[i] < shardWeights[bestIndex]) bestIndex = i;
    }
    shards[bestIndex].packages.push(name);
    shardWeights[bestIndex] += PACKAGE_TEST_WEIGHTS.get(name) ?? DEFAULT_PACKAGE_TEST_WEIGHT;
  }
  for (const shard of shards) shard.packages.sort();
  const union = shards.flatMap((shard) => shard.packages);
  if (union.length !== packages.length || new Set(union).size !== union.length || packages.some((name) => !union.includes(name))) {
    throw new Error('Affected test shard plan does not partition the selected package set exactly once.');
  }
  return {
    version: 2,
    sha,
    baseSha,
    changedPathCount: changedPaths.length,
    selectionReason: selected.selectionReason,
    selectedTestPackages: selected.testPackages,
    selectedTestCliPackages: selected.testCliPackages,
    testPackages,
    testCliPackages: selected.testCliPackages,
    deferredTestPackages,
    deferredTestReason: deferredTestPackages.length ? DEFERRED_TEST_PACKAGES.get(deferredTestPackages[0]) : null,
    packages,
    empty: packages.length === 0,
    shards,
  };
}

function validatePlannedTaskScope(plan) {
  const selectedTestPackages = uniqueStrings(plan.selectedTestPackages, 'selected unit test packages');
  const selectedTestCliPackages = uniqueStrings(plan.selectedTestCliPackages, 'selected test:cli packages');
  const deferredTestPackages = uniqueStrings(plan.deferredTestPackages, 'deferred unit test packages');
  const testPackages = uniqueStrings(plan.testPackages, 'planned unit test packages');
  const testCliPackages = uniqueStrings(plan.testCliPackages, 'planned test:cli packages');
  const expectedDeferred = selectedTestPackages.filter((name) => DEFERRED_TEST_PACKAGES.has(name));
  if (selectedTestCliPackages.some((name) => expectedDeferred.includes(name))) {
    throw new Error('A deferred unit-test package also has CLI tests; shard tasks must be separated before selecting it.');
  }
  if (JSON.stringify(deferredTestPackages) !== JSON.stringify(expectedDeferred)) {
    throw new Error('Affected test plan deferral scope does not match the selected test tasks.');
  }
  if (JSON.stringify(testPackages) !== JSON.stringify(selectedTestPackages.filter((name) => !DEFERRED_TEST_PACKAGES.has(name)))
      || JSON.stringify(testCliPackages) !== JSON.stringify(selectedTestCliPackages)) {
    throw new Error('Affected test plan planned test tasks differ from the selected task scope.');
  }
  const expectedReason = deferredTestPackages.length ? DEFERRED_TEST_PACKAGES.get(deferredTestPackages[0]) : null;
  if (plan.deferredTestReason !== expectedReason) {
    throw new Error('Affected test plan deferral reason is missing or inconsistent.');
  }
  return { testPackages, testCliPackages };
}

export function verifyAffectedTestArtifacts({ plan, shardResults }) {
  if (!plan || plan.version !== 2 || !validSha(plan.sha) || !validSha(plan.baseSha)) throw new Error('Affected test plan is malformed.');
  const { testPackages, testCliPackages } = validatePlannedTaskScope(plan);
  const packages = uniqueStrings(plan.packages, 'planned test package union');
  const expectedPackages = [...new Set([...testPackages, ...testCliPackages])].sort();
  if (JSON.stringify(packages) !== JSON.stringify(expectedPackages)) throw new Error('Affected test plan package union differs from its unit/CLI task selections.');
  if (!Array.isArray(plan.shards) || plan.shards.length < 1 || plan.shards.length > 8) throw new Error('Affected test plan must contain between one and eight shards.');
  const seenShards = new Set();
  const planned = [];
  for (const shard of plan.shards) {
    if (!Number.isSafeInteger(shard?.shard) || shard.shard < 1 || seenShards.has(shard.shard)) throw new Error('Affected test plan contains a missing or duplicate shard number.');
    seenShards.add(shard.shard);
    const shardPackages = uniqueStrings(shard.packages, `shard ${shard.shard} packages`);
    if (shardPackages.some((name) => !packages.includes(name))) throw new Error(`Shard ${shard.shard} contains an unselected package.`);
    planned.push(...shardPackages);
  }
  if (planned.length !== packages.length || new Set(planned).size !== planned.length || packages.some((name) => !planned.includes(name))) {
    throw new Error('Affected test shards do not cover the planned package union exactly once.');
  }
  if (plan.empty !== (packages.length === 0)) throw new Error('Affected test plan empty marker is inconsistent with its package selection.');
  if (!Array.isArray(shardResults)) throw new Error('Affected test shard results are missing.');
  if (shardResults.length !== plan.shards.length) throw new Error(`Expected ${plan.shards.length} shard result artifacts, found ${shardResults.length}.`);
  const resultByShard = new Map();
  for (const result of shardResults) {
    if (!result || !Number.isSafeInteger(result.shard) || resultByShard.has(result.shard)) throw new Error('Shard result artifacts contain a malformed or duplicate shard number.');
    resultByShard.set(result.shard, result);
  }
  for (const shard of plan.shards) {
    const result = resultByShard.get(shard.shard);
    if (!result) throw new Error(`Missing result artifact for shard ${shard.shard}.`);
    if (result.sha !== plan.sha || result.baseSha !== plan.baseSha) throw new Error(`Shard ${shard.shard} result SHA/base does not match the plan.`);
    if (JSON.stringify(uniqueStrings(result.packages, `shard ${shard.shard} result packages`)) !== JSON.stringify(shard.packages)) {
      throw new Error(`Shard ${shard.shard} result package list does not match the plan.`);
    }
    const expectedStatus = plan.empty ? 'no-tests' : 'success';
    if (result.status !== expectedStatus) throw new Error(`Shard ${shard.shard} status is ${result.status || 'missing'}, expected ${expectedStatus}.`);
  }
  return `Verified all ${plan.shards.length} shard result(s); ${packages.length} affected unit/CLI package(s) are covered exactly once.`;
}

function saveShardResult(plan, shard, status) {
  const resultPath = process.env.SHARD_RESULT_PATH;
  if (!resultPath) throw new Error('SHARD_RESULT_PATH is required to record shard completion.');
  writeFileSync(resultPath, `${JSON.stringify({ version: 1, sha: plan.sha, baseSha: plan.baseSha, shard: shard.shard, packages: shard.packages, status })}\n`);
}

export function verifyShardResult({ plan, shardNumber, resultEnvelope, exitCode }) {
  if (!plan || plan.version !== 2 || !validSha(plan.sha) || !validSha(plan.baseSha)) throw new Error('Affected test plan is malformed.');
  validatePlannedTaskScope(plan);
  const shard = plan.shards?.find((item) => item.shard === shardNumber);
  if (!shard || !Array.isArray(shard.packages) || new Set(shard.packages).size !== shard.packages.length) throw new Error(`Shard ${shardNumber} is missing or malformed in the plan.`);
  if (plan.empty) {
    if (plan.packages.length !== 0 || plan.testPackages.length !== 0 || plan.testCliPackages.length !== 0 || shard.packages.length !== 0) throw new Error('Empty test plan contains selected packages.');
    return 'No affected unit or CLI test tasks were selected by the validated diff.';
  }
  if (shard.packages.length === 0) throw new Error(`Shard ${shardNumber} has no packages.`);
  if (exitCode !== 0) throw new Error(`kb-devkit test shard exited with status ${exitCode}.`);
  if (!resultEnvelope || resultEnvelope.ok !== true || !resultEnvelope.data || !Array.isArray(resultEnvelope.data.results) || !resultEnvelope.data.summary) throw new Error('kb-devkit test shard returned malformed JSON results.');
  const summary = resultEnvelope.data.summary;
  if (!Number.isSafeInteger(summary.scheduled) || summary.scheduled < 1) throw new Error(`Shard ${shardNumber} scheduled no tasks.`);
  if (summary.failed !== 0 || summary.blocked !== 0) throw new Error(`Shard ${shardNumber} reports failed or blocked tasks.`);
  const testExpected = plan.testPackages.filter((name) => shard.packages.includes(name));
  const cliExpected = plan.testCliPackages.filter((name) => shard.packages.includes(name));
  const testActual = new Set(resultEnvelope.data.results.filter((item) => item?.Task === 'test' && item.OK === true).map((item) => item.Package));
  const cliActual = new Set(resultEnvelope.data.results.filter((item) => item?.Task === 'test:cli' && item.OK === true).map((item) => item.Package));
  for (const name of testExpected) if (!testActual.has(name)) throw new Error(`Shard ${shardNumber} omitted successful test task for ${name}.`);
  for (const name of cliExpected) if (!cliActual.has(name)) throw new Error(`Shard ${shardNumber} omitted successful test:cli task for ${name}.`);
  return `Shard ${shardNumber}: verified ${testExpected.length} unit and ${cliExpected.length} CLI package task(s).`;
}

function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'plan') {
    const [selectionPath, changedPath, sourcePath, outputPath] = args;
    if (!selectionPath || !changedPath || !sourcePath || !outputPath || !process.env.GITHUB_OUTPUT) throw new Error('Usage: affected-test-shards.mjs plan <selection-json> <changed-paths-json> <source-json> <plan-json> with GITHUB_OUTPUT.');
    const selection = parseAffectedTestSelection(readFileSync(selectionPath, 'utf8'));
    const changedPaths = JSON.parse(readFileSync(changedPath, 'utf8'));
    const source = JSON.parse(readFileSync(sourcePath, 'utf8'));
    if (!validSha(source.sha) || !validSha(source.base) || source.sha !== process.env.GITHUB_SHA || source.base !== process.env.EXPECTED_BASE_SHA) throw new Error('Affected test plan source SHA/base does not match the verified workflow source.');
    const plan = createAffectedTestPlan({ sha: source.sha, baseSha: source.base, changedPaths, selection });
    writeFileSync(outputPath, `${JSON.stringify(plan)}\n`);
    const matrix = { include: plan.shards.map((shard) => ({ shard: shard.shard, packages: shard.packages, empty: plan.empty })) };
    appendFileSync(process.env.GITHUB_OUTPUT, `test_matrix=${JSON.stringify(matrix)}\nselected_test_packages=${plan.packages.length}\n`);
    const deferred = plan.deferredTestPackages.length
      ? ` Deferred full suites: ${plan.deferredTestPackages.join(', ')} (${plan.deferredTestReason})`
      : '';
    process.stdout.write(`Planned ${plan.shards.length} shard(s) across ${plan.packages.length} affected unit/CLI package(s).${deferred}\n`);
    return;
  }
  if (mode === 'run') {
    const [planPath] = args;
    const plan = JSON.parse(readFileSync(planPath, 'utf8'));
    if (process.env.GITHUB_SHA !== plan.sha || process.env.EXPECTED_BASE_SHA !== plan.baseSha) throw new Error('Shard checkout SHA/base differs from the planned affected source.');
    const shardNumber = Number(process.env.SHARD_NUMBER);
    const shard = plan.shards?.find((item) => item.shard === shardNumber);
    if (!shard) throw new Error(`Shard ${shardNumber} is absent from the plan.`);
    if (plan.empty) {
      process.stdout.write(verifyShardResult({ plan, shardNumber, exitCode: 0 }));
      saveShardResult(plan, shard, 'no-tests');
      return;
    }
    if (!Array.isArray(shard.packages) || shard.packages.length === 0) throw new Error(`Shard ${shardNumber} has no selected packages.`);
    buildTestPrerequisites(shard.packages);
    const execution = spawnSync('./tools/kb-devkit/kb-devkit', ['run', 'test', 'test:cli', '--packages', shard.packages.join(','), '--concurrency', '2', '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (execution.error) throw execution.error;
    let envelope;
    try { envelope = JSON.parse(execution.stdout); } catch (error) { throw new Error(`kb-devkit test shard returned invalid JSON: ${error.message}\n${execution.stderr}`); }
    process.stdout.write(`${execution.stdout}\n`);
    process.stdout.write(`${verifyShardResult({ plan, shardNumber, resultEnvelope: envelope, exitCode: execution.status })}\n`);
    saveShardResult(plan, shard, 'success');
    if (execution.status !== 0) process.exitCode = execution.status || 1;
    return;
  }
  if (mode === 'verify') {
    const [planPath, resultsDir] = args;
    if (!planPath || !resultsDir) throw new Error('Usage: affected-test-shards.mjs verify <plan-json> <shard-results-directory>.');
    const shardResults = readdirSync(resultsDir).filter((name) => name.endsWith('.json')).map((name) => JSON.parse(readFileSync(path.join(resultsDir, name), 'utf8')));
    process.stdout.write(`${verifyAffectedTestArtifacts({ plan: JSON.parse(readFileSync(planPath, 'utf8')), shardResults })}\n`);
    return;
  }
  throw new Error('Use mode "plan" or "run".');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
