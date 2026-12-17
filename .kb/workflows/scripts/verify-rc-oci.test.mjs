import test from 'node:test';
import { attachBuildRecord } from './rc-evidence-test-fixture.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyRcOci, verifySmokeReceipt } from './verify-rc-oci.mjs';

test('S-377.3 refuses substituted candidate and OCI ZIPs after API verification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-oci-'));
  try {
    const candidate = join(dir, 'candidate.zip');
    execFileSync('python3', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("provenance.json","{}"); z.close()', candidate]);
    const sha = createHash('sha256').update(readFileSync(candidate)).digest('hex');
    const request = { repository: 'kb-labs-team/kb-labs', runId: '123', attempt: 1,
      masterSha: 'e'.repeat(40), workflowSha: 'e'.repeat(40), workflowBranch: 'master',
      tag: 'platform-v1.2.3-rc.1', commit: 'a'.repeat(40), candidateId: 'platform-1.2.3-rc.1',
      bundleDigest: 'c'.repeat(64), indexDigest: 'd'.repeat(64), images: {}, artifactId: '456', archiveDigest: sha, ociArtifactId: '789', ociArchiveDigest: 'f'.repeat(64),
      marketplaceArtifactId: '987', marketplaceArchiveDigest: 'b'.repeat(64), smokeArtifactId: '654', smokeArchiveDigest: 'c'.repeat(64) };
    const data = {
      master: { protected: true, commit: { sha: request.masterSha } },
      compare: { status: 'ahead', base_commit: { sha: request.commit }, merge_base_commit: { sha: request.commit } },
      ref: { object: { type: 'commit', sha: request.commit } },
      run: { id: 123, run_attempt: 1, event: 'workflow_dispatch', status: 'completed', conclusion: 'success',
        path: '.github/workflows/release-build-candidate.yml', head_sha: request.workflowSha, head_branch: 'master', repository: { full_name: request.repository } },
      jobs: { total_count: 1, jobs: [{ name: 'RC aggregate release gate', status: 'completed', conclusion: 'success' }] },
      artifacts: { total_count: 4, artifacts: [
        { id: 456, name: `release-candidate-${request.candidateId}`, digest: `sha256:${sha}` },
        { id: 789, name: `oci-candidate-${request.candidateId}`, digest: `sha256:${request.ociArchiveDigest}` },
        { id: 987, name: `marketplace-candidate-${request.candidateId}`, digest: `sha256:${request.marketplaceArchiveDigest}` },
        { id: 654, name: `rc-smoke-${request.candidateId}`, digest: `sha256:${request.smokeArchiveDigest}` },
      ].map(a => ({ ...a, expired: false, workflow_run: { id: 123 } })) },
    };
    attachBuildRecord(data, request);
    await assert.rejects(verifyRcOci({ ...request, archiveDigest: '0'.repeat(64) }, candidate, candidate, candidate, async key => data[key]));
    await assert.rejects(verifyRcOci(request, candidate, candidate, candidate, async key => data[key]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('S-377.3 rejects smoke capture substitution against authenticated record', () => {
  const digest = 'a'.repeat(64);
  const receipt = { attempt: 1, candidateId: 'platform-1.2.3-rc.1', commit: 'a'.repeat(40), runId: '123',
    smokeImageId: 'sha256:' + digest, captureManifestSha256: digest, captureLockSha256: digest };
  const provenance = { bundleDigest: digest };
  const smoke = { schema: 2, checks: ['source-bundle-binding', 'isolated-install-update'], attempt: 1, result: 'passed', candidateId: receipt.candidateId, commit: receipt.commit,
    runId: '123', bundleDigest: digest, indexDigest: digest, indexSha256: digest, images: {},
    image: 'sha256:' + digest, manifestSha256: digest, lockSha256: digest };
  assert.equal(verifySmokeReceipt(smoke, receipt, provenance, digest, {}), true);
  assert.throws(() => verifySmokeReceipt({ ...smoke, image: 'sha256:' + 'b'.repeat(64) }, receipt, provenance, digest, {}), /Smoke receipt identity mismatch/);
  assert.throws(() => verifySmokeReceipt({ ...smoke, manifestSha256: 'b'.repeat(64) }, receipt, provenance, digest, {}), /Smoke receipt identity mismatch/);
  assert.throws(() => verifySmokeReceipt({ ...smoke, lockSha256: 'b'.repeat(64) }, receipt, provenance, digest, {}), /Smoke receipt identity mismatch/);
});
