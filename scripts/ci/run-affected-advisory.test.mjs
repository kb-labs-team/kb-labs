import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAffectedTestPlan } from './affected-test-shards.mjs';
import { deriveAdvisoryScope, partitionAdvisoryShards } from './run-affected-advisory.mjs';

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

test('two advisory runners partition every one-to-four exact shard once', () => {
  for (let count = 1; count <= 4; count += 1) {
    const shards = Array.from({ length: count }, (_, index) => ({ shard: index + 1, packages: [`pkg-${index + 1}`] }));
    const lanes = partitionAdvisoryShards(shards);
    const union = [...lanes.a, ...lanes.b];
    assert.deepEqual(union.map(({ shard }) => shard).sort((a, b) => a - b), shards.map(({ shard }) => shard));
    assert.equal(new Set(union.map(({ shard }) => shard)).size, shards.length);
    if (count > 1) assert.throws(() => partitionAdvisoryShards([shards[1]]), /contiguous and canonical/);
  }
});
