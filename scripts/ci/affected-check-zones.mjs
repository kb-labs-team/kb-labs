import { appendFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAffectedTestPlan } from './affected-test-shards.mjs';

const TASKS = ['build', 'lint', 'type-check', 'test', 'test:cli'];
const validSha = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const strings = (value, label) => {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0) || new Set(value).size !== value.length) {
    throw new Error(`${label} must be a unique string array.`);
  }
  return value;
};

function zoneForPath(path, zones) {
  return zones.find((zone) => zone.id !== 'unclassified' && zone.paths.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)))?.id ?? 'unclassified';
}

function checkSelection(selection) {
  if (!selection || typeof selection !== 'object') throw new Error('Affected selection is missing.');
  const packages = strings(selection.packages, 'affected packages');
  if (typeof selection.selectionReason !== 'string') throw new Error('Affected selection has no selection reason.');
  const metadata = selection.packageMetadata;
  if (!Array.isArray(metadata) || metadata.length !== packages.length) throw new Error('Affected package metadata must exactly match affected packages.');
  const metadataByName = new Map();
  for (const item of metadata) {
    if (!item || typeof item.name !== 'string' || typeof item.path !== 'string' || !item.path || typeof item.category !== 'string' || typeof item.releaseLane !== 'string' || metadataByName.has(item.name)) {
      throw new Error('Affected package metadata is malformed or duplicated.');
    }
    metadataByName.set(item.name, item);
  }
  if (packages.some((name) => !metadataByName.has(name)) || [...metadataByName.keys()].some((name) => !packages.includes(name))) {
    throw new Error('Affected package metadata must match packages exactly.');
  }
  if (!selection.taskPackages || !selection.taskDependencies) throw new Error('Affected task scopes and dependencies are required.');
  if (!Array.isArray(selection.ciZones)) throw new Error('Configured CI zones are missing from the affected selection.');
  const zoneIds = selection.ciZones.map((zone) => zone?.id);
  if (!zoneIds.length || zoneIds.some((id) => typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id)) || new Set(zoneIds).size !== zoneIds.length || !zoneIds.includes('unclassified')) {
    throw new Error('Configured CI zones must have unique valid IDs and include the reserved unclassified zone.');
  }
  for (const zone of selection.ciZones) {
    if (typeof zone.label !== 'string' || !zone.label || !Array.isArray(zone.paths) || (zone.id !== 'unclassified' && !zone.paths.length) || zone.paths.some((prefix) => typeof prefix !== 'string' || !prefix)) throw new Error(`Configured CI zone ${zone.id} is malformed.`);
  }
  const taskPackages = {};
  const taskDependencies = {};
  if (!Array.isArray(selection.skippedManualTasks ?? [])) throw new Error('Manual task scopes are malformed.');
  const manualTaskScopes = selection.skippedManualTasks ?? [];
  const manualKeys = new Set();
  for (const item of manualTaskScopes) {
    if (!item || !packages.includes(item.package) || !TASKS.includes(item.task) || typeof item.reason !== 'string' || !item.reason) throw new Error('Manual task scope is malformed or outside the affected package closure.');
    const key = `${item.task}\0${item.package}`;
    if (manualKeys.has(key)) throw new Error('Manual task scope contains a duplicate package/task pair.');
    manualKeys.add(key);
  }
  for (const task of TASKS) {
    const names = strings(selection.taskPackages[task], `${task} task scope`);
    if (names.some((name) => !packages.includes(name))) throw new Error(`${task} task scope must be a subset of affected packages.`);
    const dependencies = selection.taskDependencies[task];
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) throw new Error(`${task} task dependencies are malformed.`);
    const manualNames = manualTaskScopes.filter((item) => item.task === task).map((item) => item.package);
    const dependencyNames = [...names, ...manualNames];
    if (Object.keys(dependencies).some((name) => !dependencyNames.includes(name))) throw new Error(`${task} task dependencies contain a package outside its task scope.`);
    for (const name of dependencyNames) if (!Array.isArray(dependencies[name]) || dependencies[name].some((dep) => typeof dep !== 'string' || !dep)) throw new Error(`${task} dependency list is missing or malformed for ${name}.`);
    taskPackages[task] = names;
    taskDependencies[task] = dependencies;
  }
  return { packages, metadataByName, taskPackages, taskDependencies, manualTaskScopes, zones: selection.ciZones };
}

export function createAffectedCheckZonePlan({ sha, baseSha, changedPaths, selection, testShards, fullExecution = true }) {
  if (!validSha(sha) || !validSha(baseSha) || sha === baseSha) throw new Error('Affected zone plan requires distinct immutable tested and base SHAs.');
  const changed = strings(changedPaths, 'changed paths');
  const selected = checkSelection(selection);
  if (changed.length === 0 && selected.packages.length > 0) throw new Error('Affected zone plan selected packages for an empty diff.');
  const taskPlan = createAffectedTestPlan({
    sha, baseSha, changedPaths: changed, selection: {
      packages: selected.packages, testPackages: selected.taskPackages.test,
      testCliPackages: selected.taskPackages['test:cli'], selectionReason: selection.selectionReason,
    },
  });
  const expectedShards = taskPlan.shards.map(({ shard, packages }) => ({ shard, packages }));
  if (testShards !== undefined && JSON.stringify(testShards) !== JSON.stringify(expectedShards)) throw new Error('Affected test shard coverage differs from the canonical test planner.');
  testShards = expectedShards;
  if (!Array.isArray(testShards)) throw new Error('Affected test shard plan is malformed.');
  const testTasks = [...selected.taskPackages.test, ...selected.taskPackages['test:cli']];
  const testTaskSet = new Set(testTasks);
  const shardByPackage = {};
  for (const shard of testShards) {
    if (!Number.isSafeInteger(shard?.shard) || shard.shard < 1 || !Array.isArray(shard.packages)) throw new Error('Affected test shard plan contains a malformed shard.');
    for (const name of strings(shard.packages, `shard ${shard.shard} packages`)) {
      if (!testTaskSet.has(name) || shardByPackage[name] !== undefined) throw new Error('Affected test shard coverage contains an unknown or duplicate package.');
      shardByPackage[name] = shard.shard;
    }
  }
  const deferred = new Set(taskPlan.deferredTestPackages);
  if ([...deferred].some((name) => !selected.taskPackages.test.includes(name))) throw new Error('Deferred test package is outside selected unit test scope.');
  const expectedShardPackages = [...new Set(testTasks.filter((name) => !deferred.has(name)))];
  if (testShards.length && (Object.keys(shardByPackage).length !== expectedShardPackages.length || expectedShardPackages.some((name) => shardByPackage[name] === undefined))) {
    throw new Error('Affected test shard coverage does not match selected non-deferred test tasks.');
  }
  if (!testShards.length && expectedShardPackages.length) throw new Error('Affected test shard coverage is missing.');

  const zones = selected.zones.map(({ id, label, paths }) => ({
    id, label, paths, packages: [], changedPaths: [], tasks: Object.fromEntries(TASKS.map((task) => [task, []])), manualTasks: [],
    dependencies: Object.fromEntries(TASKS.map((task) => [task, {}])), testShardByPackage: {},
  }));
  const byId = new Map(zones.map((zone) => [zone.id, zone]));
  for (const name of selected.packages) {
    const item = selected.metadataByName.get(name);
    const zone = byId.get(zoneForPath(item.path, selected.zones));
    zone.packages.push(name);
    for (const task of TASKS) {
      if (selected.taskPackages[task].includes(name)) {
        zone.tasks[task].push(name);
        zone.dependencies[task][name] = selected.taskDependencies[task][name];
      }
    }
    if (shardByPackage[name] !== undefined) zone.testShardByPackage[name] = shardByPackage[name];
  }
  for (const path of changed) byId.get(zoneForPath(path, selected.zones)).changedPaths.push(path);
  for (const item of selected.manualTaskScopes) {
    const zone = byId.get(zoneForPath(selected.metadataByName.get(item.package).path, selected.zones));
    zone.manualTasks.push(item);
    zone.dependencies[item.task][item.package] = selected.taskDependencies[item.task][item.package];
  }
  for (const zone of zones) {
    zone.packages.sort();
    zone.changedPaths.sort();
    for (const task of TASKS) zone.tasks[task].sort();
    zone.manualTasks.sort((a, b) => a.task.localeCompare(b.task) || a.package.localeCompare(b.package));
  }
  const globalFallback = selection.selectionReason.startsWith('full:');
  if (globalFallback && changed.some((path) => zoneForPath(path, selected.zones) !== 'unclassified')) {
    // Keep ownership-based changed paths visible while retaining the engine's full workspace closure.
  }
  const qualityMatrix = zones.filter((zone) => zone.tasks.lint.length > 0 || zone.tasks['type-check'].length > 0)
    .map((zone) => ({
      zone: zone.id, packages: zone.packages,
      lintPackages: zone.tasks.lint,
      typeCheckPackages: zone.tasks['type-check'],
    }));
  if (qualityMatrix.length === 0) qualityMatrix.push({ zone: 'unclassified', packages: [], empty: true });
  const lintMatrix = zones.filter((zone) => zone.tasks.lint.length > 0)
    .map((zone) => ({ zone: zone.id, packages: zone.packages, lintPackages: zone.tasks.lint, typeCheckPackages: [] }));
  if (lintMatrix.length === 0) lintMatrix.push({ zone: 'unclassified', packages: [], lintPackages: [], typeCheckPackages: [], empty: true });
  for (const zone of zones) {
    zone.deferredTasks = taskPlan.deferredTestPackages.filter((name) => zone.tasks.test.includes(name)).map((name) => ({
      package: name, task: 'test', reason: taskPlan.deferredTestReason,
    }));
  }
  return {
    version: 1, sha, baseSha, fullExecution: Boolean(fullExecution), changedPathCount: changed.length, changedPaths: changed, globalFallback,
    deferredTestPackages: taskPlan.deferredTestPackages, deferredTestReason: taskPlan.deferredTestReason,
    unclassifiedFallback: zones.find((zone) => zone.id === 'unclassified').packages.length > 0 || changed.some((path) => zoneForPath(path, selected.zones) === 'unclassified'),
    taskNames: TASKS, zones, lintMatrix, qualityMatrix,
  };
}

export function verifyAffectedCheckZonePlan(plan, selection) {
  const checked = checkSelection(selection);
  if (!plan || plan.version !== 1 || !validSha(plan.sha) || !validSha(plan.baseSha) || plan.sha === plan.baseSha) throw new Error('Affected zone plan source is malformed.');
  if (!Array.isArray(plan.changedPaths) || plan.changedPathCount !== plan.changedPaths.length || plan.changedPaths.some((file) => typeof file !== 'string' || !file) || new Set(plan.changedPaths).size !== plan.changedPaths.length) throw new Error('Changed-path coverage is malformed.');
  if (!Array.isArray(plan.zones) || plan.zones.length !== checked.zones.length || plan.zones.map((zone) => zone.id).join(',') !== checked.zones.map((zone) => zone.id).join(',')) throw new Error('Zone coverage must include every configured zone exactly once.');
  const allPackages = plan.zones.flatMap((zone) => zone.packages);
  if (allPackages.length !== checked.packages.length || new Set(allPackages).size !== allPackages.length || checked.packages.some((name) => !allPackages.includes(name))) throw new Error('Zone coverage does not match affected packages.');
  for (const zone of plan.zones) {
    for (const name of zone.packages) {
      const metadata = checked.metadataByName.get(name);
      if (zoneForPath(metadata.path, checked.zones) !== zone.id) throw new Error(`Package ${name} is assigned to the wrong configured zone.`);
    }
  }
  const allChangedPaths = plan.zones.flatMap((zone) => zone.changedPaths);
  if (allChangedPaths.length !== plan.changedPaths.length || new Set(allChangedPaths).size !== allChangedPaths.length || plan.changedPaths.some((file) => !allChangedPaths.includes(file))) throw new Error('Zone changed-path coverage does not match the source diff.');
  for (const zone of plan.zones) for (const file of zone.changedPaths) if (zoneForPath(file, checked.zones) !== zone.id) throw new Error(`Changed path ${file} is assigned to the wrong configured zone.`);
  for (const task of TASKS) {
    const allTaskPackages = plan.zones.flatMap((zone) => zone.tasks?.[task] ?? []);
    if (allTaskPackages.length !== checked.taskPackages[task].length || new Set(allTaskPackages).size !== allTaskPackages.length || checked.taskPackages[task].some((name) => !allTaskPackages.includes(name))) throw new Error(`${task} task coverage does not match affected selection.`);
    for (const zone of plan.zones) {
      const manualNames = (zone.manualTasks ?? []).filter((item) => item.task === task).map((item) => item.package);
      const expectedDependencyNames = [...zone.tasks[task], ...manualNames].sort();
      const actualDependencyNames = Object.keys(zone.dependencies?.[task] ?? {}).sort();
      if (JSON.stringify(actualDependencyNames) !== JSON.stringify(expectedDependencyNames)) throw new Error(`${task} dependency package coverage in zone ${zone.id} is incomplete or unexpected.`);
      for (const name of zone.tasks[task]) {
        if (JSON.stringify(zone.dependencies?.[task]?.[name]) !== JSON.stringify(checked.taskDependencies[task][name])) throw new Error(`${task} dependencies for ${name} differ from affected selection.`);
      }
    }
  }
  const canonicalTests = createAffectedTestPlan({
    sha: plan.sha, baseSha: plan.baseSha, changedPaths: plan.changedPaths,
    selection: {
      packages: checked.packages, testPackages: checked.taskPackages.test,
      testCliPackages: checked.taskPackages['test:cli'], selectionReason: selection.selectionReason,
    },
  });
  if (JSON.stringify(plan.deferredTestPackages) !== JSON.stringify(canonicalTests.deferredTestPackages) || plan.deferredTestReason !== canonicalTests.deferredTestReason) throw new Error('Deferred test scope/reason differs from canonical affected test planner.');
  const canonicalShardByPackage = Object.fromEntries(canonicalTests.shards.flatMap((shard) => shard.packages.map((name) => [name, shard.shard])));
  const actualShardByPackage = Object.assign({}, ...plan.zones.map((zone) => zone.testShardByPackage ?? {}));
  if (JSON.stringify(Object.fromEntries(Object.entries(actualShardByPackage).sort())) !== JSON.stringify(Object.fromEntries(Object.entries(canonicalShardByPackage).sort()))) throw new Error('Zone test shard assignments differ from canonical affected test planner.');
  const deferredInZones = plan.zones.flatMap((zone) => zone.deferredTasks ?? []).map(({ package: name, task, reason }) => ({ package: name, task, reason }))
    .sort((a, b) => a.package.localeCompare(b.package));
  const expectedDeferredInZones = canonicalTests.deferredTestPackages.map((name) => ({ package: name, task: 'test', reason: canonicalTests.deferredTestReason }))
    .sort((a, b) => a.package.localeCompare(b.package));
  if (JSON.stringify(deferredInZones) !== JSON.stringify(expectedDeferredInZones)) throw new Error('Deferred test zone coverage does not match canonical plan.');
  const manual = plan.zones.flatMap((zone) => zone.manualTasks ?? []).map(({ package: name, task, reason }) => ({ package: name, task, reason }))
    .sort((a, b) => a.task.localeCompare(b.task) || a.package.localeCompare(b.package));
  const expectedManual = checked.manualTaskScopes.map(({ package: name, task, reason }) => ({ package: name, task, reason }))
    .sort((a, b) => a.task.localeCompare(b.task) || a.package.localeCompare(b.package));
  if (JSON.stringify(manual) !== JSON.stringify(expectedManual)) throw new Error('Manual task coverage does not match affected selection.');
  for (const zone of plan.zones) for (const item of zone.manualTasks ?? []) {
    if (JSON.stringify(zone.dependencies?.[item.task]?.[item.package]) !== JSON.stringify(checked.taskDependencies[item.task][item.package])) throw new Error(`${item.task} manual dependency for ${item.package} differs from affected selection.`);
  }
  const expectedMatrix = plan.zones.filter((zone) => zone.tasks?.lint?.length > 0 || zone.tasks?.['type-check']?.length > 0).map((zone) => zone.id);
  const matrix = plan.qualityMatrix?.filter((item) => !item.empty).map((item) => item.zone) ?? [];
  if (expectedMatrix.length ? matrix.join(',') !== expectedMatrix.join(',') : plan.qualityMatrix?.length !== 1 || plan.qualityMatrix[0].empty !== true || plan.qualityMatrix[0].zone !== 'unclassified') throw new Error('Quality matrix does not match nonempty zones.');
  for (const item of plan.qualityMatrix.filter((entry) => !entry.empty)) {
    const zone = plan.zones.find((entry) => entry.id === item.zone);
    if (JSON.stringify(item.lintPackages) !== JSON.stringify(zone.tasks.lint) || JSON.stringify(item.typeCheckPackages) !== JSON.stringify(zone.tasks['type-check']) || JSON.stringify(item.packages) !== JSON.stringify(zone.packages)) {
      throw new Error(`Quality matrix task scope for ${item.zone} differs from zone plan.`);
    }
  }
  const expectedLintMatrix = plan.zones.filter((zone) => zone.tasks?.lint?.length > 0).map((zone) => zone.id);
  const lintMatrix = plan.lintMatrix?.filter((item) => !item.empty).map((item) => item.zone) ?? [];
  if (expectedLintMatrix.length ? lintMatrix.join(',') !== expectedLintMatrix.join(',') : plan.lintMatrix?.length !== 1 || plan.lintMatrix[0].empty !== true || plan.lintMatrix[0].zone !== 'unclassified') throw new Error('Fast lint matrix does not match nonempty lint zones.');
  for (const item of plan.lintMatrix.filter((entry) => !entry.empty)) {
    const zone = plan.zones.find((entry) => entry.id === item.zone);
    if (JSON.stringify(item.lintPackages) !== JSON.stringify(zone.tasks.lint) || item.typeCheckPackages?.length !== 0 || JSON.stringify(item.packages) !== JSON.stringify(zone.packages)) throw new Error(`Fast lint matrix task scope for ${item.zone} differs from zone plan.`);
  }
  return `Verified ${checked.packages.length} affected packages and all configured task scopes across ${plan.zones.length} zones.`;
}

export function createAffectedCheckZoneResult({ plan, zone, sha, baseSha, status = 'success', fullExecution = true }) {
  if (!plan || plan.sha !== sha || plan.baseSha !== baseSha) throw new Error('Zone result SHA/base does not match the zone plan.');
  const expected = (fullExecution ? plan.qualityMatrix : plan.lintMatrix).find((item) => item.zone === zone);
  if (!expected) throw new Error(`Zone ${zone} is absent from the quality matrix.`);
  if (!['success', 'failure'].includes(status)) throw new Error('Zone result status is invalid.');
  return {
    version: 1, sha, baseSha, zone,
    lintPackages: expected.lintPackages ?? [],
    typeCheckPackages: expected.typeCheckPackages ?? [],
    status,
  };
}

export function verifyAffectedCheckZoneResults(plan, results, fullExecution = true) {
  if (!plan || plan.version !== 1 || !validSha(plan.sha) || !validSha(plan.baseSha)) throw new Error('Affected zone plan is malformed.');
  if (Boolean(plan.fullExecution) !== Boolean(fullExecution)) throw new Error('Quality result mode differs from the planned workflow lane.');
  if (!Array.isArray(results)) throw new Error('Affected zone result artifacts are missing.');
  const expectedMatrix = fullExecution ? plan.qualityMatrix : plan.lintMatrix;
  if (results.length !== expectedMatrix.length) {
    const expected = expectedMatrix.map((item) => {
      const lint = item.lintPackages ?? [];
      const typeCheck = item.typeCheckPackages ?? [];
      const commands = [
        ...(lint.length ? [retryCommand('lint', lint)] : []),
        ...(fullExecution && typeCheck.length ? [retryCommand('type-check', typeCheck)] : []),
      ];
      const artifact = fullExecution ? `devkit-logs-checks-${item.zone}` : `devkit-logs-affected-lint-${item.zone}`;
      return `${item.zone}[packages=${item.packages.join(',') || '(empty)'}; lint=${lint.join(',') || 'none'}; type-check=${fullExecution ? typeCheck.join(',') || 'none' : 'deferred'}; logs=${artifact}; retry=${commands.join(' && ') || 'none' }]`;
    }).join('; ');
    throw new Error(`Expected ${expectedMatrix.length} zone result artifacts, found ${results.length}; SHA=${plan.sha}; base=${plan.baseSha}; plan artifact=affected-check-zone-plan; expected scopes=${expected}.`);
  }
  const byZone = new Map();
  for (const result of results) {
    if (!result || typeof result.zone !== 'string' || byZone.has(result.zone)) throw new Error('Zone results contain a malformed or duplicate zone.');
    byZone.set(result.zone, result);
  }
  for (const expected of expectedMatrix) {
    const result = byZone.get(expected.zone);
    const lint = expected.lintPackages ?? [];
    const typeCheck = expected.typeCheckPackages ?? [];
    const retry = [
      ...(lint.length ? [retryCommand('lint', lint)] : []),
      ...(fullExecution && typeCheck.length ? [retryCommand('type-check', typeCheck)] : []),
    ];
    const artifact = fullExecution ? `devkit-logs-checks-${expected.zone}` : `devkit-logs-affected-lint-${expected.zone}`;
    const details = `zone=${expected.zone}; packages=${expected.packages.join(',') || '(empty)'}; lint=${lint.join(',') || '(none)'}; type-check=${fullExecution ? typeCheck.join(',') || '(none)' : '(deferred in fast lane)'}; SHA=${plan.sha}; base=${plan.baseSha}; plan artifact=affected-check-zone-plan; logs artifact=${artifact}; retry=${retry.join(' && ') || '(no task selected)'}`;
    if (!result) throw new Error(`Missing zone result: ${details}`);
    if (result.sha !== plan.sha || result.baseSha !== plan.baseSha) throw new Error(`Zone result SHA/base mismatch: expected ${plan.sha}/${plan.baseSha}, got ${result.sha}/${result.baseSha}; ${details}`);
    if (result.status !== 'success') throw new Error(`Zone task failure (status=${result.status || 'missing'}): ${details}`);
    if (JSON.stringify(strings(result.lintPackages, `${expected.zone} lint result`)) !== JSON.stringify(expected.lintPackages ?? [])
      || JSON.stringify(strings(result.typeCheckPackages, `${expected.zone} type-check result`)) !== JSON.stringify(expected.typeCheckPackages ?? [])) {
      throw new Error(`Zone task scope mismatch: ${details}; result lint=${JSON.stringify(result.lintPackages)} type-check=${JSON.stringify(result.typeCheckPackages)}`);
    }
  }
  return `Verified all ${results.length} quality zone result(s) against the affected plan.`;
}

export function renderAffectedCheckZoneSummary(plan) {
  const lines = [
    `## Affected check plan (${plan.sha})`,
    '',
    `Base: \`${plan.baseSha}\` · ${plan.changedPathCount} changed paths · ${plan.globalFallback ? 'full-workspace fallback' : 'affected selection'}`,
    '',
    '| Zone | Packages | build | lint | type-check | test (shard) | test:cli (shard) | Manual / deferred |',
    '| --- | ---: | --- | --- | --- | --- | --- | --- |',
  ];
  for (const zone of plan.zones) {
    const show = (task, withShard = false) => zone.tasks[task].map((name) => {
      const shard = withShard ? zone.testShardByPackage[name] : undefined;
      return shard === undefined ? name : `${name} (#${shard})`;
    }).join(', ') || '—';
    const manual = [...zone.manualTasks.map((item) => {
      const deps = zone.dependencies[item.task][item.package];
      return `${item.package}:${item.task} (${item.reason}; deps: ${deps.length ? deps.join(', ') : 'none'})`;
    }), ...zone.deferredTasks.map((item) => `${item.package}:${item.task} (deferred; ${item.reason})`)].join(', ') || '—';
    lines.push(`| ${zone.label} | ${zone.packages.length} | ${show('build')} | ${show('lint')} | ${show('type-check')} | ${show('test', true)} | ${show('test:cli', true)} | ${manual} |`);
  }
  const dependencyRows = plan.zones.flatMap((zone) => TASKS.flatMap((task) => Object.entries(zone.dependencies[task] ?? {})
    .filter(([, deps]) => deps.length > 0).map(([name, deps]) => `${zone.id}:${task} ${name} → ${deps.join(', ')}`)));
  lines.push('', `Task dependencies: ${dependencyRows.length ? dependencyRows.join('; ') : 'none declared'}`);
  lines.push('', '### Local retry and logs');
  for (const item of (plan.fullExecution ? plan.qualityMatrix : plan.lintMatrix).filter((entry) => !entry.empty)) {
    const commands = [
      ...(item.lintPackages?.length ? [`\`${retryCommand('lint', item.lintPackages)}\``] : []),
      ...(plan.fullExecution && item.typeCheckPackages?.length ? [`\`${retryCommand('type-check', item.typeCheckPackages)}\``] : []),
    ];
    const artifact = plan.fullExecution ? `devkit-logs-checks-${item.zone}` : `devkit-logs-affected-lint-${item.zone}`;
    lines.push(`- **${item.zone}**: ${commands.join('; ') || 'no quality task'} · failure logs: \`${artifact}\``);
  }
  lines.push('', `Quality matrix: ${plan.qualityMatrix.map((item) => item.empty ? `${item.zone} (empty sentinel)` : item.zone).join(', ')}`, '');
  return `${lines.join('\n')}\n`;
}

function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'result') {
    const [planPath, outputPath] = args;
    if (!planPath || !outputPath || !process.env.GITHUB_SHA || !process.env.EXPECTED_BASE_SHA || !process.env.ZONE_ID) throw new Error('Usage: affected-check-zones.mjs result <plan-json> <result-json>.');
    const plan = JSON.parse(readFileSync(planPath, 'utf8'));
    const fullExecution = process.env.FULL_EXECUTION === 'true';
    const result = createAffectedCheckZoneResult({ plan, zone: process.env.ZONE_ID, sha: process.env.GITHUB_SHA, baseSha: process.env.EXPECTED_BASE_SHA, status: process.env.JOB_STATUS === 'success' ? 'success' : 'failure', fullExecution });
    writeFileSync(outputPath, `${JSON.stringify(result)}\n`);
    process.stdout.write(`Recorded quality zone ${result.zone} with status ${result.status}.\n`);
    return;
  }
  if (mode === 'verify') {
    const [planPath, resultsDir] = args;
    if (!planPath || !resultsDir) throw new Error('Usage: affected-check-zones.mjs verify <plan-json> <results-directory>.');
    const results = readdirSync(resultsDir).filter((file) => file.endsWith('.json')).map((file) => JSON.parse(readFileSync(path.join(resultsDir, file), 'utf8')));
    const fullExecution = process.env.FULL_EXECUTION === 'true';
    const plan = JSON.parse(readFileSync(planPath, 'utf8'));
    if (plan.sha !== process.env.GITHUB_SHA || plan.baseSha !== process.env.EXPECTED_BASE_SHA) throw new Error(`Affected zone plan source mismatch: expected ${process.env.GITHUB_SHA}/${process.env.EXPECTED_BASE_SHA}, got ${plan.sha}/${plan.baseSha}.`);
    process.stdout.write(`${verifyAffectedCheckZoneResults(plan, results, fullExecution)}\n`);
    return;
  }
  if (mode !== 'plan') throw new Error('Use mode "plan", "result", or "verify".');
  const [selectionPath, changedPath, sourcePath, testPlanPath, outputPath] = args;
  if (!selectionPath || !changedPath || !sourcePath || !testPlanPath || !outputPath || !process.env.GITHUB_OUTPUT) {
    throw new Error('Usage: affected-check-zones.mjs plan <selection-json> <changed-paths-json> <source-json> <test-plan-json|-> <output-json> with GITHUB_OUTPUT.');
  }
  const envelope = JSON.parse(readFileSync(selectionPath, 'utf8'));
  if (envelope?.ok !== true || !envelope.data) throw new Error('Affected selection returned an unsuccessful or missing envelope.');
  const changedPaths = JSON.parse(readFileSync(changedPath, 'utf8'));
  const source = JSON.parse(readFileSync(sourcePath, 'utf8'));
  if (source.sha !== process.env.GITHUB_SHA || source.base !== process.env.EXPECTED_BASE_SHA || !validSha(source.sha) || !validSha(source.base)) {
    throw new Error('Affected zone source SHA/base does not match the verified workflow source.');
  }
  let testPlan;
  const fullExecution = process.env.FULL_EXECUTION === 'true';
  if (testPlanPath !== '-') {
    testPlan = JSON.parse(readFileSync(testPlanPath, 'utf8'));
    if (testPlan.sha !== source.sha || testPlan.baseSha !== source.base) throw new Error('Test plan SHA/base differs from affected zone source.');
    if (JSON.stringify(testPlan.selectedTestPackages) !== JSON.stringify(envelope.data.testPackages) || JSON.stringify(testPlan.selectedTestCliPackages) !== JSON.stringify(envelope.data.testCliPackages)) {
      throw new Error('Test plan task scopes differ from affected selection.');
    }
  } else if (fullExecution) {
    throw new Error('Full execution requires the successful canonical affected test plan.');
  }
  const testShards = testPlan?.shards?.map(({ shard, packages }) => ({ shard, packages }));
  const plan = createAffectedCheckZonePlan({ sha: source.sha, baseSha: source.base, changedPaths, selection: envelope.data, testShards, fullExecution });
  verifyAffectedCheckZonePlan(plan, envelope.data);
  writeFileSync(outputPath, `${JSON.stringify(plan)}\n`);
  appendFileSync(process.env.GITHUB_OUTPUT, `quality_matrix=${JSON.stringify({ include: plan.qualityMatrix })}\nlint_matrix=${JSON.stringify({ include: plan.lintMatrix })}\n`);
  const summary = renderAffectedCheckZoneSummary(plan);
  writeFileSync(outputPath.replace(/\.json$/, '.md'), summary);
  process.stdout.write(summary);
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function retryCommand(task, packages) {
  return `./tools/kb-devkit/kb-devkit run ${task} --packages ${shellQuote(packages.join(','))} --no-cache`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}

