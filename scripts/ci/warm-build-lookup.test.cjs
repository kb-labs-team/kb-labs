'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { findWarmBuildCandidate } = require('./warm-build-lookup.cjs');

const repoId = 123;
const workflowId = 77;
const currentRunId = 900;
const tree = 'a'.repeat(40);
const base = 'b'.repeat(40);
const headSha = 'c'.repeat(40);
const mergeSha = 'd'.repeat(40);
const expected = { tree, base };

function fixture({ artifacts = [], runs = [], commit = { tree: { sha: tree }, parents: [{ sha: base }, { sha: headSha }] },
  jobs = [{ name: 'Build / Warm TypeScript', status: 'completed', conclusion: 'success' }],
  runStatus = 'completed', listArtifactsError } = {}) {
  const run = { id: 21, event: 'pull_request', workflow_id: workflowId, head_sha: headSha,
    head_repository: { full_name: 'kb-labs-team/kb-labs' }, pull_requests: [{ number: 12 }], status: runStatus };
  const calls = { sleeps: [], errors: [] };
  let time = 0;
  const api = {
    listArtifacts: async () => { if (listArtifactsError) throw listArtifactsError; return artifacts; },
    getRun: async id => id === currentRunId ? { id, workflow_id: workflowId } : run,
    getJobs: async () => jobs,
    listRuns: async ({ status }) => runs.filter(candidate => candidate.status === status),
    getPullRequest: async () => ({ merge_commit_sha: mergeSha }),
    getCommit: async () => commit,
  };
  const call = options => findWarmBuildCandidate({ api, repoFullName: 'kb-labs-team/kb-labs', repoId,
    currentRunId, workflowId, expected, artifactName: 'warm-key', now: () => time,
    sleep: async ms => { calls.sleeps.push(ms); time += ms; }, onError: error => calls.errors.push(error), ...options });
  calls.now = () => time;
  return { api, calls, call, run };
}

const artifact = (overrides = {}) => ({ name: 'warm-key', expired: false,
  workflow_run: { id: 21, repository_id: repoId, head_repository_id: repoId }, ...overrides });

test('accepts a candidate only after repository, workflow, job, and synthetic merge proof', async () => {
  const f = fixture({ artifacts: [artifact()] });
  assert.deepEqual(await f.call(), { runId: 21, name: 'warm-key', headSha });
});

test('rejects candidates with stale tree, base, or PR head provenance', async t => {
  for (const [label, commit] of [
    ['tree', { tree: { sha: 'e'.repeat(40) }, parents: [{ sha: base }, { sha: headSha }] }],
    ['base', { tree: { sha: tree }, parents: [{ sha: 'e'.repeat(40) }, { sha: headSha }] }],
    ['head', { tree: { sha: tree }, parents: [{ sha: base }, { sha: 'e'.repeat(40) }] }],
  ]) {
    await t.test(label, async () => {
      const f = fixture({ artifacts: [artifact()], commit });
      assert.equal(await f.call(), null);
      assert.deepEqual(f.calls.sleeps, [], 'stale completed candidates must not trigger polling');
    });
  }
});

test('rejects artifact metadata from another repository or another workflow', async () => {
  const wrongRepo = fixture({ artifacts: [artifact({ workflow_run: { id: 21, repository_id: 999, head_repository_id: 999 } })] });
  assert.equal(await wrongRepo.call(), null);
  const wrongWorkflow = fixture({ artifacts: [artifact()], run: { workflow_id: workflowId + 1 } });
  wrongWorkflow.api.getRun = async id => id === currentRunId ? { id, workflow_id: workflowId }
    : { ...wrongWorkflow.run, workflow_id: workflowId + 1 };
  assert.equal(await wrongWorkflow.call(), null);
});

test('API failures fail closed without throwing', async () => {
  const failure = new Error('API unavailable');
  const f = fixture({ listArtifactsError: failure });
  assert.equal(await f.call(), null);
  assert.deepEqual(f.calls.errors, [failure]);
});

test('waits only for a compatible active producer and stops at the configured timeout', async () => {
  const activeRun = { id: 21, event: 'pull_request', workflow_id: workflowId, head_sha: headSha,
    head_repository: { full_name: 'kb-labs-team/kb-labs' }, pull_requests: [{ number: 12 }], status: 'in_progress' };
  const f = fixture({ runs: [activeRun], jobs: [{ name: 'Build / Warm TypeScript', status: 'in_progress' }], runStatus: 'in_progress' });
  assert.equal(await f.call({ maxWaitMs: 30_000, pollMs: 10_000 }), null);
  assert.deepEqual(f.calls.sleeps, [10_000, 10_000, 10_000]);
});

test('uses a 240-second absolute producer deadline', async () => {
  const activeRun = { id: 21, event: 'pull_request', workflow_id: workflowId, head_sha: headSha,
    head_repository: { full_name: 'kb-labs-team/kb-labs' }, pull_requests: [{ number: 12 }], status: 'in_progress' };
  const f = fixture({ runs: [activeRun], jobs: [{ name: 'Build / Warm TypeScript', status: 'in_progress' }], runStatus: 'in_progress' });
  assert.equal(await f.call(), null);
  assert.equal(f.calls.now(), 240_000);
  assert.equal(f.calls.sleeps.reduce((sum, ms) => sum + ms, 0), 240_000);
});

test('keeps a successful producer through the bounded artifact-indexing window', async () => {
  const activeRun = { id: 21, event: 'pull_request', workflow_id: workflowId, head_sha: headSha,
    head_repository: { full_name: 'kb-labs-team/kb-labs' }, pull_requests: [{ number: 12 }], status: 'in_progress' };
  const f = fixture({ runs: [activeRun], jobs: [{ name: 'Build / Warm TypeScript', status: 'in_progress' }], runStatus: 'in_progress' });
  const producerFinishesAt = 225_000;
  const artifactIndexedAt = 240_000;
  f.api.listArtifacts = async () => f.calls.now() >= artifactIndexedAt ? [artifact()] : [];
  f.api.getRun = async id => id === currentRunId ? { id, workflow_id: workflowId } : {
    ...f.run, status: f.calls.now() >= producerFinishesAt ? 'completed' : 'in_progress', conclusion: 'success',
  };
  f.api.getJobs = async () => [{ name: 'Build / Warm TypeScript',
    status: f.calls.now() >= producerFinishesAt ? 'completed' : 'in_progress',
    conclusion: f.calls.now() >= producerFinishesAt ? 'success' : null }];

  assert.deepEqual(await f.call(), { runId: 21, name: 'warm-key', headSha });
  assert.equal(f.calls.now(), artifactIndexedAt);
});

test('caps the combined producer wait and indexing grace at 260 seconds', async () => {
  const activeRun = { id: 21, event: 'pull_request', workflow_id: workflowId, head_sha: headSha,
    head_repository: { full_name: 'kb-labs-team/kb-labs' }, pull_requests: [{ number: 12 }], status: 'in_progress' };
  const f = fixture({ runs: [activeRun], jobs: [{ name: 'Build / Warm TypeScript', status: 'in_progress' }], runStatus: 'in_progress' });
  const producerFinishesAt = 235_000;
  const artifactIndexedTooLateAt = 261_000;
  f.api.listArtifacts = async () => f.calls.now() >= artifactIndexedTooLateAt ? [artifact()] : [];
  f.api.getRun = async id => id === currentRunId ? { id, workflow_id: workflowId } : {
    ...f.run, status: f.calls.now() >= producerFinishesAt ? 'completed' : 'in_progress', conclusion: 'success',
  };
  f.api.getJobs = async () => [{ name: 'Build / Warm TypeScript',
    status: f.calls.now() >= producerFinishesAt ? 'completed' : 'in_progress',
    conclusion: f.calls.now() >= producerFinishesAt ? 'success' : null }];

  assert.equal(await f.call(), null);
  assert.equal(f.calls.now(), 260_000);
});

test('allows an active PR workflow to publish its successful warm job artifact', async () => {
  const activeRun = { id: 21, event: 'pull_request', workflow_id: workflowId, head_sha: headSha,
    head_repository: { full_name: 'kb-labs-team/kb-labs' }, pull_requests: [{ number: 12 }], status: 'in_progress' };
  const f = fixture({ runs: [activeRun], jobs: [{ name: 'Build / Warm TypeScript', status: 'completed', conclusion: 'success' }], runStatus: 'in_progress' });
  f.api.listArtifacts = async () => f.calls.now() >= 10_000 ? [artifact()] : [];
  f.api.getRun = async id => id === currentRunId ? { id, workflow_id: workflowId } : { ...f.run, status: 'in_progress' };

  assert.deepEqual(await f.call(), { runId: 21, name: 'warm-key', headSha });
  assert.equal(f.calls.now(), 15_000);
});

test('abandons an unindexed artifact after the 20-second success grace', async () => {
  const activeRun = { id: 21, event: 'pull_request', workflow_id: workflowId, head_sha: headSha,
    head_repository: { full_name: 'kb-labs-team/kb-labs' }, pull_requests: [{ number: 12 }], status: 'in_progress' };
  const f = fixture({ runs: [activeRun], jobs: [{ name: 'Build / Warm TypeScript', status: 'in_progress' }], runStatus: 'in_progress' });
  const producerFinishesAt = 225_000;
  const artifactIndexedTooLateAt = 246_000;
  f.api.listArtifacts = async () => f.calls.now() >= artifactIndexedTooLateAt ? [artifact()] : [];
  f.api.getRun = async id => id === currentRunId ? { id, workflow_id: workflowId } : {
    ...f.run, status: f.calls.now() >= producerFinishesAt ? 'completed' : 'in_progress', conclusion: 'success',
  };
  f.api.getJobs = async () => [{ name: 'Build / Warm TypeScript',
    status: f.calls.now() >= producerFinishesAt ? 'completed' : 'in_progress',
    conclusion: f.calls.now() >= producerFinishesAt ? 'success' : null }];

  assert.equal(await f.call(), null);
  assert.equal(f.calls.now(), 245_000);
});

test('cancelled producers fall back immediately without artifact-index waiting', async () => {
  const activeRun = { id: 21, event: 'pull_request', workflow_id: workflowId, head_sha: headSha,
    head_repository: { full_name: 'kb-labs-team/kb-labs' }, pull_requests: [{ number: 12 }], status: 'in_progress' };
  const f = fixture({ runs: [activeRun], jobs: [{ name: 'Build / Warm TypeScript', status: 'in_progress' }], runStatus: 'in_progress' });
  f.api.getRun = async id => id === currentRunId ? { id, workflow_id: workflowId }
    : { ...f.run, status: 'completed', conclusion: 'cancelled' };
  f.api.getJobs = async () => [{ name: 'Build / Warm TypeScript', status: 'completed', conclusion: 'cancelled' }];

  assert.equal(await f.call(), null);
  assert.equal(f.calls.now(), 0);
  assert.deepEqual(f.calls.sleeps, []);
});

test('stale active producers are discarded without waiting', async () => {
  const activeRun = { id: 21, event: 'pull_request', workflow_id: workflowId, head_sha: headSha,
    head_repository: { full_name: 'kb-labs-team/kb-labs' }, pull_requests: [{ number: 12 }], status: 'in_progress' };
  const f = fixture({ runs: [activeRun], jobs: [{ name: 'Build / Warm TypeScript', status: 'in_progress' }],
    commit: { tree: { sha: 'e'.repeat(40) }, parents: [{ sha: base }, { sha: headSha }] } });
  assert.equal(await f.call(), null);
  assert.deepEqual(f.calls.sleeps, []);
});
