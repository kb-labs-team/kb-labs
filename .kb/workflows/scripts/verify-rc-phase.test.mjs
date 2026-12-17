import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyCandidatePhase } from './verify-rc-phase.mjs';

const receipt = () => ({
  schema: 2, result: 'passed', candidateId: 'platform-2.120.1-rc.1',
  commit: 'a'.repeat(40), runId: '123', attempt: 1,
  bundleDigest: 'b'.repeat(64), indexDigest: 'c'.repeat(64),
  checks: ['source-bundle-binding', 'isolated-install-update'],
});
const intent = () => ({ candidateId: receipt().candidateId, commit: receipt().commit,
  runId: '123', bundleDigest: receipt().bundleDigest, indexDigest: receipt().indexDigest });
test('S-377 candidate phase accepts only matching executed checks', () => {
  assert.equal(verifyCandidatePhase(receipt(), intent()), true);
});
test('S-377 candidate phase rejects incomplete or substituted evidence', () => {
  for (const patch of [{ checks: [] }, { checks: ['source-bundle-binding'] },
    { commit: 'd'.repeat(40) }, { runId: '456' }, { attempt: 2 }, { schema: 1 },
    { bundleDigest: 'd'.repeat(64) }, { result: 'failed' }]) {
    assert.throws(() => verifyCandidatePhase({ ...receipt(), ...patch }, intent()));
  }
});
