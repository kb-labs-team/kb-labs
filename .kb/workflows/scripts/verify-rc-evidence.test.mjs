import test from 'node:test';
import { attachBuildRecord } from './rc-evidence-test-fixture.mjs';
import assert from 'node:assert/strict';
import { verifyRcEvidence } from './verify-rc-evidence.mjs';

const commit = 'a'.repeat(40);
const digest = 'b'.repeat(64);
const request = { repository: 'kb-labs-team/kb-labs', runId: '123', attempt: 1,
  masterSha: 'e'.repeat(40), workflowSha: 'e'.repeat(40), workflowBranch: 'master', tag: 'platform-v1.2.3-rc.1', commit, candidateId: 'platform-1.2.3-rc.1',
  artifactId: '456', archiveDigest: digest, ociArtifactId: '789', ociArchiveDigest: 'f'.repeat(64), marketplaceArtifactId: '987', marketplaceArchiveDigest: 'a'.repeat(64), smokeArtifactId: '654', smokeArchiveDigest: 'c'.repeat(64) };
function fixtures() {
  return attachBuildRecord({
    master: { protected: true, commit: { sha: request.masterSha } },
    compare: { status: 'ahead', base_commit: { sha: commit }, merge_base_commit: { sha: commit } },
    ref: { object: { type: 'commit', sha: commit } },
    run: { id: 123, run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion: 'success',
      path: '.github/workflows/release-build-candidate.yml', head_sha: request.workflowSha, head_branch: 'master', repository: { full_name: request.repository } },
    jobs: { total_count: 1, jobs: [{ name: 'RC aggregate release gate', conclusion: 'success', status: 'completed' }] },
    artifacts: { total_count: 4, artifacts: [{ id: 456, name: 'release-candidate-' + request.candidateId,
      expired: false, digest: 'sha256:' + digest, workflow_run: { id: 123 } },
      { id: 789, name: 'oci-candidate-' + request.candidateId, expired: false,
        digest: 'sha256:' + 'f'.repeat(64), workflow_run: { id: 123 } },
      { id: 987, name: 'marketplace-candidate-' + request.candidateId, expired: false,
        digest: 'sha256:' + 'a'.repeat(64), workflow_run: { id: 123 } },
      { id: 654, name: 'rc-smoke-' + request.candidateId, expired: false, digest: 'sha256:' + 'c'.repeat(64), workflow_run: { id: 123 } }] },
  }, request);
}
test('S-377.3 accepts matching hosted RC evidence', async () => {
  const data = fixtures();
  assert.equal((await verifyRcEvidence(request, async key => data[key])).commit, commit);
});
test('S-377.3 rejects an older workflow revision even when its run matches', async () => {
  const data = fixtures();
  const oldSha = 'd'.repeat(40);
  data.run.head_sha = oldSha;
  await assert.rejects(verifyRcEvidence({ ...request, workflowSha: oldSha }, async key => data[key]), /rerun/);
});
test('S-377.3 rejects mismatched tag, run, gate and artifact evidence', async () => {
  for (const mutate of [
    d => { d.ref.object.sha = 'c'.repeat(40); },
    d => { d.master.protected = false; },
    d => { d.master.commit.sha = 'f'.repeat(40); },
    d => { d.compare.status = 'diverged'; },
    d => { d.compare.merge_base_commit.sha = 'f'.repeat(40); },
    d => { d.run.head_sha = 'd'.repeat(40); },
    d => { d.run.head_branch = 'untrusted'; },
    d => { d.run.path = '.github/workflows/other.yml'; },
    d => { d.run.run_attempt = 2; },
    d => { d.jobs.jobs[0].conclusion = 'failure'; },
    d => { d.jobs.jobs = []; d.jobs.total_count = 0; },
    d => { d.jobs.total_count = 101; },
    d => { d.artifacts.total_count = 101; },
    d => { d.artifacts.artifacts[3].expired = true; },
    d => { d.artifacts.artifacts[3].workflow_run.id = 999; },
    d => { d.artifacts.artifacts[3].digest = 'sha256:' + digest; },
    d => { d.artifacts.artifacts.push({ ...d.artifacts.artifacts[3] }); d.artifacts.total_count++; },
    d => { d.artifacts.artifacts[0].id = 999; },
    d => { d.artifacts.artifacts.pop(); d.artifacts.total_count--; },
    d => { d.artifacts.artifacts[2].id = 456; },
    d => { d.artifacts.artifacts[2].digest = 'sha256:' + digest; },
    d => { d.artifacts.artifacts[2].expired = true; },
    d => { d.artifacts.artifacts[2].workflow_run.id = 999; },
    d => { d.artifacts.artifacts.push({ ...d.artifacts.artifacts[2] }); d.artifacts.total_count++; },
    d => { d.artifacts.artifacts[1].id = 999; },
    d => { d.artifacts.artifacts[1].digest = 'sha256:' + digest; },
    d => { d.artifacts.artifacts[1].expired = true; },
    d => { d.artifacts.artifacts[1].workflow_run.id = 999; },
    d => { d.artifacts.artifacts.push({ ...d.artifacts.artifacts[1] }); d.artifacts.total_count++; },
    d => { d.jobs.jobs[0].name = 'Other'; },
    d => { d.artifacts.artifacts[0].digest = 'sha256:' + 'c'.repeat(64); },
    d => { d.artifacts.artifacts[0].workflow_run.id = 999; },
    d => { d.artifacts.artifacts[0].expired = true; },
  ]) {
    const data = fixtures();
    mutate(data);
    await assert.rejects(verifyRcEvidence(request, async key => data[key]));
  }
});

test('S-377.3 resolves annotated tags and rejects incomplete chains', async () => {
  const data = fixtures();
  const sha = 'c'.repeat(40);
  data.ref.object = { type: 'tag', sha };
  assert.equal((await verifyRcEvidence(request, async (key, id) =>
    key === 'tag' && id === sha ? { object: { type: 'commit', sha: commit } } : data[key])).commit, commit);
  await assert.rejects(verifyRcEvidence(request, async key =>
    key === 'tag' ? { object: { type: 'tag', sha } } : data[key]));
});

test('S-377.3 binds independently checked metadata to verified payload', async () => {
  const { verifyRcPayload } = await import('./verify-rc-evidence.mjs');
  const evidence = { tag: request.tag, commit, candidateId: request.candidateId, runId: '123' };
  const provenance = { schema: 'kb.release-provenance/3', flow: 'platform', channel: 'stable', candidateId: request.candidateId, commit, workflowRunId: '123',
    version: '1.2.3', gate: { policy: 'release-cases', runId: '123', result: 'passed' } };
  assert.equal(verifyRcPayload(evidence, provenance), true);
  for (const changed of [
    { ...provenance, commit: 'c'.repeat(40) },
    { ...provenance, workflowRunId: '999' },
    { ...provenance, gate: { policy: 'release-cases', runId: '999', result: 'passed' } },
    { ...provenance, gate: { policy: 'release-cases', runId: '123', result: 'skipped' } },
    { ...provenance, version: '1.2.4' },
  ]) assert.throws(() => verifyRcPayload(evidence, changed));
});

test('S-377.3 legacy delivery and promotion reject reserved RC before external operations', async () => {
  const { spawnSync } = await import('node:child_process');
  for (const script of ['.kb/workflows/scripts/dispatch-release-delivery.mjs',
    '.kb/workflows/scripts/promote-release-channel.mjs']) {
    const result = spawnSync(process.execPath, [script, '--candidate-run-id', '123',
      '--candidate-id', request.candidateId], { encoding: 'utf8', env: { PATH: '/nonexistent' } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /RC candidates require a verified isolated release receipt/);
  }
});

test('S-377.3 requires separately supplied Marketplace identity', async () => {
  for (const changed of [
    { ...request, marketplaceArtifactId: undefined },
    { ...request, marketplaceArchiveDigest: undefined },
    { ...request, marketplaceArtifactId: request.artifactId },
    { ...request, marketplaceArtifactId: request.ociArtifactId },
    { ...request, marketplaceArchiveDigest: 'not-a-digest' },
  ]) await assert.rejects(verifyRcEvidence(changed, async key => fixtures()[key]));
});

test('S-377.3 rejects substituted build record and mismatched capture identity', async () => {
  const data = fixtures();
  data.buildRecordZip = Buffer.from('substituted');
  await assert.rejects(verifyRcEvidence(request, async key => data[key]), /Build record digest mismatch/);
  const other = attachBuildRecord({
    artifacts: { total_count: 0, artifacts: [] }
  }, { ...request, attempt: 2 });
  const original = fixtures();
  original.artifacts.artifacts[4].digest = other.artifacts.artifacts[0].digest;
  original.buildRecordZip = other.buildRecordZip;
  await assert.rejects(verifyRcEvidence(request, async key => original[key]), /Invalid authenticated capture record/);
});
