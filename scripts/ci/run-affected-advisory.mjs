#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAffectedTestPlan } from './affected-test-shards.mjs';

const uniqueStrings = (value, label) => {
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || entry.length === 0) || new Set(value).size !== value.length) {
    throw new Error(`${label} must be a unique string array.`);
  }
  return value;
};

export function deriveAdvisoryScope({ source, selectionEnvelope, testPlan, changedPaths, sha, baseSha }) {
  if (!/^[a-f0-9]{40}$/.test(sha ?? '') || !/^[a-f0-9]{40}$/.test(baseSha ?? '') || sha === baseSha) throw new Error('advisory source requires distinct immutable SHA and base');
  if (source?.sha !== sha || source?.base !== baseSha || testPlan?.sha !== sha || testPlan?.baseSha !== baseSha) throw new Error('advisory plan SHA/base differs from the checked source');
  if (selectionEnvelope?.ok !== true || !selectionEnvelope.data || typeof selectionEnvelope.data !== 'object') throw new Error('affected selection is malformed');
  const selection = selectionEnvelope.data;
  const packages = uniqueStrings(selection.packages, 'affected packages');
  const typeCheckPackages = uniqueStrings(selection.taskPackages?.['type-check'], 'affected type-check packages');
  if (typeCheckPackages.some(name => !packages.includes(name))) throw new Error('type-check selection contains a package outside the affected closure');
  const canonicalPlan = createAffectedTestPlan({
    sha, baseSha, changedPaths,
    selection: {
      packages,
      testPackages: uniqueStrings(selection.testPackages, 'affected test packages'),
      testCliPackages: uniqueStrings(selection.testCliPackages, 'affected test:cli packages'),
      selectionReason: selection.selectionReason,
    },
  });
  if (JSON.stringify(canonicalPlan) !== JSON.stringify(testPlan)) throw new Error('advisory test shard plan differs from the canonical affected planner');
  return { typeCheckPackages, testShards: canonicalPlan.shards, testPlan: canonicalPlan };
}

const ADVISORY_LANES = ['a', 'b', 'c'];

export function partitionAdvisoryShards(shards) {
  if (!Array.isArray(shards) || shards.length < 1 || shards.length > 4) throw new Error('advisory test plan must contain one to four exact shards');
  const numbers = shards.map(shard => shard?.shard);
  if (numbers.some((number, index) => number !== index + 1)) throw new Error('advisory test shard numbers must be contiguous and canonical');
  const laneCount = Math.min(shards.length, ADVISORY_LANES.length);
  const partitioned = { a: [], b: [], c: [] };
  for (const shard of shards) {
    partitioned[ADVISORY_LANES[(shard.shard - 1) % laneCount]].push(shard);
  }
  return partitioned;
}

export function partitionAdvisoryWork(typeCheckPackages, shards) {
  const packages = uniqueStrings(typeCheckPackages, 'affected type-check packages');
  const testLanes = partitionAdvisoryShards(shards);
  const laneNames = ADVISORY_LANES.slice(0, Math.min(shards.length, ADVISORY_LANES.length));
  const lanes = Object.fromEntries(laneNames.map(lane => [lane, {
    typeCheckPackages: [],
    testShards: testLanes[lane],
  }]));
  for (const [index, packageName] of packages.entries()) {
    lanes[laneNames[index % laneNames.length]].typeCheckPackages.push(packageName);
  }
  const assigned = laneNames.flatMap(lane => lanes[lane].typeCheckPackages);
  if (assigned.length !== packages.length || new Set(assigned).size !== packages.length || packages.some(name => !assigned.includes(name))) {
    throw new Error('advisory type-check lanes do not cover the affected package scope exactly once');
  }
  return lanes;
}

function planLanes(selectionPath, planPath) {
  if (!selectionPath || !planPath || !process.env.GITHUB_OUTPUT) throw new Error('Usage: run-affected-advisory.mjs plan-lanes <selection-json> <test-plan-json> with GITHUB_OUTPUT and exact source metadata.');
  const planDir = path.dirname(planPath);
  const scope = deriveAdvisoryScope({
    source: JSON.parse(readFileSync(path.join(planDir, 'e2e-source.json'), 'utf8')),
    selectionEnvelope: JSON.parse(readFileSync(selectionPath, 'utf8')),
    testPlan: JSON.parse(readFileSync(planPath, 'utf8')),
    changedPaths: JSON.parse(readFileSync(path.join(planDir, 'affected-changed-paths.json'), 'utf8')),
    sha: process.env.GITHUB_SHA,
    baseSha: process.env.EXPECTED_BASE_SHA,
  });
  const lanes = partitionAdvisoryWork(scope.typeCheckPackages, scope.testShards);
  const include = Object.keys(lanes).filter(lane => lanes[lane].testShards.length > 0).map(lane => ({ lane }));
  if (include.length === 0) throw new Error('advisory lane matrix is empty');
  writeFileSync(process.env.GITHUB_OUTPUT, `checks_matrix=${JSON.stringify({ include })}\n`, { flag: 'a' });
  process.stdout.write(`Planned ${include.length} advisory consumer(s); type-check packages are split exactly across available lanes.\n`);
}

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { stdio: 'inherit', env });
  if (result.error) return result.error.message;
  return result.status === 0 ? null : `${command} ${args.join(' ')} exited ${result.status ?? 'without a status'}`;
}

function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'plan-lanes') {
    planLanes(args[0], args[1]);
    return;
  }
  const selectionPath = process.env.AFFECTED_SELECTION;
  const planPath = process.env.TEST_PLAN;
  const resultDir = process.env.ADVISORY_RESULT_DIR;
  const sha = process.env.GITHUB_SHA;
  const baseSha = process.env.EXPECTED_BASE_SHA;
  if (!selectionPath || !planPath || !resultDir || !sha || !baseSha) throw new Error('AFFECTED_SELECTION, TEST_PLAN, GITHUB_SHA, EXPECTED_BASE_SHA and ADVISORY_RESULT_DIR are required');
  const planDir = path.dirname(planPath);
  const scope = deriveAdvisoryScope({
    source: JSON.parse(readFileSync(path.join(planDir, 'e2e-source.json'), 'utf8')),
    selectionEnvelope: JSON.parse(readFileSync(selectionPath, 'utf8')),
    testPlan: JSON.parse(readFileSync(planPath, 'utf8')),
    changedPaths: JSON.parse(readFileSync(path.join(planDir, 'affected-changed-paths.json'), 'utf8')),
    sha, baseSha,
  });
  mkdirSync(resultDir, { recursive: true });
  const failures = [];
  const lanes = partitionAdvisoryWork(scope.typeCheckPackages, scope.testShards);
  const lane = process.env.ADVISORY_LANE;
  if (!ADVISORY_LANES.includes(lane) || !lanes[lane]) throw new Error('ADVISORY_LANE is absent from the exact affected lane plan');
  const lanePlan = lanes[lane];
  if (lanePlan.typeCheckPackages.length) {
    const failure = run('./tools/kb-devkit/kb-devkit', ['run', 'type-check', '--packages', lanePlan.typeCheckPackages.join(',')]);
    if (failure) failures.push(`type-check: ${failure}`);
  } else {
    process.stdout.write('No affected type-check task packages selected.\n');
  }
  for (const shard of lanePlan.testShards) {
    const resultPath = path.join(resultDir, `shard-${shard.shard}.json`);
    const env = { ...process.env, SHARD_NUMBER: String(shard.shard), SHARD_RESULT_PATH: resultPath };
    const failure = run(process.execPath, ['scripts/ci/affected-test-shards.mjs', 'run', planPath], env);
    if (failure) failures.push(`test shard ${shard.shard}: ${failure}`);
  }
  if (failures.length) {
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, `\n## Advisory affected checks\n${failures.map(item => `- FAIL: ${item}`).join('\n')}\n`, { flag: 'a' });
    throw new Error(failures.join('\n'));
  }
  const summary = `Advisory lane ${lane}: type-check ${lanePlan.typeCheckPackages.length} exact package(s); unit/CLI ${lanePlan.testShards.length} exact shard(s), ${lanePlan.testShards.reduce((count, shard) => count + shard.packages.length, 0)} package(s).`;
  process.stdout.write(`${summary}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${summary}\n`, { flag: 'a' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
