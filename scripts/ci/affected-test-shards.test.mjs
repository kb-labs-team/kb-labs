import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildPrerequisitesForTestPackages, createAffectedTestPlan, parseAffectedTestSelection, partitionMissingBuiltPrerequisites, verifyAffectedTestArtifacts, verifyShardResult } from './affected-test-shards.mjs';

const sha = '1'.repeat(40);
const baseSha = '2'.repeat(40);

test('host app integration tests build their adapter and Marketplace plugin fixtures', () => {
  assert.deepEqual(buildPrerequisitesForTestPackages(['@kb-labs/host-app']), [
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
  ]);
  assert.deepEqual(buildPrerequisitesForTestPackages(['github.com/kb-labs/kb-journey']), [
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
    '@kb-labs/cli-bin',
    '@kb-labs/gateway-app',
    '@kb-labs/host-app',
    '@kb-labs/marketplace-api',
    '@kb-labs/marketplace-core',
    '@kb-labs/marketplace-npm',
    '@kb-labs/marketplace-registry-api',
    '@kb-labs/marketplace-registry-app',
    '@kb-labs/marketplace-registry-core',
  ]);
  assert.deepEqual(buildPrerequisitesForTestPackages(['@kb-labs/marketplace-api']), []);
  assert.deepEqual(buildPrerequisitesForTestPackages(['@kb-labs/cli-bin']), [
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
    '@kb-labs/commit',
    '@kb-labs/release',
  ]);
  assert.deepEqual(buildPrerequisitesForTestPackages(['@kb-labs/release']), [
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
    '@kb-labs/cli-bin',
  ]);
  assert.deepEqual(buildPrerequisitesForTestPackages(['@kb-labs/host-app', '@kb-labs/host-app']), [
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
  ]);
});

// case: S-262.28
test('affected unit and CLI shards partition the exact planned package union', () => {
  const selection = {
    packages: ['@p/a', '@p/b', '@p/c', '@p/d', '@p/e'],
    testPackages: ['@p/a', '@p/b', '@p/c', '@p/d'],
    testCliPackages: ['@p/a', '@p/e'],
    selectionReason: '',
  };
  const plan = createAffectedTestPlan({ sha, baseSha, changedPaths: ['plugins/p/src/a.ts'], selection });
  assert.equal(plan.shards.length, 4);
  assert.deepEqual(plan.packages, ['@p/a', '@p/b', '@p/c', '@p/d', '@p/e']);
  assert.deepEqual(plan.shards.flatMap((shard) => shard.packages).sort(), plan.packages);
  assert.equal(new Set(plan.shards.flatMap((shard) => shard.packages)).size, plan.packages.length);
  assert.ok(plan.shards.some((shard) => shard.packages.includes('@p/e')), 'test:cli-only eligible package must not be dropped');
});

// case: S-262.28
test('affected plan defers only kb-create:test with an auditable full-suite owner', () => {
  const plan = createAffectedTestPlan({ sha, baseSha, changedPaths: ['tools/kb-create/v2/cmd/status.go'], selection: {
    packages: ['kb-create', '@p/plugin'],
    testPackages: ['kb-create', '@p/plugin'],
    testCliPackages: ['@p/plugin'],
    selectionReason: 'direct change',
  } });
  assert.deepEqual(plan.selectedTestPackages, ['kb-create', '@p/plugin']);
  assert.deepEqual(plan.testPackages, ['@p/plugin']);
  assert.deepEqual(plan.testCliPackages, ['@p/plugin']);
  assert.deepEqual(plan.deferredTestPackages, ['kb-create']);
  assert.equal(plan.deferredTestReason, 'Full kb-create test suite runs on master CI and nightly full-workspace checks; launcher-v2-contracts remains required for launcher changes.');
  assert.deepEqual(plan.packages, ['@p/plugin']);

  const shard = plan.shards[0];
  const resultEnvelope = { ok: true, data: { summary: { scheduled: 2, failed: 0, blocked: 0 }, results: [
    { Package: '@p/plugin', Task: 'test', OK: true },
    { Package: '@p/plugin', Task: 'test:cli', OK: true },
  ] } };
  assert.match(verifyShardResult({ plan, shardNumber: shard.shard, resultEnvelope, exitCode: 0 }), /verified/);
  const shardResults = plan.shards.map((item) => ({
    version: 1, sha, baseSha, shard: item.shard, packages: item.packages, status: 'success',
  }));
  assert.match(verifyAffectedTestArtifacts({ plan, shardResults }), /1 affected unit\/CLI package/);
  assert.throws(() => verifyAffectedTestArtifacts({ plan: { ...plan, deferredTestPackages: [] }, shardResults }), /deferral scope/);
  assert.throws(() => verifyAffectedTestArtifacts({ plan: { ...plan, deferredTestReason: null }, shardResults }), /deferral reason/);
  assert.throws(() => verifyAffectedTestArtifacts({ plan: { ...plan, selectedTestPackages: ['@p/plugin'] }, shardResults }), /deferral scope/);
  assert.throws(() => verifyAffectedTestArtifacts({ plan: { ...plan, testPackages: ['kb-create', '@p/plugin'] }, shardResults }), /planned test tasks/);
});

// case: S-262.28
test('kb-create-only affected test selection creates an explicit deferred empty plan', () => {
  const plan = createAffectedTestPlan({ sha, baseSha, changedPaths: ['tools/kb-create/go.mod'], selection: {
    packages: ['kb-create'], testPackages: ['kb-create'], testCliPackages: [], selectionReason: 'direct change',
  } });
  assert.equal(plan.empty, true);
  assert.deepEqual(plan.packages, []);
  assert.deepEqual(plan.deferredTestPackages, ['kb-create']);
  assert.match(verifyShardResult({ plan, shardNumber: 1, exitCode: 0 }), /No affected/);
  assert.match(verifyAffectedTestArtifacts({ plan, shardResults: [{
    version: 1, sha, baseSha, shard: 1, packages: [], status: 'no-tests',
  }] }), /0 affected unit\/CLI package/);
});

test('a deferred package cannot silently re-enter through the CLI shard', () => {
  assert.throws(() => createAffectedTestPlan({ sha, baseSha, changedPaths: ['tools/kb-create/go.mod'], selection: {
    packages: ['kb-create'], testPackages: ['kb-create'], testCliPackages: ['kb-create'], selectionReason: 'direct change',
  } }), /shard tasks must be separated/);
});

// case: S-262.28
test('affected selection requires the explicit test:cli package list and rejects malformed scope', () => {
  const envelope = { ok: true, data: {
    packages: ['@p/plugin', '@p/lib'], testPackages: ['@p/plugin', '@p/lib'],
    testCliPackages: ['@p/plugin'], selectionReason: '',
  } };
  assert.deepEqual(parseAffectedTestSelection(JSON.stringify(envelope)).testCliPackages, ['@p/plugin']);
  assert.throws(() => parseAffectedTestSelection(JSON.stringify({ ok: true, data: { ...envelope.data, testCliPackages: undefined } })), /test:cli packages/);
  assert.throws(() => parseAffectedTestSelection(JSON.stringify({ ok: true, data: { ...envelope.data, testCliPackages: ['@p/elsewhere'] } })), /subset/);
});

// case: S-262.28
test('affected test plan permits empty and docs-only no-task diffs but rejects inconsistent scope', () => {
  const emptySelection = { packages: [], testPackages: [], testCliPackages: [], selectionReason: '' };
  const emptyDiffPlan = createAffectedTestPlan({ sha, baseSha, changedPaths: [], selection: emptySelection });
  assert.equal(emptyDiffPlan.empty, true);
  assert.throws(() => createAffectedTestPlan({ sha, baseSha, changedPaths: ['a', 'a'], selection: emptySelection }), /unique/);
  assert.throws(() => createAffectedTestPlan({ sha, baseSha, changedPaths: [], selection: {
    packages: ['@p/plugin'], testPackages: ['@p/plugin'], testCliPackages: [], selectionReason: '',
  } }), /packages for an empty diff/i);
  const plan = createAffectedTestPlan({ sha, baseSha, changedPaths: ['docs/readme.md'], selection: emptySelection });
  assert.equal(plan.empty, true);
  assert.equal(plan.shards.length, 1);
  assert.match(verifyShardResult({ plan, shardNumber: 1, exitCode: 0 }), /No affected/);
  assert.match(verifyAffectedTestArtifacts({ plan, shardResults: [{
    version: 1, sha, baseSha, shard: 1, packages: [], status: 'no-tests',
  }] }), /0 affected unit\/CLI package/);
});

// case: S-262.28
test('test shard refuses zero scheduled tasks and incomplete unit or CLI results', () => {
  const plan = createAffectedTestPlan({ sha, baseSha, changedPaths: ['plugins/p/src/a.ts'], selection: {
    packages: ['@p/plugin', '@p/lib'], testPackages: ['@p/plugin', '@p/lib'], testCliPackages: ['@p/plugin'], selectionReason: '',
  } });
  const shardNumber = plan.shards[0].shard;
  const packages = plan.shards[0].packages;
  const testPackages = plan.testPackages.filter((name) => packages.includes(name));
  const cliPackages = plan.testCliPackages.filter((name) => packages.includes(name));
  assert.throws(() => verifyShardResult({ plan, shardNumber, exitCode: 0, resultEnvelope: { ok: true, data: { summary: { scheduled: 0, failed: 0, blocked: 0 }, results: [] } } }), /scheduled no tasks/);
  const results = [
    ...testPackages.map((Package) => ({ Package, Task: 'test', OK: true })),
    ...cliPackages.map((Package) => ({ Package, Task: 'test:cli', OK: true })),
  ];
  const complete = { ok: true, data: { summary: { scheduled: results.length, failed: 0, blocked: 0 }, results } };
  assert.match(verifyShardResult({ plan, shardNumber, exitCode: 0, resultEnvelope: complete }), /verified/);
  if (cliPackages.length) {
    complete.data.results = complete.data.results.filter((item) => item.Task !== 'test:cli');
    assert.throws(() => verifyShardResult({ plan, shardNumber, exitCode: 0, resultEnvelope: complete }), /omitted successful test:cli/);
  }
});

// case: S-262.28
test('shard aggregate requires every planned shard with matching source and exact package coverage', () => {
  const plan = createAffectedTestPlan({ sha, baseSha, changedPaths: ['plugins/p/src/a.ts'], selection: {
    packages: ['@p/a', '@p/b', '@p/c', '@p/d', '@p/e'],
    testPackages: ['@p/a', '@p/b', '@p/c', '@p/d'],
    testCliPackages: ['@p/a', '@p/e'], selectionReason: '',
  } });
  const results = plan.shards.map((shard) => ({
    version: 1, sha, baseSha, shard: shard.shard, packages: shard.packages, status: 'success',
  }));
  assert.match(verifyAffectedTestArtifacts({ plan, shardResults: results }), /all 4 shard result/);
  assert.throws(() => verifyAffectedTestArtifacts({ plan, shardResults: results.slice(1) }), /Expected 4 shard result artifacts/);
  assert.throws(() => verifyAffectedTestArtifacts({ plan, shardResults: [...results, results[0]] }), /Expected 4 shard result artifacts/);
  assert.throws(() => verifyAffectedTestArtifacts({ plan, shardResults: results.map((item, index) => index ? item : { ...item, sha: baseSha }) }), /SHA\/base/);
  assert.throws(() => verifyAffectedTestArtifacts({ plan, shardResults: results.map((item, index) => index ? item : { ...item, packages: [] }) }), /package list does not match/);
});

test('weighted LPT balancing spreads heavy packages across distinct shards deterministically', () => {
  const heavy = [
    '@kb-labs/release',
    'github.com/kb-labs/clikit',
    '@kb-labs/gateway-app',
    '@kb-labs/cli-bin',
    '@kb-labs/studio-ui-kit',
    '@kb-labs/e2e-platform',
    '@kb-labs/host-app',
    '@kb-labs/marketplace-npm',
  ];
  const all = [...heavy, '@p/a', '@p/b', '@p/c', '@p/d', '@p/e', '@p/f', '@p/g', '@p/h'].sort();
  const plan = createAffectedTestPlan({
    sha,
    baseSha,
    changedPaths: ['devkit.yaml'],
    selection: { packages: all, testPackages: all, testCliPackages: [], selectionReason: 'full' },
  });
  assert.equal(plan.shards.length, 4);
  assert.deepEqual(plan.shards.flatMap((shard) => shard.packages).sort(), all);
  // Every shard must carry exactly 2 of the 8 heavy packages (no shard gets all heavyweights).
  for (const shard of plan.shards) {
    const heavyCount = shard.packages.filter((name) => heavy.includes(name)).length;
    assert.equal(heavyCount, 2, `shard ${shard.shard} got ${heavyCount} heavy packages: ${shard.packages.join(', ')}`);
    assert.deepEqual(shard.packages, [...shard.packages].sort(), `shard ${shard.shard} packages must remain sorted`);
  }
  const second = createAffectedTestPlan({
    sha,
    baseSha,
    changedPaths: ['devkit.yaml'],
    selection: { packages: all, testPackages: all, testCliPackages: [], selectionReason: 'full' },
  });
  assert.deepEqual(second.shards, plan.shards);
});

test('prerequisite dist filtering skips built packages and retains missing or incomplete ones', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'kb-prereq-dist-'));
  try {
    const write = (rel, content) => {
      const abs = path.join(root, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    };
    write('adapters/built/package.json', {
      name: '@fixture/built',
      main: './dist/index.js',
      exports: { '.': { import: './dist/index.js' } },
    });
    write('adapters/built/dist/index.js', 'export const ok = true;\n');

    write('adapters/missing-dist/package.json', {
      name: '@fixture/missing-dist',
      main: './dist/index.js',
    });

    write('adapters/partial-dist/package.json', {
      name: '@fixture/partial-dist',
      main: './dist/index.js',
      bin: { cli: 'dist/bin.js' },
      exports: { '.': { import: './dist/index.js' } },
    });
    write('adapters/partial-dist/dist/index.js', 'export const ok = true;\n');

    write('adapters/empty-dist/package.json', {
      name: '@fixture/empty-dist',
    });
    mkdirSync(path.join(root, 'adapters/empty-dist/dist'), { recursive: true });

    const { present, missing } = partitionMissingBuiltPrerequisites(
      ['@fixture/built', '@fixture/missing-dist', '@fixture/partial-dist', '@fixture/empty-dist', '@fixture/unknown'],
      { root },
    );
    assert.deepEqual(present, ['@fixture/built']);
    assert.deepEqual(missing, ['@fixture/missing-dist', '@fixture/partial-dist', '@fixture/empty-dist', '@fixture/unknown']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
