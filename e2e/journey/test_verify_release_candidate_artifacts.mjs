import assert from 'node:assert/strict';
import test from 'node:test';
import {
  verifyArtifactAPIRecords,
  verifyCandidateRunIdentity,
  verifyPlanPackageSet,
} from './verify_release_candidate_artifacts.mjs';

const candidateId = 'candidate-353';
const runId = '987654321';
const commitSha = 'a'.repeat(40);
const version = '2.0.0';
const digestA = `sha256:${'1'.repeat(64)}`;
const digestB = `sha256:${'2'.repeat(64)}`;

function artifactRows() {
  return [
    { id: 21, name: `release-candidate-${candidateId}`, digest: digestA,
      workflow_run: { id: Number(runId) }, expired: false },
    { id: 22, name: `marketplace-candidate-${candidateId}`, digest: digestB,
      workflow_run: { id: Number(runId) }, expired: false },
  ];
}

test('S-353.1 binds exactly the two uploaded artifact API records to this run and upload digests', () => {
  const result = verifyArtifactAPIRecords({ records: artifactRows(), candidateId, runId,
    platformArtifactId: '21', marketplaceArtifactId: '22',
    platformDigest: digestA, marketplaceDigest: digestB });
  assert.deepEqual(result, {
    [`release-candidate-${candidateId}`]: { id: '21', digest: digestA },
    [`marketplace-candidate-${candidateId}`]: { id: '22', digest: digestB },
  });
});

test('S-353.1 rejects duplicate, stale, differently named, or digest-mismatched artifact records', () => {
  const expected = { candidateId, runId, platformArtifactId: '21', marketplaceArtifactId: '22',
    platformDigest: digestA, marketplaceDigest: digestB };
  for (const mutate of [
    rows => rows.push({ ...rows[0] }),
    rows => { rows[0].workflow_run.id = 1; },
    rows => { rows[0].digest = digestB; },
    rows => { delete rows[0].expired; },
    rows => { rows[0].expired = true; },
    rows => { rows[1].name = 'marketplace-candidate-other'; },
  ]) {
    const records = artifactRows();
    mutate(records);
    assert.throws(() => verifyArtifactAPIRecords({ records, ...expected }), /artifact API|exactly one/);
  }
});

test('S-353.1 requires matching candidate, commit, run, and version in both uploaded manifests', () => {
  const expected = { candidateId, commitSha, runId, version };
  const platformProvenance = { candidateId, commit: commitSha, flow: 'platform', version,
    workflowRunId: runId };
  const marketplaceCandidate = { id: candidateId, commitSha, runId, platformVersion: version };
  assert.doesNotThrow(() => verifyCandidateRunIdentity({
    platformProvenance, marketplaceCandidate, ...expected,
  }));
  for (const field of ['candidateId', 'commit', 'workflowRunId', 'version']) {
    assert.throws(() => verifyCandidateRunIdentity({
      platformProvenance: { ...platformProvenance, [field]: 'mismatch' }, marketplaceCandidate,
      ...expected,
    }), /platform bundle provenance/);
  }
  for (const field of ['id', 'commitSha', 'runId', 'platformVersion']) {
    assert.throws(() => verifyCandidateRunIdentity({
      platformProvenance, marketplaceCandidate: { ...marketplaceCandidate, [field]: 'mismatch' },
      ...expected,
    }), /Marketplace manifest/);
  }
});

test('S-353.1 requires the uploaded platform package set to match the release plan exactly', () => {
  const plan = { flow: 'platform', packages: [
    { name: '@kb-labs/core-runtime' }, { name: '@kb-labs/gateway-app' },
  ] };
  const rows = [{ name: '@kb-labs/gateway-app' }, { name: '@kb-labs/core-runtime' }];
  assert.deepEqual(verifyPlanPackageSet(plan, rows), new Set(rows.map(row => row.name)));
  assert.throws(() => verifyPlanPackageSet(plan, rows.slice(1)), /differs from the same-run/);
  assert.throws(() => verifyPlanPackageSet({ ...plan, flow: 'sdk' }, rows), /unsupported shape/);
});
