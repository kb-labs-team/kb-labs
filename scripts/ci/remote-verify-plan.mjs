#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const selectionCommand = 'node scripts/ci/resolve-remote-selection.mjs "$VERIFICATION_PROFILE" "$RUNNER_TEMP/affected-packages.json" ./tools/kb-devkit/kb-devkit';

export function parseAffectedPackages(output) {
  let envelope;
  try {
    envelope = JSON.parse(output);
  } catch (error) {
    throw new Error(`Remote package selection was not valid JSON (${error.message}). Rerun the prepare selector: ${selectionCommand}.`);
  }
  const packages = envelope?.data?.packages;
  if (envelope?.ok !== true || !Array.isArray(packages) || packages.some((name) => typeof name !== 'string' || !name)) {
    throw new Error(`Remote package selection did not return a successful package list. Rerun the prepare selector: ${selectionCommand}.`);
  }
  if (new Set(packages).size !== packages.length) throw new Error(`kb-devkit returned a duplicate package name. Rerun the prepare selector: ${selectionCommand}.`);
  return packages;
}

export function parseAffectedSelection(output, profileName) {
  const packages = parseAffectedPackages(output);
  const envelope = JSON.parse(output);
  const buildPackages = envelope?.data?.buildPackages;
  const unitTestPackages = envelope?.data?.unitTestPackages;
  const internalToolPackages = envelope?.data?.internalToolPackages;
  const skippedManualTasks = envelope?.data?.skippedManualTasks ?? [];
  const changedPathCount = envelope?.data?.changedPathCount;
  if (!Number.isSafeInteger(changedPathCount) || changedPathCount < 0) throw new Error(`kb-devkit affected selection is missing its changed-path count. Rerun the prepare selector: ${selectionCommand}.`);
  if (!Array.isArray(internalToolPackages) || internalToolPackages.some((name) => typeof name !== 'string' || !name) || new Set(internalToolPackages).size !== internalToolPackages.length || internalToolPackages.some((name) => !packages.includes(name))) {
    throw new Error(`kb-devkit affected selection returned an invalid internal-tool package list. Rerun the prepare selector: ${selectionCommand}.`);
  }
  if (!Array.isArray(unitTestPackages) || unitTestPackages.some((name) => typeof name !== 'string' || !name) || new Set(unitTestPackages).size !== unitTestPackages.length || unitTestPackages.some((name) => !packages.includes(name))) {
    throw new Error(`kb-devkit affected selection returned an invalid test task package list. Rerun the prepare selector: ${selectionCommand}.`);
  }
  if (!Array.isArray(buildPackages) || buildPackages.some((name) => typeof name !== 'string' || !name) || new Set(buildPackages).size !== buildPackages.length || buildPackages.some((name) => !packages.includes(name))) {
    throw new Error(`kb-devkit affected selection returned an invalid build task package list. Rerun the prepare selector: ${selectionCommand}.`);
  }
  if (!Array.isArray(skippedManualTasks) || skippedManualTasks.some((task) => !task || typeof task.package !== 'string' || !task.package || typeof task.task !== 'string' || !task.task || typeof task.reason !== 'string' || !task.reason || !packages.includes(task.package))) {
    throw new Error(`kb-devkit affected selection returned an invalid skipped-manual task report. Rerun the prepare selector: ${selectionCommand}.`);
  }
  if (packages.length === 0 && profileName === 'stream' && changedPathCount > 0) {
    throw new Error(`KB_REMOTE_EMPTY_SELECTION: ${profileName} resolved ${changedPathCount} changed path(s) to zero workspace packages. Check the base-ref input and registry, then rerun the prepare selector: ${selectionCommand}.`);
  }
  const selectionReason = envelope?.data?.selectionReason ?? '';
  if (typeof selectionReason !== 'string') throw new Error(`kb-devkit affected selection returned an invalid selection reason. Rerun the prepare selector: ${selectionCommand}.`);
  if (profileName === 'candidate' && packages.length === 0) {
    throw new Error(`KB_REMOTE_EMPTY_SELECTION: candidate resolved ${changedPathCount} changed path(s) to zero workspace packages. Check the base-ref input and registry, then rerun the prepare selector: ${selectionCommand}.`);
  }
  const internalSet = new Set(internalToolPackages);
  const isProductSite = (name) => profileName === 'candidate' && /^@kb-labs\/(?:web-site|web-og|docs-site)(?:-|$)/.test(name);
  const keepCandidate = (name) => !internalSet.has(name) && !isProductSite(name);
  return {
    packages: profileName === 'candidate' ? packages.filter(keepCandidate) : packages,
    buildPackages: profileName === 'candidate' ? buildPackages.filter(keepCandidate) : buildPackages,
    unitTestPackages: profileName === 'candidate' ? unitTestPackages.filter(keepCandidate) : unitTestPackages,
    internalToolPackages: profileName === 'candidate' ? internalToolPackages : [],
    skippedManualTasks,
    changedPathCount,
    selectionReason,
  };
}

const HEAVY_TEST_WEIGHTS = new Map([
  ['github.com/kb-labs/kb-journey', 20],
  ['kb-journey', 20],
  ['github.com/kb-labs/clikit', 12],
  ['github.com/kb-labs/create', 12],
  ['kb-create', 12],
  ['@kb-labs/e2e-platform', 10],
  ['@kb-labs/gateway-app', 10],
  ['@kb-labs/studio-ui-kit', 9],
  ['@kb-labs/host-app', 8],
  ['@kb-labs/cli-bin', 8],
  ['@kb-labs/agents', 8],
  ['@kb-labs/studio-app', 8],
  ['@kb-labs/release', 8],
  ['@kb-labs/marketplace-npm', 6],
  ['@kb-labs/mind-engine', 6],
  ['@kb-labs/workflow-engine', 6],
  ['@kb-labs/workflow-daemon', 6],
  ['@kb-labs/rest-api-app', 5],
  ['@kb-labs/core-state-daemon', 5],
]);

function packageWeight(name) {
  if (HEAVY_TEST_WEIGHTS.has(name)) return HEAVY_TEST_WEIGHTS.get(name);
  if (/^(?:github\.com\/kb-labs\/|kb-)/.test(name)) return 5;
  if (/^@kb-labs\/(?:studio|workflow|marketplace)-/.test(name)) return 2;
  return 1;
}

export function createTestMatrix(packagesOrSelection, independentStages, buildDependentStages, packageTestStage, shardLimit) {
  const selection = Array.isArray(packagesOrSelection)
    ? { packages: packagesOrSelection, unitTestPackages: packagesOrSelection, internalToolPackages: [], skippedManualTasks: [] }
    : packagesOrSelection;
  const packages = selection.packages;
  const unitTestPackages = selection.unitTestPackages;
  if (!Number.isSafeInteger(shardLimit) || shardLimit < 1) throw new Error('Verification profile maxParallel must be a positive integer.');
  if (new Set(packages).size !== packages.length) throw new Error('Affected package selection contains a duplicate package.');
  if (!Array.isArray(unitTestPackages) || unitTestPackages.some((name) => !packages.includes(name)) || new Set(unitTestPackages).size !== unitTestPackages.length) {
    throw new Error('Remote test plan requires a valid unitTestPackages subset resolved from registered package test tasks.');
  }
  const testStages = [...independentStages, ...buildDependentStages];
  if (new Set(testStages).size !== testStages.length) throw new Error('Verification profile contains a duplicate test stage.');
  const shardCount = Math.min(unitTestPackages.length, shardLimit);
  const packageShards = Array.from({ length: shardCount }, (_, index) => ({
    stage: packageTestStage,
    shard: index + 1,
    packages: [],
  }));
  const shardLoads = new Array(shardCount).fill(0);
  const weighted = [...unitTestPackages].sort((a, b) => packageWeight(b) - packageWeight(a) || a.localeCompare(b));
  for (const packageName of weighted) {
    let minIndex = 0;
    for (let i = 1; i < shardCount; i += 1) {
      if (shardLoads[i] < shardLoads[minIndex]) minIndex = i;
    }
    packageShards[minIndex].packages.push(packageName);
    shardLoads[minIndex] += packageWeight(packageName);
  }
  for (const shard of packageShards) shard.packages.sort();
  const independent = { include: independentStages.map((stage) => ({ stage })) };
  const dependent = { include: [...buildDependentStages.map((stage) => ({ stage })), ...packageShards] };
  const internalShardCount = Math.min(selection.internalToolPackages.length, shardLimit);
  const internalTool = {
    include: Array.from({ length: internalShardCount }, (_, index) => ({ stage: 'internal-tool-tests', shard: index + 1, packages: [] })),
  };
  selection.internalToolPackages.forEach((packageName, index) => internalTool.include[index % internalShardCount].packages.push(packageName));
  return {
    independent,
    dependent,
    include: [...independent.include, ...dependent.include],
    internalTool,
  };
}

function main() {
  const [profileName, affectedPath, planPath, outputPath] = process.argv.slice(2);
  if (!profileName || !affectedPath || !planPath || !outputPath) throw new Error('Usage: node scripts/ci/remote-verify-plan.mjs <stream|candidate> <affected-json> <plan-json> <github-output>');
  const { packages, buildPackages, unitTestPackages, internalToolPackages, skippedManualTasks, changedPathCount, selectionReason } = parseAffectedSelection(readFileSync(affectedPath, 'utf8'), profileName);
  const profile = JSON.parse(readFileSync(new URL('./verification-profile.json', import.meta.url), 'utf8'));
  const independentStages = profile.independentTestStages[profileName];
  const buildDependentStages = profile.buildDependentTestStages[profileName];
  if (!independentStages || !buildDependentStages) throw new Error(`Unknown verification profile ${profileName}; use stream or candidate.`);
  const matrix = createTestMatrix({ packages, unitTestPackages, internalToolPackages }, independentStages, buildDependentStages, profile.packageTestStage, profile.maxParallel);
  writeFileSync(planPath, `${JSON.stringify(matrix)}\n`);
  const selection = JSON.parse(readFileSync(affectedPath, 'utf8')).data;
  appendFileSync(outputPath, `test_matrix=${JSON.stringify({ include: matrix.include })}\nindependent_matrix=${JSON.stringify(matrix.independent)}\nbuild_dependent_matrix=${JSON.stringify(matrix.dependent)}\ninternal_tool_matrix=${JSON.stringify(matrix.internalTool)}\ninternal_tool_packages=${internalToolPackages.join(',')}\nskipped_manual_tasks=${JSON.stringify(skippedManualTasks)}\nbuild_stage=${profile.buildStage}\npackages=${packages.join(',')}\nselected_packages=${JSON.stringify(packages)}\nselected_package_count=${packages.length}\nbuild_packages=${buildPackages.join(',')}\nbuild_package_count=${buildPackages.length}\nunit_test_packages=${unitTestPackages.join(',')}\nunit_test_package_count=${unitTestPackages.length}\nselection_mode=${selection.mode ?? 'full'}\nselection_base_sha=${selection.baseSha ?? ''}\nselection_reason=${selectionReason}\nmax_parallel=${profile.maxParallel}\nshard_timeout_minutes=${profile.shardTimeoutMinutes}\n`);
  process.stdout.write(`Planned ${matrix.include.length} test shard(s) from ${unitTestPackages.length} packages with a registered test task; ${skippedManualTasks.length} manual-only task(s) reported skipped.\n`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
