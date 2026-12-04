import assert from 'node:assert/strict';
import test from 'node:test';
import { createAffectedCheckZonePlan, createAffectedCheckZoneResult, renderAffectedCheckZoneSummary, verifyAffectedCheckZonePlan, verifyAffectedCheckZoneResults } from './affected-check-zones.mjs';

const sha = '1'.repeat(40);
const baseSha = '2'.repeat(40);

function selectionFixture() {
  const packageMetadata = [
    { name: '@p/devkit', path: 'infra/devkit', category: 'ts-lib', releaseLane: '' },
    { name: '@p/core', path: 'core/runtime', category: 'core-runtime', releaseLane: '' },
    { name: '@p/api', path: 'services/rest-api/core', category: 'ts-app', releaseLane: '' },
    { name: '@p/plugin', path: 'plugins/example', category: 'plugin-entry', releaseLane: '' },
    { name: '@p/studio', path: 'studio/app', category: 'spa', releaseLane: '' },
    { name: '@p/site', path: 'sites/web/apps/web', category: 'site-app', releaseLane: '' },
    { name: 'github.com/kb-labs/kb-devkit', path: 'tools/kb-devkit', category: 'go-binary', releaseLane: '' },
    { name: '@p/e2e', path: 'e2e/services', category: 'e2e-suite', releaseLane: '' },
    { name: '@p/new-owner', path: 'new-area/package', category: 'future-category', releaseLane: '' },
  ];
  const packages = packageMetadata.map(({ name }) => name);
  const taskPackages = {
    build: packages,
    lint: ['@p/core', '@p/api', '@p/plugin', '@p/studio', '@p/site', '@p/new-owner'],
    'type-check': ['@p/core', '@p/api', '@p/plugin', '@p/studio', '@p/site', '@p/new-owner'],
    test: ['@p/core', '@p/api', '@p/plugin', '@p/e2e'],
    'test:cli': ['@p/plugin'],
  };
  const ciZones = [
    { id: 'devkit-ci', label: 'DevKit / CI', paths: ['infra/devkit', '.github', 'scripts/ci'] },
    { id: 'core-sdk-shared', label: 'Core / SDK / shared', paths: ['core', 'sdk', 'shared', 'contracts'] },
    { id: 'services-cli-adapters', label: 'Services / CLI / adapters', paths: ['services', 'cli', 'adapters'] },
    { id: 'plugins', label: 'Plugins', paths: ['plugins'] },
    { id: 'studio', label: 'Studio', paths: ['studio'] },
    { id: 'sites', label: 'Sites', paths: ['sites'] },
    { id: 'go-tools', label: 'Go tools', paths: ['tools'] },
    { id: 'e2e-quality', label: 'E2E / quality', paths: ['e2e'] },
    { id: 'unclassified', label: 'Unclassified', paths: [] },
  ];
  return {
    packages,
    packageMetadata,
    selectionReason: '',
    taskPackages,
    taskDependencies: Object.fromEntries(Object.entries(taskPackages).map(([task, names]) => [task, Object.fromEntries(names.map((name) => [name, []]))])),
    ciZones,
    testPackages: ['@p/core', '@p/api', '@p/plugin', '@p/e2e'],
    testCliPackages: ['@p/plugin'],
    skippedManualTasks: [],
  };
}

// case: S-262.28
test('zone plan preserves every affected task, labels test shard numbers, and lists empty zones', () => {
  const selection = selectionFixture();
  const plan = createAffectedCheckZonePlan({
    sha,
    baseSha,
    changedPaths: ['core/runtime/src/index.ts', 'services/rest-api/core/src/index.ts'],
    selection,
    testShards: [
      { shard: 1, packages: ['@p/api'] },
      { shard: 2, packages: ['@p/core'] },
      { shard: 3, packages: ['@p/e2e'] },
      { shard: 4, packages: ['@p/plugin'] },
    ],
  });

  assert.deepEqual(plan.zones.map(({ id }) => id), [
    'devkit-ci', 'core-sdk-shared', 'services-cli-adapters', 'plugins', 'studio', 'sites', 'go-tools', 'e2e-quality', 'unclassified',
  ]);
  assert.deepEqual(plan.zones.find(({ id }) => id === 'core-sdk-shared').tasks.build, ['@p/core']);
  assert.deepEqual(plan.zones.find(({ id }) => id === 'services-cli-adapters').tasks['type-check'], ['@p/api']);
  assert.deepEqual(plan.zones.find(({ id }) => id === 'plugins').tasks['test:cli'], ['@p/plugin']);
  assert.deepEqual(plan.zones.find(({ id }) => id === 'plugins').testShardByPackage, { '@p/plugin': 4 });
  assert.deepEqual(plan.zones.find(({ id }) => id === 'e2e-quality').testShardByPackage, { '@p/e2e': 3 });
  assert.deepEqual(plan.zones.find(({ id }) => id === 'unclassified').tasks.build, ['@p/new-owner']);
  assert.equal(plan.unclassifiedFallback, true);
  assert.deepEqual(plan.qualityMatrix.map(({ zone }) => zone), [
    'core-sdk-shared', 'services-cli-adapters', 'plugins', 'studio', 'sites', 'unclassified',
  ]);
  assert.equal(plan.qualityMatrix.some(({ zone }) => zone === 'devkit-ci' || zone === 'go-tools' || zone === 'e2e-quality'), false);
  assert.equal(verifyAffectedCheckZonePlan(plan, selection), 'Verified 9 affected packages and all configured task scopes across 9 zones.');
  const summary = renderAffectedCheckZoneSummary(plan);
  assert.match(summary, /Core \/ SDK \/ shared \| 1 \|/);
  assert.match(summary, /@p\/plugin \(#4\)/);
  assert.match(summary, /Quality matrix:/);
  const zoneResults = plan.qualityMatrix.map(({ zone }) => createAffectedCheckZoneResult({ plan, zone, sha, baseSha }));
  assert.match(verifyAffectedCheckZoneResults(plan, zoneResults), /all 6 quality zone/);
  assert.throws(() => verifyAffectedCheckZoneResults(plan, zoneResults.slice(1)), /Expected 6 zone result artifacts/);
  assert.throws(() => verifyAffectedCheckZoneResults(plan, zoneResults.map((item) => item.zone === 'plugins' ? { ...item, sha: baseSha } : item)), /SHA\/base differs/);
});

// case: S-262.28
test('unowned paths retain the engine full-workspace selection and are visible in unclassified', () => {
  const selection = selectionFixture();
  selection.selectionReason = 'full: unowned path templates/node-lib/package.json';
  const plan = createAffectedCheckZonePlan({
    sha,
    baseSha,
    changedPaths: ['templates/node-lib/package.json'],
    selection,
    testShards: [
      { shard: 1, packages: ['@p/api'] }, { shard: 2, packages: ['@p/core'] },
      { shard: 3, packages: ['@p/e2e'] }, { shard: 4, packages: ['@p/plugin'] },
    ],
  });

  assert.equal(plan.globalFallback, true);
  assert.deepEqual(plan.zones.find(({ id }) => id === 'unclassified').changedPaths, ['templates/node-lib/package.json']);
  assert.deepEqual(plan.zones.flatMap(({ packages }) => packages).sort(), [...selection.packages].sort());
  assert.deepEqual(plan.qualityMatrix.map(({ zone }) => zone), ['core-sdk-shared', 'services-cli-adapters', 'plugins', 'studio', 'sites', 'unclassified']);
});

// case: S-262.28
test('zone plan fails closed on missing package ownership, task scope, shard coverage, or tested source', () => {
  const selection = selectionFixture();
  const input = {
    sha,
    baseSha,
    changedPaths: ['plugins/example/src/index.ts'],
    selection,
    testShards: [
      { shard: 1, packages: ['@p/api'] },
      { shard: 2, packages: ['@p/core'] },
      { shard: 3, packages: ['@p/e2e'] },
      { shard: 4, packages: ['@p/plugin'] },
    ],
  };
  const plan = createAffectedCheckZonePlan(input);

  assert.throws(() => createAffectedCheckZonePlan({ ...input, selection: { ...selection, packageMetadata: selection.packageMetadata.slice(1) } }), /metadata.*match.*packages/i);
  assert.throws(() => createAffectedCheckZonePlan({ ...input, selection: { ...selection, taskPackages: { ...selection.taskPackages, lint: ['@p/unknown'] } } }), /subset.*affected/i);
  assert.throws(() => verifyAffectedCheckZonePlan({ ...plan, zones: plan.zones.slice(1) }, selection), /zone coverage/i);
  assert.throws(() => verifyAffectedCheckZonePlan({ ...plan, zones: plan.zones.map((zone) => zone.id === 'plugins' ? { ...zone, tasks: { ...zone.tasks, 'test:cli': [] } } : zone) }, selection), /task.*coverage/i);
  assert.throws(() => createAffectedCheckZonePlan({ ...input, sha: baseSha }), /distinct.*SHA/i);
  assert.throws(() => createAffectedCheckZonePlan({ ...input, testShards: [{ shard: 1, packages: ['@p/core'] }] }), /test.*shard.*coverage/i);
});

// case: S-262.28
test('zone quality matrix includes only nonempty selected zones and emits one sentinel when all are empty', () => {
  const selection = selectionFixture();
  selection.packages = [];
  selection.packageMetadata = [];
  selection.taskPackages = { build: [], lint: [], 'type-check': [], test: [], 'test:cli': [] };
  selection.taskDependencies = { build: {}, lint: {}, 'type-check': {}, test: {}, 'test:cli': {} };
  selection.testPackages = [];
  selection.testCliPackages = [];
  const plan = createAffectedCheckZonePlan({ sha, baseSha, changedPaths: [], selection });

  assert.equal(plan.qualityMatrix.length, 1);
  assert.equal(plan.qualityMatrix[0].empty, true);
  assert.equal(plan.zones.length, 9);
  assert.ok(plan.zones.every((zone) => zone.packages.length === 0));
});
