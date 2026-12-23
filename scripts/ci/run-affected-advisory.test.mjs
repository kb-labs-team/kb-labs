import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAffectedTestPlan } from './affected-test-shards.mjs';
import { deriveAdvisoryScope, partitionAdvisoryShards, partitionAdvisoryWork } from './run-affected-advisory.mjs';

const sha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);

function fixture() {
  const selectionEnvelope = { ok: true, data: {
    packages: ['@p/one', '@p/two', '@p/three'],
    testPackages: ['@p/one', '@p/two'],
    testCliPackages: ['@p/three'],
    taskPackages: { 'type-check': ['@p/one', '@p/three'] },
    selectionReason: 'diff:affected',
  } };
  const changedPaths = ['plugins/one/src/index.ts'];
  const testPlan = createAffectedTestPlan({
    sha, baseSha, changedPaths,
    selection: {
      packages: selectionEnvelope.data.packages,
      testPackages: selectionEnvelope.data.testPackages,
      testCliPackages: selectionEnvelope.data.testCliPackages,
      selectionReason: selectionEnvelope.data.selectionReason,
    },
  });
  return { source: { sha, base: baseSha }, selectionEnvelope, testPlan, changedPaths };
}

test('advisory scope carries exact type-check packages and canonical disjoint test shards', () => {
  const result = deriveAdvisoryScope({ ...fixture(), sha, baseSha });
  assert.deepEqual(result.typeCheckPackages, ['@p/one', '@p/three']);
  assert.deepEqual(result.testShards.flatMap(shard => shard.packages), result.testPlan.packages);
  assert.equal(new Set(result.testShards.flatMap(shard => shard.packages)).size, result.testPlan.packages.length);
});

test('advisory scope rejects SHA/base mismatch, missing scopes, and noncanonical shard coverage', () => {
  const input = fixture();
  assert.throws(() => deriveAdvisoryScope({ ...input, sha: 'c'.repeat(40), baseSha }), /SHA\/base/);
  assert.throws(() => deriveAdvisoryScope({ ...input, baseSha: 'c'.repeat(40), sha }), /SHA\/base/);
  assert.throws(() => deriveAdvisoryScope({ ...input, selectionEnvelope: { ok: false }, sha, baseSha }), /selection is malformed/);
  assert.throws(() => deriveAdvisoryScope({ ...input, testPlan: { ...input.testPlan, shards: [] }, sha, baseSha }), /canonical affected planner/);
  const outside = structuredClone(input);
  outside.selectionEnvelope.data.taskPackages['type-check'].push('@p/unknown');
  assert.throws(() => deriveAdvisoryScope({ ...outside, sha, baseSha }), /outside the affected closure/);
});

test('a valid plan with no selected tasks remains an explicit empty test shard', () => {
  const input = fixture();
  input.selectionEnvelope.data.testPackages = [];
  input.selectionEnvelope.data.testCliPackages = [];
  input.testPlan = createAffectedTestPlan({
    sha, baseSha, changedPaths: input.changedPaths,
    selection: { packages: input.selectionEnvelope.data.packages, testPackages: [], testCliPackages: [], selectionReason: input.selectionEnvelope.data.selectionReason },
  });
  const result = deriveAdvisoryScope({ ...input, sha, baseSha });
  assert.equal(result.testPlan.empty, true);
  assert.deepEqual(result.testShards, [{ shard: 1, packages: [] }]);
});

test('up to three advisory runners partition every one-to-four exact shard once', () => {
  for (let count = 1; count <= 4; count += 1) {
    const shards = Array.from({ length: count }, (_, index) => ({ shard: index + 1, packages: [`pkg-${index + 1}`] }));
    const lanes = partitionAdvisoryShards(shards);
    const union = [...lanes.a, ...lanes.b, ...lanes.c];
    assert.deepEqual(union.map(({ shard }) => shard).sort((a, b) => a - b), shards.map(({ shard }) => shard));
    assert.equal(new Set(union.map(({ shard }) => shard)).size, shards.length);
    if (count > 1) assert.throws(() => partitionAdvisoryShards([shards[1]]), /contiguous and canonical/);
  }
  assert.deepEqual(partitionAdvisoryShards([{ shard: 1, packages: ['p1'] }, { shard: 2, packages: ['p2'] }, { shard: 3, packages: ['p3'] }, { shard: 4, packages: ['p4'] }]), {
    a: [{ shard: 1, packages: ['p1'] }, { shard: 4, packages: ['p4'] }],
    b: [{ shard: 2, packages: ['p2'] }],
    c: [{ shard: 3, packages: ['p3'] }],
  });
});

test('advisory lanes partition every type-check package and test shard exactly once', () => {
  for (let shardCount = 1; shardCount <= 4; shardCount += 1) {
    for (const typeCheckCount of [0, 1, 2, 7]) {
      const shards = Array.from({ length: shardCount }, (_, index) => ({ shard: index + 1, packages: [`test-${index + 1}`] }));
      const typeCheckPackages = Array.from({ length: typeCheckCount }, (_, index) => `type-${index + 1}`);
      const lanes = partitionAdvisoryWork(typeCheckPackages, shards);
      const laneNames = ['a', 'b', 'c'].slice(0, Math.min(shardCount, 3));
      const laneTypeChecks = laneNames.flatMap(lane => lanes[lane].typeCheckPackages);
      const laneShards = laneNames.flatMap(lane => lanes[lane].testShards);
      assert.deepEqual([...laneTypeChecks].sort(), [...typeCheckPackages].sort());
      assert.equal(new Set(laneTypeChecks).size, typeCheckPackages.length);
      assert.deepEqual(laneShards.map(({ shard }) => shard).sort((a, b) => a - b), shards.map(({ shard }) => shard));
      assert.equal(new Set(laneShards.map(({ shard }) => shard)).size, shards.length);
      assert.ok(laneNames.every(lane => lanes[lane].typeCheckPackages.length <= Math.ceil(typeCheckCount / laneNames.length)));
    }
  }
});

test('advisory lane partition rejects duplicate type-check packages and malformed shard plans', () => {
  assert.throws(() => partitionAdvisoryWork(['@p/a', '@p/a'], [{ shard: 1, packages: ['@p/a'] }]), /unique string array/);
  assert.throws(() => partitionAdvisoryWork([], [{ shard: 2, packages: ['@p/a'] }]), /contiguous and canonical/);
});

test('plan-lanes CLI emits only consumers with exact shard scopes and verified source identity', () => {
  const input = fixture();
  const root = mkdtempSync(path.join(os.tmpdir(), 'advisory-lanes-'));
  const planDir = path.join(root, 'plan');
  mkdirSync(planDir, { recursive: true });
  const selectionPath = path.join(root, 'selection.json');
  const planPath = path.join(planDir, 'test-plan.json');
  const outputPath = path.join(root, 'output');
  writeFileSync(selectionPath, JSON.stringify(input.selectionEnvelope));
  writeFileSync(planPath, JSON.stringify(input.testPlan));
  writeFileSync(path.join(planDir, 'e2e-source.json'), JSON.stringify(input.source));
  writeFileSync(path.join(planDir, 'affected-changed-paths.json'), JSON.stringify(input.changedPaths));
  try {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./run-affected-advisory.mjs', import.meta.url)), 'plan-lanes', selectionPath, planPath], {
      encoding: 'utf8', env: { ...process.env, GITHUB_SHA: sha, EXPECTED_BASE_SHA: baseSha, GITHUB_OUTPUT: outputPath },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(outputPath, 'utf8').trim().split('=')[1]).include, [{ lane: 'a' }, { lane: 'b' }, { lane: 'c' }]);

    const stale = spawnSync(process.execPath, [fileURLToPath(new URL('./run-affected-advisory.mjs', import.meta.url)), 'plan-lanes', selectionPath, planPath], {
      encoding: 'utf8', env: { ...process.env, GITHUB_SHA: 'c'.repeat(40), EXPECTED_BASE_SHA: baseSha, GITHUB_OUTPUT: outputPath },
    });
    assert.notEqual(stale.status, 0, 'stale tested SHA must fail closed before producing a matrix');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
